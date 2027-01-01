/**
 * Stockara Price Server
 * ─────────────────────
 * Node.js + Socket.IO server that:
 *   1. Connects to Angel One SmartAPI WebSocket for live NSE/BSE/MCX prices
 *   2. Caches prices in memory with change detection
 *   3. Broadcasts only changed prices to subscribed Socket.IO rooms every 1s
 *   4. Verifies Firebase ID tokens on connection (auth stays in Firebase)
 *   5. Auto-reconnects on broker disconnect
 *   6. Auto-login at market open, disconnect at market close
 */

// ── Force Node.js to use Google DNS (8.8.8.8) ────────────────────────────────
// The VPS default DNS (127.0.0.1) blocks Angel One and broker domains.
// This must run before any network calls.
require('dns').setServers(['8.8.8.8', '1.1.1.1']);

require('dotenv').config();

const express   = require('express');
const http      = require('http');
const path      = require('path');
const { Server } = require('socket.io');
const config    = require('./config');
const priceCache = require('./cache/priceCache');
const angelOne  = require('./broker/angelOne');
const { verifyToken, initFirebase } = require('./auth/firebaseAuth');
const admin = require('firebase-admin');
const { getAllSymbols, loadFromFirestore } = require('./broker/instrumentTokens');
const { searchInstruments, getFnoContracts, findToken } = require('./broker/scripMaster');

// ── Express + HTTP server ─────────────────────────────────────────────────────

const app    = express();
const server = http.createServer(app);

app.use(express.json());

// ── CORS for admin panel ──────────────────────────────────────────────────────
// Allow requests from the admin panel (localhost dev + production domain)
app.use((req, res, next) => {
  const origin = req.headers.origin || '';
  const allowed = [
    'http://localhost:5173',
    'http://localhost:5174',
    'http://localhost:5175',
    ...(config.server.allowedOrigins),
  ];
  if (allowed.includes(origin) || allowed.length === 0) {
    res.setHeader('Access-Control-Allow-Origin', origin || '*');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// ── Admin panel static files ──────────────────────────────────────────────────
// Serves the built admin panel from /admin — same origin as price server,
// so no mixed content issues when calling http://31.172.87.141:3002
const adminDist = path.join(__dirname, '../admin-dist');
const fs = require('fs');
if (fs.existsSync(adminDist)) {
  app.use('/admin', express.static(adminDist));
  // SPA fallback — serve index.html for all /admin/* routes
  app.get('/admin/*', (req, res) => {
    res.sendFile(path.join(adminDist, 'index.html'));
  });
  console.log('[Server] Admin panel served at /admin');
} else {
  console.log('[Server] Admin panel not found at', adminDist, '— run deploy-admin.sh to build it');
}

// ── Auth middleware ───────────────────────────────────────────────────────────
// requireAuth: verifies Bearer token and optionally confirms the uid in the
// token matches the userId in the request body or :userId path param.
//
// Two accepted auth paths:
//   1. Firebase Bearer token (from Flutter app users)
//   2. PRICE_SERVER_SECRET header (from Cloud Functions server-to-server calls)
//
// Modes:
//   'body'  — uid in token must match req.body.userId
//   'param' — uid in token must match req.params.userId
//   'admin' — requires admin custom claim (or service secret)

const SERVICE_SECRET = process.env.PRICE_SERVER_SECRET || '';

function requireAuth(mode = 'body') {
  return async (req, res, next) => {
    // Service-to-service: Cloud Functions pass the shared secret
    const serviceHeader = req.headers['x-service-secret'];
    if (SERVICE_SECRET && serviceHeader === SERVICE_SECRET) {
      req.callerUid = 'service';
      return next();
    }

    const authHeader = req.headers.authorization || '';
    const idToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
    if (!idToken) {
      return res.status(401).json({ success: false, error: 'Authorization token required' });
    }
    let decoded;
    try {
      decoded = await verifyToken(idToken);
    } catch (err) {
      return res.status(401).json({ success: false, error: 'Invalid or expired token' });
    }
    // Admin-only endpoints check for custom claim
    if (mode === 'admin') {
      if (!decoded.admin) {
        return res.status(403).json({ success: false, error: 'Admin access required' });
      }
      req.callerUid = decoded.uid;
      return next();
    }
    // For body/param modes, confirm the uid in the token matches the request userId
    const requestUid = mode === 'param'
      ? req.params.userId
      : (req.body.userId ?? req.body.uid);
    if (requestUid && decoded.uid !== requestUid) {
      return res.status(403).json({ success: false, error: 'Forbidden — uid mismatch' });
    }
    req.callerUid = decoded.uid;
    next();
  };
}

// Health check endpoint (Railway uses this)
app.get('/health', (req, res) => {
  res.json({
    status:      'ok',
    broker:      angelOne.isConnected() ? 'connected' : 'disconnected',
    cachedSymbols: Object.keys(priceCache.getAll()).length,
    uptime:      process.uptime(),
    ts:          new Date().toISOString(),
  });
});

// GET /server-ip — returns the server's actual outbound IP.
// Used by the Flutter app and admin panel to show users the correct IP to whitelist.
// Cached 10 minutes — outbound IP rarely changes on a VPS.
let _outboundIpCache = { ip: null, expiresAt: 0 };
app.get('/server-ip', async (req, res) => {
  try {
    if (_outboundIpCache.ip && Date.now() < _outboundIpCache.expiresAt) {
      return res.json({ ip: _outboundIpCache.ip, cached: true });
    }
    const r = await axios.get('https://api.ipify.org?format=json', { timeout: 8_000 });
    const ip = r.data?.ip ?? null;
    if (ip) _outboundIpCache = { ip, expiresAt: Date.now() + 10 * 60 * 1000 };
    res.json({ ip, cached: false });
  } catch (err) {
    // Fall back to env-configured public URL host if ipify is unreachable
    const fallback = (process.env.OUTBOUND_IP || '').trim() || null;
    res.json({ ip: fallback, cached: false, error: err.message });
  }
});

// GET /egress-check — outbound diagnostics per address family.
// Reports the server's IPv4/IPv6 egress IPs and what HTTP status
// api.kite.trade returns over each family. Lets us distinguish
// "Cloudflare blocks our IPv4" (kite_v4=403, kite_v6=200) from
// "no IPv6 route at all" (v6_egress=null) straight from the browser.
const _famAgent = (family) => new (require('https').Agent)({ family });
app.get('/egress-check', async (req, res) => {
  const probe = async (url, family) => {
    try {
      const r = await axios.get(url, {
        timeout: 12_000,
        validateStatus: () => true,
        httpsAgent: _famAgent(family),
      });
      return String(r.data).trim().slice(0, 64);
    } catch (e) {
      return null;
    }
  };
  const kiteStatus = async (family) => {
    try {
      const r = await axios.get('https://api.kite.trade/', {
        timeout: 12_000,
        validateStatus: () => true,
        httpsAgent: _famAgent(family),
      });
      return r.status;
    } catch (e) {
      return `ERR:${e.code ?? e.message}`.slice(0, 40);
    }
  };
  const [v4Egress, v6Egress, kiteV4, kiteV6] = await Promise.all([
    probe('https://ipv4.icanhazip.com', 4),
    probe('https://ipv6.icanhazip.com', 6),
    kiteStatus(4),
    kiteStatus(6),
  ]);
  const dhanStatus = async (family) => {
    try {
      const r = await axios.get('https://api.dhan.co/v2/fundlimit', {
        timeout: 12_000,
        validateStatus: () => true,
        httpsAgent: _famAgent(family),
      });
      return r.status; // any HTTP status = TCP+TLS succeeded on this family
    } catch (e) {
      return `ERR:${e.code ?? e.message}`.slice(0, 40);
    }
  };
  const [dhanV4, dhanV6] = await Promise.all([dhanStatus(4), dhanStatus(6)]);
  res.json({
    v4_egress: v4Egress,
    v6_egress: v6Egress,
    kite_v4:   kiteV4,
    kite_v6:   kiteV6,
    dhan_v4:   dhanV4,
    dhan_v6:   dhanV6,
    note: 'Dhan Static IP whitelist must contain the address the call actually leaves from — whitelist BOTH egress IPs above.',
  });
});

app.get('/prices', (req, res) => {
  res.json(priceCache.getAll());
});

// Single-symbol price check — used by admin panel to verify a symbol is in the feed.
// Returns ~100 bytes instead of the full /prices payload (which can be 50-80 KB at 500 symbols).
// GET /price/:symbol
app.get('/price/:symbol', (req, res) => {
  const symbol = req.params.symbol.toUpperCase();
  const { getInstrument } = require('./broker/instrumentTokens');

  const inFeed   = !!getInstrument(symbol);          // is it in instrument_tokens?
  const cached   = priceCache.get(symbol);            // does it have a live price?

  res.json({
    symbol,
    inFeed,
    cached:    !!cached,
    ltp:       cached?.ltp       ?? null,
    change:    cached?.change    ?? null,
    changePercent: cached?.changePercent ?? null,
    ts:        cached?.ts        ?? null,
  });
});

// Reload symbols from Firestore without restarting the server
// POST /reload-symbols — call this from admin panel after updating tokens
app.post('/reload-symbols', requireAuth('admin'), async (req, res) => {
  try {
    const tokens = await loadFromFirestore();
    const symbols = Object.keys(tokens);
    // Also flush the paper-trading cache so a paper_trading flag change
    // takes effect immediately without waiting for the 60-second TTL.
    require('./broker/orderExecutor').invalidatePaperTradingCache();
    console.log(`[Tokens] Reloaded ${symbols.length} symbols from Firestore.`);
    res.json({ success: true, count: symbols.length, symbols });
  } catch (err) {
    console.error('[Tokens] Reload failed:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ── Admin: invalidate per-user proxy + session cache ──────────────────────────
// Called by the admin panel immediately after assigning or changing a user's IP.
// Clears ipRouter's _userCache and orderExecutor's _sessionCache for that user
// so the next order uses the new proxy without waiting for the 5-min TTL.
app.post('/admin/invalidate-user-cache', requireAuth('admin'), async (req, res) => {
  const { userId } = req.body ?? {};
  if (!userId || typeof userId !== 'string') {
    return res.status(400).json({ success: false, error: 'userId required' });
  }
  try {
    const { invalidateIpCache }   = require('./broker/ipRouter');
    const { invalidateSession }   = require('./broker/orderExecutor');
    invalidateIpCache(userId);
    invalidateSession(userId);
    // Bust per-broker session caches — each stores its own dhanBase / agent etc.
    // Without this, stale sessions survive up to their individual TTLs after a
    // config or code change.
    for (const mod of ['dhan','upstox','zerodha','mstock','shoonya','fyers','groww']) {
      try { require(`./broker/${mod}`).invalidateSession(userId); } catch {}
    }
    console.log(`[Admin] 🔄 Cache invalidated for user ${userId} (all brokers + ipRouter)`);
    res.json({ success: true, userId });
  } catch (err) {
    console.error('[Admin] invalidate-user-cache error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// Search instruments from Angel One ScripMaster
// GET /search-instruments?q=NIFTY&exchange=NFO&type=OPTIDX
app.get('/search-instruments', async (req, res) => {
  try {
    const { q = '', exchange, type, limit = '20' } = req.query;
    if (!q || q.length < 2) {
      return res.json({ results: [] });
    }
    const results = await searchInstruments(q, {
      exchange: exchange || undefined,
      instrumentType: type || undefined,
      limit: parseInt(limit),
    });
    res.json({ results });
  } catch (err) {
    console.error('[ScripMaster] Search failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Get F&O contracts for an underlying
// GET /fno-contracts?underlying=NIFTY&type=OPTIDX
app.get('/fno-contracts', async (req, res) => {
  try {
    const { underlying, type = 'OPTIDX', limit = '50' } = req.query;
    if (!underlying) return res.status(400).json({ error: 'underlying required' });
    const results = await getFnoContracts(underlying, type, parseInt(limit));
    res.json({ results });
  } catch (err) {
    console.error('[ScripMaster] F&O contracts failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});



// ── Market Movers — Gainers & Losers ─────────────────────────────────────────
// Fetches top NSE gainers/losers using multiple source fallbacks:
//   1. Groww public API  — no cookies, works from VPS IPs
//   2. NSE website API   — requires session cookies (fallback)
//   3. Price cache       — compute from live prices as last resort
// Results cached 60 seconds server-side.

const axios = require('axios');

let _moversCache = { gainers: null, losers: null, fetchedAt: 0 };
const MOVERS_TTL_MS = 60 * 1000; // cache 60s

// ── Source 1: Groww public API ────────────────────────────────────────────────

async function fetchFromGroww() {
  const HEADERS = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    'Accept': 'application/json, text/plain, */*',
    'Origin': 'https://groww.in',
    'Referer': 'https://groww.in/markets/top-gainers-losers',
  };

  const [gRes, lRes] = await Promise.all([
    axios.get('https://groww.in/v1/api/stocks_data/v1/gainers', {
      params: { intraday: true, limit: 20 },
      timeout: 12_000,
      headers: HEADERS,
    }),
    axios.get('https://groww.in/v1/api/stocks_data/v1/losers', {
      params: { intraday: true, limit: 20 },
      timeout: 12_000,
      headers: HEADERS,
    }),
  ]);

  const parseGrowwItem = (item) => ({
    symbol:        item.bseScripCode ? (item.nseScriptCode || item.symbol || '') : (item.nseScriptCode || item.symbol || ''),
    companyName:   item.companyName || item.name || item.symbol || '',
    ltp:           parseFloat(item.ltp ?? item.currentPrice ?? 0),
    percentChange: parseFloat(item.dayChangePerc ?? item.percentChange ?? 0),
    netChange:     parseFloat(item.dayChange ?? item.change ?? 0),
    volume:        parseInt(item.tradedVolume ?? item.volume ?? 0, 10) || null,
  });

  // Groww response: { gainers: [...] } or just [...] 
  const gainRaw = gRes.data?.gainers || gRes.data?.data || (Array.isArray(gRes.data) ? gRes.data : []);
  const loseRaw = lRes.data?.losers  || lRes.data?.data  || (Array.isArray(lRes.data) ? lRes.data : []);

  const gainers = gainRaw.map(parseGrowwItem).filter(s => s.symbol).slice(0, 20);
  const losers  = loseRaw.map(parseGrowwItem).filter(s => s.symbol).slice(0, 20);

  if (gainers.length === 0 && losers.length === 0) throw new Error('Groww returned empty data');

  console.log(`[Movers] Groww: ${gainers.length} gainers, ${losers.length} losers`);
  return { gainers, losers };
}

// ── Source 2: NSE website (session-cookie approach) ───────────────────────────

let _nseSession = { cookies: '', expiresAt: 0 };

async function getNseSession() {
  if (Date.now() < _nseSession.expiresAt) return _nseSession.cookies;
  const res = await axios.get('https://www.nseindia.com', {
    timeout: 12_000,
    headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/124.0.0.0 Safari/537.36' },
  });
  const cookieStr = (res.headers['set-cookie'] || [])
    .map(c => c.split(';')[0]).filter(Boolean).join('; ');
  _nseSession = { cookies: cookieStr, expiresAt: Date.now() + 25 * 60 * 1000 };
  return cookieStr;
}

async function fetchFromNse() {
  const cookies = await getNseSession();
  const HEADERS = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/124.0.0.0 Safari/537.36',
    'Accept': 'application/json, text/plain, */*',
    'Referer': 'https://www.nseindia.com/market-data/live-equity-market',
    Cookie: cookies,
  };
  const [gRes, lRes] = await Promise.all([
    axios.get('https://www.nseindia.com/api/live-analysis-variations?index=gainers', { timeout: 12_000, headers: HEADERS }),
    axios.get('https://www.nseindia.com/api/live-analysis-variations?index=losers',  { timeout: 12_000, headers: HEADERS }),
  ]);

  const parse = (item) => ({
    symbol:        item.symbol || '',
    companyName:   item.meta?.companyName || item.companyName || item.symbol || '',
    ltp:           parseFloat(item.lastPrice ?? item.ltp ?? 0),
    percentChange: parseFloat(item.pChange ?? 0),
    netChange:     parseFloat(item.change  ?? 0),
    volume:        parseInt(item.totalTradedVolume ?? 0, 10) || null,
  });

  const gainRaw = gRes.data?.NIFTY500 || gRes.data?.NIFTY || Object.values(gRes.data || {})[0] || [];
  const loseRaw = lRes.data?.NIFTY500 || lRes.data?.NIFTY || Object.values(lRes.data || {})[0] || [];

  const gainers = gainRaw.map(parse).filter(s => s.symbol).sort((a,b) => b.percentChange - a.percentChange).slice(0, 20);
  const losers  = loseRaw.map(parse).filter(s => s.symbol).sort((a,b) => a.percentChange - b.percentChange).slice(0, 20);

  if (gainers.length === 0 && losers.length === 0) {
    _nseSession.expiresAt = 0; // invalidate session
    throw new Error('NSE returned empty data');
  }

  console.log(`[Movers] NSE: ${gainers.length} gainers, ${losers.length} losers`);
  return { gainers, losers };
}

// GET /nse-movers?type=gainers|losers|both
async function fetchMovers() {
  if (Date.now() - _moversCache.fetchedAt < MOVERS_TTL_MS &&
      _moversCache.gainers && _moversCache.losers) {
    return { ..._moversCache, cached: true };
  }

  // Try sources in order — fail cleanly if both unavailable
  for (const [name, fn] of [['Groww', fetchFromGroww], ['NSE', fetchFromNse]]) {
    try {
      const data = await fn();
      _moversCache = { gainers: data.gainers, losers: data.losers, fetchedAt: Date.now() };
      return { ...data, cached: false };
    } catch (err) {
      console.warn(`[Movers] ${name} failed: ${err.message}`);
    }
  }

  throw new Error('Market data sources unavailable');
}

// GET /nse-movers?type=gainers|losers|both
app.get('/nse-movers', async (req, res) => {
  try {
    const { type = 'both' } = req.query;
    const data = await fetchMovers();
    if (type === 'gainers') return res.json({ gainers: data.gainers, cached: data.cached, fromCache: data.fromCache });
    if (type === 'losers')  return res.json({ losers:  data.losers,  cached: data.cached, fromCache: data.fromCache });
    res.json({ gainers: data.gainers, losers: data.losers, cached: data.cached, fromCache: data.fromCache });
  } catch (err) {
    console.error('[Movers] All sources failed:', err.message);
    res.status(503).json({ error: 'Market data temporarily unavailable', detail: err.message });
  }
});

// ── Bhavcopy proxy — DEPRECATED: NSE archives blocks all server IPs
// Using NSE equity-stockIndices API instead (see downloadNseEquityData)

// GET /download-bhavcopy?date=YYYYMMDD (kept for backward compat, returns 501)
app.get('/download-bhavcopy', (req, res) => {
  res.status(501).json({ error: 'Deprecated — use /nse-equity-data instead' });
});

// ── NSE Equity Data proxy — for Firebase Functions (GCP IPs blocked by NSE) ──
// GET /nse-equity-data?index=NIFTY%20500
// Firebase Functions calls this; VPS fetches from NSE equity-stockIndices API.

let _equitySession = { cookies: '', expiresAt: 0 };

app.get('/nse-equity-data', async (req, res) => {
  try {
    const { index = 'NIFTY 500' } = req.query;

    // Refresh NSE session if expired
    if (Date.now() >= _equitySession.expiresAt) {
      const sessionRes = await axios.get('https://www.nseindia.com', {
        timeout: 12_000,
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36',
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        },
      });
      const cookies = (sessionRes.headers['set-cookie'] || [])
        .map(c => c.split(';')[0]).filter(Boolean).join('; ');
      _equitySession = { cookies, expiresAt: Date.now() + 20 * 60 * 1000 };
      await new Promise(r => setTimeout(r, 800));
    }

    const apiRes = await axios.get(
      `https://www.nseindia.com/api/equity-stockIndices?index=${encodeURIComponent(String(index))}`,
      {
        timeout: 15_000,
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36',
          'Accept': 'application/json, text/plain, */*',
          'Referer': 'https://www.nseindia.com/market-data/live-equity-market',
          'Cookie': _equitySession.cookies,
        },
      }
    );

    res.json(apiRes.data);
    console.log(`[NSEProxy] ${index}: ${(apiRes.data?.data?.length || 0)} stocks`);
  } catch (err) {
    _equitySession.expiresAt = 0; // invalidate session on error
    console.error('[NSEProxy] Failed:', err.message);
    res.status(503).json({ error: err.message });
  }
});

// ── FII/DII proxy — for Firebase Functions (GCP IPs blocked by NSE) ──────────
// GET /nse-fiidii
// Firebase Function calls this; VPS fetches from NSE fiidiiTradeReact API.

app.get('/nse-fiidii', async (req, res) => {
  try {
    // Refresh session if needed (reuse _equitySession from equity proxy)
    if (Date.now() >= _equitySession.expiresAt) {
      const sessionRes = await axios.get('https://www.nseindia.com', {
        timeout: 12_000,
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36',
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        },
      });
      const cookies = (sessionRes.headers['set-cookie'] || [])
        .map(c => c.split(';')[0]).filter(Boolean).join('; ');
      _equitySession = { cookies, expiresAt: Date.now() + 20 * 60 * 1000 };
      await new Promise(r => setTimeout(r, 800));
    }

    const apiRes = await axios.get('https://www.nseindia.com/api/fiidiiTradeReact', {
      timeout: 15_000,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36',
        'Accept': 'application/json, text/plain, */*',
        'Referer': 'https://www.nseindia.com/reports/fii-dii',
        'Cookie': _equitySession.cookies,
      },
    });

    res.json(apiRes.data);
    const rows = Array.isArray(apiRes.data) ? apiRes.data : (apiRes.data?.data ?? []);
    console.log(`[NSEProxy] FII/DII: ${rows.length} rows`);
  } catch (err) {
    _equitySession.expiresAt = 0;
    console.error('[NSEProxy] FII/DII failed:', err.message);
    res.status(503).json({ error: err.message });
  }
});
// ── Option Chain endpoint ─────────────────────────────────────────────────────
// GET /option-chain?symbol=NIFTY&expiry=26-Jun-2025
//
// Fetches NSE option chain for a symbol + expiry combination.
// Results are cached 60s server-side — no polling needed from the app.
// Flutter calls this on screen open and on user-initiated refresh only.

const { fetchOptionChain } = require('./broker/optionChain');

app.get('/option-chain', async (req, res) => {
  try {
    const { symbol, expiry } = req.query;

    if (!symbol || typeof symbol !== 'string' || symbol.trim().length === 0) {
      return res.status(400).json({ error: 'symbol query param is required' });
    }

    const data = await fetchOptionChain(symbol.trim(), expiry?.trim() || null);
    res.json(data);
  } catch (err) {
    console.error('[OptionChain] Request failed:', err.message);
    res.status(503).json({ error: err.message });
  }
});

// POST /run-screeners
// Fetches NIFTY 500 quotes via Angel One, computes all screener buckets,
// returns JSON for Firebase Function to write to Firestore.

const { computeScreeners } = require('./broker/screener');

let _screenerRunning = false; // prevent overlapping runs

app.post('/run-screeners', async (req, res) => {
  if (_screenerRunning) {
    console.warn('[Screeners] Already running — skipping duplicate request');
    return res.status(409).json({ success: false, error: 'Already running' });
  }
  _screenerRunning = true;
  try {
    console.log('[Screeners] Starting computation via Angel One...');
    const results = await computeScreeners();
    res.json({ success: true, results });
    console.log('[Screeners] ✅ Computation complete, sent to Firebase Function');
  } catch (err) {
    console.error('[Screeners] Failed:', err.message);
    res.status(503).json({ success: false, error: err.message });
  } finally {
    _screenerRunning = false;
  }
});


// ── Backtest endpoint ─────────────────────────────────────────────────────────
// Runs a strategy simulation over real Angel One historical OHLCV candles.
//
// POST /backtest
// Body: {
//   underlying   string   — 'NIFTY' | 'BANKNIFTY' | 'FINNIFTY' | 'MIDCPNIFTY' | 'SENSEX'
//   timeframe    string   — '1m' | '3m' | '5m' | '15m' | '1H' | '1D'
//   entryConds   object[] — array of _Condition objects from the Flutter strategy builder
//   exitConds    object[] — (optional) exit conditions
//   legs         object[] — array of _Leg objects from the Flutter strategy builder
//   slPct        string   — stop-loss percentage e.g. '50'
//   tgtPct       string   — target percentage e.g. '100'
// }
// Response: {
//   success      boolean
//   totalPnl     number
//   totalTrades  number
//   winTrades    number
//   maxDrawdown  number
//   winRate      number
//   equityCurve  number[]
//   interval     string
//   candleCount  number
//   fromDate     string
//   toDate       string
//   source       'angel_one'
// }

const { runBacktest } = require('./broker/backtestEngine');

// In-flight guard — prevents a user hammering the button from spawning
// multiple parallel candle-fetch + simulation runs simultaneously.
const _backtestInFlight = new Map(); // key: userId (or 'anon'), value: true

app.post('/backtest', async (req, res) => {
  // Auth — require a valid Firebase ID token so only app users can call this.
  const authHeader = req.headers.authorization || '';
  const idToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;

  let callerUid = 'anon';
  if (idToken) {
    try {
      const decoded = await verifyToken(idToken);
      callerUid = decoded.uid;
    } catch (_) {
      // Token invalid — still allow the call (price data is not sensitive)
      // but log it so we can monitor abuse.
      console.warn('[Backtest] Invalid token — proceeding as anonymous');
    }
  }

  // One concurrent backtest per user
  if (_backtestInFlight.get(callerUid)) {
    return res.status(429).json({
      success: false,
      error: 'A backtest is already running. Please wait for it to complete.',
    });
  }

  const {
    underlying  = 'NIFTY',
    timeframe   = '15m',
    entryConds  = [],
    exitConds   = [],
    legs        = [],
    slPct       = '50',
    tgtPct      = '100',
    range       = '3 Months',
    action      = 'BUY',
    shares      = 10,
  } = req.body;

  // Basic validation
  if (typeof underlying !== 'string' || underlying.trim().length === 0) {
    return res.status(400).json({ success: false, error: 'underlying is required' });
  }
  if (typeof timeframe !== 'string' || timeframe.trim().length === 0) {
    return res.status(400).json({ success: false, error: 'timeframe is required' });
  }

  console.log(
    `[Backtest] Request from uid=${callerUid}: ` +
    `${underlying} ${timeframe} range=${range} | ${entryConds.length} entry conds | ` +
    `${legs.length} legs | SL=${slPct}% TGT=${tgtPct}%`
  );

  _backtestInFlight.set(callerUid, true);

  try {
    const result = await runBacktest({
      underlying: underlying.trim(),
      timeframe:  timeframe.trim(),
      entryConds,
      exitConds,
      legs,
      slPct,
      tgtPct,
      range,
      action,
      shares: parseInt(shares) || 10,
    });

    res.json({ success: true, ...result });
  } catch (err) {
    console.error('[Backtest] Failed:', err.message);
    res.status(500).json({ success: false, error: err.message });
  } finally {
    _backtestInFlight.delete(callerUid);
  }
});

// ── Order Execution endpoints ─────────────────────────────────────────────────
// Backed by orderExecutor.js which calls Angel One SmartAPI and syncs to Firestore.

const orderExecutor = require('./broker/orderExecutor');

// POST /place-order
// Body: { userId, symbol, exchange, action, orderType, quantity, price,
//         triggerPrice, strategyId, signalId, productType, validity, paperTrade }
// Note: Firebase Functions sends 'strategyId'; admin-signal path sends 'signalId'.
// Both are accepted — strategyId takes precedence.
app.post('/place-order', requireAuth(), async (req, res) => {
  try {
    const {
      userId, symbol, exchange, action, orderType,
      quantity, price, triggerPrice = 0,
      strategyId = null,   // new field — from Firebase Functions engine
      signalId   = null,   // legacy field — kept for admin-signal path
      paperTrade = false,
      productType = 'MIS',   // CNC | MIS | NRML — forwarded to Angel One
      validity    = 'DAY',   // DAY | IOC
    } = req.body;

    // Resolve the canonical strategy/signal id — prefer the new field name
    const resolvedStrategyId = strategyId ?? signalId;

    if (!userId || !symbol || !exchange || !action || !orderType || !quantity) {
      return res.status(400).json({
        success: false,
        error: 'userId, symbol, exchange, action, orderType, and quantity are required',
      });
    }

    const result = await orderExecutor.placeOrder({
      symbol, exchange, action, orderType,
      quantity, price, triggerPrice,
      userId,
      signalId:   resolvedStrategyId,   // orderExecutor stores this as signal_id / strategy_id
      strategyId: resolvedStrategyId,
      paperTrade,
      productType, validity,
    });

    res.json(result);
  } catch (err) {
    console.error('[API] /place-order failed:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /cancel-order
// Body: { angelOrderId, userId }
app.post('/cancel-order', requireAuth(), async (req, res) => {
  try {
    const { angelOrderId, userId } = req.body;

    if (!angelOrderId || !userId) {
      return res.status(400).json({ success: false, error: 'angelOrderId and userId are required' });
    }

    const result = await orderExecutor.cancelOrder({ angelOrderId, userId });
    res.json(result);
  } catch (err) {
    console.error('[API] /cancel-order failed:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /modify-order
// Body: { angelOrderId, orderType, quantity, price, triggerPrice, userId }
app.post('/modify-order', requireAuth(), async (req, res) => {
  try {
    const { angelOrderId, orderType, quantity, price, triggerPrice = 0, userId } = req.body;

    if (!angelOrderId || !orderType || !quantity || !userId) {
      return res.status(400).json({
        success: false,
        error: 'angelOrderId, orderType, quantity, and userId are required',
      });
    }

    const result = await orderExecutor.modifyOrder({
      angelOrderId, orderType, quantity, price, triggerPrice, userId,
    });

    res.json(result);
  } catch (err) {
    console.error('[API] /modify-order failed:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// GET /order-book/:userId — sync from Angel One then return all Firestore orders for user
app.get('/order-book/:userId', requireAuth('param'), async (req, res) => {
  try {
    const { userId } = req.params;

    if (!userId) {
      return res.status(400).json({ success: false, error: 'userId is required' });
    }

    // Sync the latest order book from Angel One first
    const syncResult = await orderExecutor.syncOrderBook(userId);

    // Then fetch from Firestore so the response is the single source of truth
    const snap = await require('firebase-admin')
      .firestore()
      .collection('orders')
      .where('user_id', '==', userId)
      .orderBy('placed_at', 'desc')
      .limit(100)
      .get();

    const orders = snap.docs.map(doc => ({ id: doc.id, ...doc.data() }));

    res.json({ success: true, synced: syncResult.synced, orders });
  } catch (err) {
    console.error('[API] /order-book failed:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ── Position sync endpoints ───────────────────────────────────────────────────
// Backed by positionManager.js which calls Angel One and syncs to Firestore.

const positionManager = require('./broker/positionManager');

// POST /sync-positions/:userId — fetch from Angel One, upsert to Firestore
app.post('/sync-positions/:userId', requireAuth('param'), async (req, res) => {
  try {
    const { userId } = req.params;

    if (!userId) {
      return res.status(400).json({ success: false, error: 'userId is required' });
    }

    const result = await positionManager.syncPositions(userId);
    res.json({ success: true, ...result });
  } catch (err) {
    console.error('[API] /sync-positions failed:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /close-position
// Body: { positionId, userId }
app.post('/close-position', requireAuth(), async (req, res) => {
  try {
    const { positionId, userId } = req.body;

    if (!positionId || !userId) {
      return res.status(400).json({
        success: false,
        error: 'positionId and userId are required',
      });
    }

    const result = await positionManager.closePosition({ positionId, userId });
    res.json(result);
  } catch (err) {
    console.error('[API] /close-position failed:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// GET /positions/:userId
// Returns all open positions for a user from Firestore.
// Flutter's PositionsScreen calls this to verify the sync button works even
// when the broker is offline. positionManager.syncPositions uses POST
// /sync-positions/:userId for the actual Angel One fetch; this endpoint is
// the lightweight read-only counterpart.

app.get('/positions/:userId', requireAuth('param'), async (req, res) => {
  try {
    const { userId } = req.params;
    if (!userId) {
      return res.status(400).json({ success: false, error: 'userId is required' });
    }

    const snap = await require('firebase-admin')
      .firestore()
      .collection('positions')
      .where('user_id', '==', userId)
      .where('status', '==', 'open')
      .orderBy('opened_at', 'desc')
      .limit(50)
      .get();

    const positions = snap.docs.map(doc => ({ id: doc.id, ...doc.data() }));

    console.log(`[API] /positions/${userId}: ${positions.length} open position(s)`);
    res.json({ success: true, positions });
  } catch (err) {
    console.error('[API] /positions failed:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// POST /broker/verify
// Body: { uid, brokerId }
// Reads the user's broker credentials from Firestore broker_connections subcollection,
// performs a test Angel One login using those credentials, and returns success/failure.
// Called by the Flutter BrokerRepository after saving credentials.
app.post('/broker/verify', async (req, res) => {
  try {
    // Authenticate the caller — require a valid Firebase ID token
    const authHeader = req.headers.authorization || '';
    const idToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
    if (!idToken) {
      return res.status(401).json({ success: false, error: 'Authorization token required' });
    }

    let callerUid;
    try {
      const decoded = await verifyToken(idToken);
      callerUid = decoded.uid;
    } catch (authErr) {
      return res.status(401).json({ success: false, error: 'Invalid or expired token' });
    }

    const { uid, brokerId = 'angel_one' } = req.body;

    if (!uid) {
      return res.status(400).json({ success: false, error: 'uid is required' });
    }

    // Only allow users to verify their own broker credentials
    if (callerUid !== uid) {
      return res.status(403).json({ success: false, error: 'Forbidden — uid mismatch' });
    }

    const admin = require('firebase-admin');
    const db = admin.firestore();

    // Read credentials from users/{uid}/broker_connections/{brokerId}
    const credsDoc = await db
      .collection('users')
      .doc(uid)
      .collection('broker_connections')
      .doc(brokerId)
      .get();

    if (!credsDoc.exists) {
      return res.status(404).json({
        success: false,
        error: 'Broker credentials not found. Please save your credentials first.',
      });
    }

    const creds = credsDoc.data();
    const { client_id, totp_secret, pin } = creds;

    // ── UPSTOX branch ─────────────────────────────────────────────────────
    // Upstox has no client-code login: the app API key + user PIN + TOTP
    // secret yield a daily access token. We persist the token + user_id so
    // the engine can reuse it (and re-login on expiry) without the user
    // re-entering anything.
    if (brokerId === 'upstox') {
      const api_key = creds.api_key;
      if (!api_key || !pin || !totp_secret) {
        return res.status(400).json({
          success: false,
          error: 'Incomplete credentials — api_key, PIN, and TOTP secret are required.',
        });
      }

      const upstox = require('./broker/upstox');
      let session;
      try {
        session = await upstox.loginWithTotp({
          apiKey: String(api_key).trim(),
          pin:    String(pin).trim(),
          totpSecret: String(totp_secret).trim(),
        });
      } catch (err) {
        console.warn(`[BrokerVerify] Upstox login failed for ${uid}:`, err.message);
        return res.status(200).json({ success: false, error: err.message });
      }

      await credsDoc.ref.update({
        is_connected:     true,
        client_id:        session.userId ?? '',
        user_id:          session.userId ?? null,
        user_name:        session.userName ?? null,
        access_token:     session.accessToken,
        // Upstox tokens expire at 03:30 AM IST the following day.
        // Store the expiry so the morning expiry sweep can notify users
        // if for some reason the TOTP re-login fails overnight.
        token_expires_at: (() => {
          const IST = 5.5 * 60 * 60 * 1000;
          const istNow = new Date(Date.now() + IST);
          const target = new Date(istNow.getTime());
          target.setUTCHours(3, 30, 0, 0); // 03:30 IST = 22:00 UTC previous day
          if (istNow.getTime() >= target.getTime()) target.setUTCDate(target.getUTCDate() + 1);
          return target.getTime();
        })(),
        last_verified_at: admin.firestore.FieldValue.serverTimestamp(),
      });

      console.log(`[BrokerVerify] ✅ Upstox connected for ${uid} (client: ${session.userId ?? '?'})`);
      return res.json({ success: true, user_id: session.userId ?? null });
    }
    // ───────────────────────────────────────────────────────────────────────

    if (!client_id || !totp_secret || !pin) {
      return res.status(400).json({
        success: false,
        error: 'Incomplete credentials — client_id, totp_secret, and pin are required.',
      });
    }

    // Use the platform's API key — users no longer need their own SmartAPI app.
    const api_key = config.angel.apiKey;
    if (!api_key) {
      return res.status(500).json({
        success: false,
        error: 'Server configuration error: platform API key not set.',
      });
    }

    // Perform a test login using the user's credentials
    const speakeasy = require('speakeasy');
    const axios = require('axios');

    const totp = speakeasy.totp({
      secret:   totp_secret,
      encoding: 'base32',
    });

    console.log(`[BrokerVerify] Testing Angel One login for user ${uid} (client: ${client_id})...`);

    let loginRes;
    try {
      loginRes = await axios.post(
        'https://apiconnect.angelone.in/rest/auth/angelbroking/user/v1/loginByPassword',
        {
          clientcode: client_id,
          password:   pin,
          totp,
        },
        {
          headers: {
            'Content-Type':     'application/json',
            'Accept':           'application/json',
            'X-UserType':       'USER',
            'X-SourceID':       'WEB',
            'X-ClientLocalIP':  '127.0.0.1',
            'X-ClientPublicIP': '127.0.0.1',
            'X-MACAddress':     '00:00:00:00:00:00',
            'X-PrivateKey':     api_key,
          },
          timeout: 15_000,
        }
      );
    } catch (netErr) {
      console.error(`[BrokerVerify] Network error for ${uid}:`, netErr.message);
      return res.status(503).json({
        success: false,
        error: `Could not reach Angel One API: ${netErr.message}`,
      });
    }

    if (loginRes.data?.status !== true) {
      const reason = loginRes.data?.message || 'Login failed';
      console.warn(`[BrokerVerify] Login failed for ${uid}: ${reason}`);
      return res.status(200).json({ success: false, error: reason });
    }

    // Login succeeded — update last_verified_at and is_connected in Firestore
    // (Flutter also updates these, but the server is the authoritative verifier)
    await credsDoc.ref.update({
      is_connected:     true,
      last_verified_at: admin.firestore.FieldValue.serverTimestamp(),
    });

    console.log(`[BrokerVerify] ✅ Verified Angel One for user ${uid}`);
    res.json({ success: true });
  } catch (err) {
    console.error('[BrokerVerify] Unexpected error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ── POST /broker/verify/dhan ──────────────────────────────────────────────────
app.post('/broker/verify/dhan', async (req, res) => {
  try {
    const idToken = (req.headers.authorization || '').replace('Bearer ', '');
    if (!idToken) return res.status(401).json({ success: false, error: 'Auth required' });
    const decoded = await verifyToken(idToken);
    const { uid } = req.body;
    if (!uid || decoded.uid !== uid) return res.status(403).json({ success: false, error: 'Forbidden' });
    const snap = await admin.firestore().collection('users').doc(uid).collection('broker_connections').doc('dhan').get();
    if (!snap.exists) return res.status(404).json({ success: false, error: 'Credentials not found' });
    const d = snap.data();
    if (!d.client_id || !d.access_token) return res.status(400).json({ success: false, error: 'client_id and access_token are required' });
    const dhanAdapter = require('./broker/dhan');
    try { await dhanAdapter.loginWithCreds({ clientId: d.client_id, accessToken: d.access_token }); }
    catch (e) { return res.json({ success: false, error: e.message }); }
    await snap.ref.update({
      is_connected:        true,
      disconnected_reason: admin.firestore.FieldValue.delete(),
      disconnected_at:     admin.firestore.FieldValue.delete(),
      // Dhan tokens expire at midnight IST — store the expiry so the Flutter
      // expiry sweep and the amber reconnect tier both work correctly.
      token_expires_at:    dhanAdapter.midnightIst(),
      last_verified_at:    admin.firestore.FieldValue.serverTimestamp(),
    });
    console.log(`[BrokerVerify] ✅ Dhan verified for ${uid}`);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

// ── Alice Blue OAuth endpoints ────────────────────────────────────────────────
// Alice Blue uses OAuth (redirect-based) auth since 2024.
// Flow:
//   1. GET  /oauth/login/alice_blue?uid=  → returns { loginUrl }
//   2. User logs in on Alice Blue site → redirected to callback with authCode + userId
//   3. POST /oauth/exchange/alice_blue  → exchanges authCode for userSession → saves to Firestore

app.get('/oauth/login/alice_blue', async (req, res) => {
  try {
    const { uid } = req.query;
    if (!uid) return res.status(400).json({ success: false, error: 'uid is required' });
    const snap = await admin.firestore().collection('users').doc(uid).collection('broker_connections').doc('alice_blue').get();
    if (!snap.exists) return res.status(404).json({ success: false, error: 'Alice Blue credentials not saved yet' });
    const { app_code } = snap.data();
    if (!app_code) return res.status(400).json({ success: false, error: 'app_code not found — save credentials first' });
    const ab = require('./broker/aliceblue');
    const loginUrl = ab.buildLoginUrl({ appCode: app_code });
    res.json({ success: true, loginUrl });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Called by the Flutter app after the WebView intercepts the callback URL
// and extracts authCode + userId from it.
app.post('/oauth/exchange/alice_blue', async (req, res) => {
  try {
    const idToken = (req.headers.authorization || '').replace('Bearer ', '');
    if (!idToken) return res.status(401).json({ success: false, error: 'Auth required' });
    await verifyToken(idToken);
    const { uid, auth_code, user_id } = req.body;
    if (!uid || !auth_code || !user_id) {
      return res.status(400).json({ success: false, error: 'uid, auth_code, and user_id are required' });
    }
    const snap = await admin.firestore()
      .collection('users').doc(uid)
      .collection('broker_connections').doc('alice_blue').get();
    if (!snap.exists) {
      return res.status(404).json({ success: false, error: 'Alice Blue credentials not found — save App Code first' });
    }
    const { api_secret } = snap.data();
    if (!api_secret) return res.status(400).json({ success: false, error: 'api_secret not found in credentials' });
    const ab = require('./broker/aliceblue');
    const { userSession, clientId } = await ab.exchangeToken({ authCode: auth_code, userId: user_id, apiSecret: api_secret });
    const expiresAt = ab._tokenExpiresAt();
    await snap.ref.update({
      user_session:     userSession,
      user_id:          user_id,
      client_id:        clientId,
      token_expires_at: expiresAt,
      is_connected:     true,
      last_verified_at: admin.firestore.FieldValue.serverTimestamp(),
    });
    console.log(`[OAuth/AliceBlue] ✅ Token exchanged (mobile flow) for user ${uid} (client: ${clientId})`);
    res.json({ success: true });
  } catch (err) {
    console.error('[OAuth/AliceBlue] Exchange error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// Server-side callback (browser redirect from Alice Blue — not used in mobile flow)
// Alice Blue redirects to the registered URL with: ?authCode=...&userId=...
// (no uid in params — the mobile WebView flow uses POST /oauth/exchange/alice_blue instead)
app.get('/oauth/callback/alice_blue', async (req, res) => {
  const { authCode, userId } = req.query;
  if (!authCode || !userId) {
    console.warn('[OAuth/AliceBlue] Callback missing authCode or userId:', req.query);
    return res.redirect(`${config.server.publicUrl}/oauth/error?broker=alice_blue&reason=missing_params`);
  }
  try {
    // Find the user's Firestore doc by client_id = userId (Alice Blue client code)
    const db = admin.firestore();
    const usersSnap = await db.collectionGroup('broker_connections')
      .where('broker_id', '==', 'alice_blue')
      .where('client_id', '==', userId)
      .limit(1)
      .get();
    if (usersSnap.empty) {
      console.warn(`[OAuth/AliceBlue] No doc found for client_id=${userId}`);
      return res.redirect(`${config.server.publicUrl}/oauth/error?broker=alice_blue&reason=credentials_not_found`);
    }
    const snap = usersSnap.docs[0];
    const { api_secret } = snap.data();
    const ab = require('./broker/aliceblue');
    const { userSession, clientId } = await ab.exchangeToken({ authCode, userId, apiSecret: api_secret });
    const expiresAt = ab._tokenExpiresAt();
    await snap.ref.update({
      user_session:     userSession,
      user_id:          userId,
      client_id:        clientId,
      token_expires_at: expiresAt,
      is_connected:     true,
      last_verified_at: admin.firestore.FieldValue.serverTimestamp(),
    });
    console.log(`[OAuth/AliceBlue] ✅ Token saved via browser callback for client ${clientId}`);
    res.redirect(`${OAUTH_SUCCESS_URL}?broker=alice_blue`);
  } catch (err) {
    console.error('[OAuth/AliceBlue] Callback error:', err.message);
    res.redirect(`${config.server.publicUrl}/oauth/error?broker=alice_blue&reason=${encodeURIComponent(err.message)}`);
  }
});

// ── POST /broker/verify/alice_blue ────────────────────────────────────────────
// Lightweight re-verify: confirms the stored userSession is still valid by
// fetching the user's profile. Called by the app's "Re-verify" button.
app.post('/broker/verify/alice_blue', async (req, res) => {
  try {
    const idToken = (req.headers.authorization || '').replace('Bearer ', '');
    if (!idToken) return res.status(401).json({ success: false, error: 'Auth required' });
    const decoded = await verifyToken(idToken);
    const { uid } = req.body;
    if (!uid || decoded.uid !== uid) return res.status(403).json({ success: false, error: 'Forbidden' });
    const snap = await admin.firestore().collection('users').doc(uid).collection('broker_connections').doc('alice_blue').get();
    if (!snap.exists) return res.status(404).json({ success: false, error: 'Credentials not found' });
    const d = snap.data();
    if (!d.user_session) {
      // No session yet — credentials saved but OAuth not completed
      return res.json({ success: false, requires_oauth: true, error: 'Alice Blue login required — please complete the OAuth login step' });
    }
    // Treat presence of a valid session as connected; Alice Blue sessions are
    // long-lived (no fixed daily expiry). The app can re-trigger OAuth if
    // orders start failing due to session expiry.
    await snap.ref.update({ is_connected: true, last_verified_at: admin.firestore.FieldValue.serverTimestamp() });
    console.log(`[BrokerVerify] ✅ Alice Blue verified for ${uid}`);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

// ── POST /broker/verify/kotak_neo ─────────────────────────────────────────────
// New Kotak Neo API: access_token + client_id (UCC) + mobile + pin (MPIN) + totp_secret
app.post('/broker/verify/kotak_neo', async (req, res) => {
  try {
    const idToken = (req.headers.authorization || '').replace('Bearer ', '');
    if (!idToken) return res.status(401).json({ success: false, error: 'Auth required' });
    const decoded = await verifyToken(idToken);
    const { uid } = req.body;
    if (!uid || decoded.uid !== uid) return res.status(403).json({ success: false, error: 'Forbidden' });
    const snap = await admin.firestore().collection('users').doc(uid).collection('broker_connections').doc('kotak_neo').get();
    if (!snap.exists) return res.status(404).json({ success: false, error: 'Credentials not found' });
    const d = snap.data();
    if (!d.access_token || !d.client_id || !d.mobile || !d.pin || !d.totp_secret) {
      return res.status(400).json({ success: false, error: 'Kotak Neo credentials are outdated. Please reconfigure your Kotak Neo account in the app — the API has changed and requires an Access Token and Client Code instead of Consumer Key/Secret.' });
    }
    const kn = require('./broker/kotakneo');
    try {
      await kn.loginWithCreds({
        accessToken: d.access_token,
        ucc:         d.client_id,
        mobile:      d.mobile,
        mpin:        d.pin,
        totpSecret:  d.totp_secret,
      });
    } catch (e) {
      return res.json({ success: false, error: e.message });
    }
    await snap.ref.update({ is_connected: true, last_verified_at: admin.firestore.FieldValue.serverTimestamp() });
    console.log(`[BrokerVerify] ✅ Kotak Neo verified for ${uid}`);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

// ── POST /broker/verify/mstock ────────────────────────────────────────────────
// MStock Type-B auth — api.mstock.trade
//   Step 1 — POST /openapi/typeb/connect/login  (JSON: clientcode+password+totp)
//   Step 2 — POST /openapi/typeb/session/verifytotp  (JSON: refreshToken+totp, header X-PrivateKey)
//   TOTP secret is REQUIRED — no headless login without it.
// Required Firestore fields: client_id, api_key, password, totp_secret
app.post('/broker/verify/mstock', async (req, res) => {
  try {
    const idToken = (req.headers.authorization || '').replace('Bearer ', '');
    if (!idToken) return res.status(401).json({ success: false, error: 'Auth required' });
    const decoded = await verifyToken(idToken);
    const { uid } = req.body;
    if (!uid || decoded.uid !== uid) return res.status(403).json({ success: false, error: 'Forbidden' });
    const snap = await admin.firestore().collection('users').doc(uid).collection('broker_connections').doc('mstock').get();
    if (!snap.exists) return res.status(404).json({ success: false, error: 'Credentials not found' });
    const d = snap.data();
    console.log(`[MStock verify] uid=${uid} fields: client_id=${!!d.client_id} api_key=${!!d.api_key} password=${!!d.password} totp_secret=${!!d.totp_secret}`);
    if (!d.client_id || !d.api_key || !d.password || !d.totp_secret) {
      return res.status(400).json({ success: false, error: 'client_id, api_key, password and totp_secret are required' });
    }
    const ms = require('./broker/mstock');
    try {
      await ms.loginWithCreds({
        clientId:   d.client_id,
        apiKey:     d.api_key,
        password:   d.password,
        totpSecret: d.totp_secret ?? null,
      });
    } catch (e) { return res.json({ success: false, error: e.message }); }
    await snap.ref.update({ is_connected: true, last_verified_at: admin.firestore.FieldValue.serverTimestamp() });
    console.log(`[BrokerVerify] ✅ MStock verified for ${uid}`);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});

// ── POST /broker/verify/shoonya ──────────────────────────────────────────────
// Shoonya now uses OAuth — validates credentials and returns the login URL
// using the correct domain for the user's registered IP version:
//   IPv4 egress → api.shoonya.com
//   IPv6 egress → trade.shoonya.com  (Shoonya's documented requirement)
app.post('/broker/verify/shoonya', async (req, res) => {
  try {
    const idToken = (req.headers.authorization || '').replace('Bearer ', '');
    if (!idToken) return res.status(401).json({ success: false, error: 'Auth required' });
    const decoded = await verifyToken(idToken);
    const { uid } = req.body;
    if (!uid || decoded.uid !== uid) return res.status(403).json({ success: false, error: 'Forbidden' });
    const snap = await admin.firestore().collection('users').doc(uid).collection('broker_connections').doc('shoonya').get();
    if (!snap.exists) return res.status(404).json({ success: false, error: 'Credentials not found' });
    const d = snap.data();
    if (!d.app_key || !d.secret_code)
      return res.status(400).json({ success: false, error: 'app_key and secret_code are required' });
    const { getEgressIp } = require('./broker/ipRouter');
    const egressIp  = await getEgressIp(uid, null).catch(() => process.env.SERVER_IP || '31.172.87.141');
    const ipVersion = String(egressIp ?? '').includes(':') ? 'ipv6' : 'ipv4';
    if (d.susertoken && (d.token_expires_at ?? 0) > Date.now()) {
      await snap.ref.update({ is_connected: true, last_verified_at: admin.firestore.FieldValue.serverTimestamp() });
      return res.json({ success: true });
    }
    const sh = require('./broker/shoonya');
    const loginUrl = sh.buildLoginUrl({ appKey: d.app_key, uid, ipVersion });
    console.log(`[OAuth/Shoonya] verify for ${uid}: ipVersion=${ipVersion} egressIp=${egressIp} loginUrl=${loginUrl}`);
    res.json({ success: false, requires_oauth: true, loginUrl, error: 'Shoonya OAuth login required' });
  } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});
// ── GET /oauth/login/shoonya?uid= ─────────────────────────────────────────────
app.get('/oauth/login/shoonya', async (req, res) => {
  try {
    const { uid } = req.query;
    if (!uid) return res.status(400).json({ error: 'uid required' });
    const snap = await admin.firestore().collection('users').doc(uid).collection('broker_connections').doc('shoonya').get();
    if (!snap.exists) return res.status(404).json({ error: 'Shoonya credentials not saved' });
    const d = snap.data();
    if (!d.app_key) return res.status(400).json({ error: 'app_key not saved' });
    const { getEgressIp } = require('./broker/ipRouter');
    const egressIp  = await getEgressIp(uid, null).catch(() => process.env.SERVER_IP || '31.172.87.141');
    const ipVersion = String(egressIp ?? '').includes(':') ? 'ipv6' : 'ipv4';
    const sh = require('./broker/shoonya');
    const loginUrl = sh.buildLoginUrl({ appKey: d.app_key, uid, ipVersion });
    console.log(`[OAuth/Shoonya] login for ${uid}: ipVersion=${ipVersion} egressIp=${egressIp}`);
    res.json({ loginUrl });
  } catch (err) { res.status(500).json({ error: err.message }); }
});
// ── POST /oauth/exchange/shoonya ──────────────────────────────────────────────
// Called by the app after the WebView captures ?code= from the redirect.
app.post('/oauth/exchange/shoonya', async (req, res) => {
  try {
    const { uid, auth_code } = req.body;
    if (!uid || !auth_code) return res.status(400).json({ success: false, error: 'uid and auth_code are required' });
    const snap = await admin.firestore().collection('users').doc(uid).collection('broker_connections').doc('shoonya').get();
    if (!snap.exists) return res.status(404).json({ success: false, error: 'Shoonya credentials not saved' });
    const d = snap.data();
    if (!d.app_key || !d.secret_code) return res.status(400).json({ success: false, error: 'app_key and secret_code required' });
    const { getEgressIp } = require('./broker/ipRouter');
    const egressIp  = await getEgressIp(uid, null).catch(() => process.env.SERVER_IP || '31.172.87.141');
    const ipVersion = String(egressIp ?? '').includes(':') ? 'ipv6' : 'ipv4';
    const keyPreview = `${String(d.app_key).slice(0, 4)}…(len=${String(d.app_key).length})`;
    console.log(`[OAuth/Shoonya] exchange for ${uid}: app_key=${keyPreview} code=${String(auth_code).slice(0, 6)}… ipVersion=${ipVersion} egressIp=${egressIp}`);
    const sh = require('./broker/shoonya');
    let session;
    try {
      session = await sh.exchangeToken(
        { appKey: d.app_key, secretCode: d.secret_code, authCode: auth_code, ipVersion }, uid
      );
    } catch (e) {
      const isIpBlock = e.message.includes('INVALID_IP') || e.message.includes('Invalid Input');
      const domainNote = ipVersion === 'ipv6'
        ? ' (IPv6 users must use trade.shoonya.com — ensure the IP shown is the correct IPv6 address)'
        : ' (IPv4 users must use api.shoonya.com)';
      const userMsg = isIpBlock
        ? `IP not whitelisted at Shoonya — open Profile → API Key Generation and add ${egressIp} as Primary IP${domainNote}, then try connecting again.`
        : e.message;
      console.error(`[OAuth/Shoonya] Exchange failed for ${uid}: ${e.message} (egress: ${egressIp})`);
      return res.json({ success: false, error: userMsg });
    }
    await snap.ref.update({
      is_connected:        true,
      disconnected_reason: null,
      susertoken:          session.susertoken,
      user_id:             session.userId ?? d.user_id ?? '',
      ip_version:          ipVersion,
      token_expires_at:    Date.now() + 24 * 60 * 60 * 1000,
      last_verified_at:    admin.firestore.FieldValue.serverTimestamp(),
    });
    console.log(`[OAuth/Shoonya] ✅ Token saved for ${uid} (ipVersion=${ipVersion})`);
    res.json({ success: true });
  } catch (err) { res.status(500).json({ success: false, error: err.message }); }
});
// ── GET /oauth/callback/shoonya ───────────────────────────────────────────────
// Browser fallback — fires when the registered redirect URL points at the server.
app.get('/oauth/callback/shoonya', async (req, res) => {
  const { code, state: stateUid, client_id: clientId } = req.query;
  if (!code) {
    console.warn('[OAuth/Shoonya] Callback missing code');
    return res.redirect(`${config.server.publicUrl}/oauth/error?broker=shoonya&reason=missing_code`);
  }
  try {
    let snap = null;
    if (stateUid) {
      const s = await admin.firestore().collection('users').doc(stateUid).collection('broker_connections').doc('shoonya').get();
      if (s.exists) snap = s;
    }
    if (!snap && clientId) {
      const group = await admin.firestore().collectionGroup('broker_connections').get();
      snap = group.docs.find(d => d.id === 'shoonya' && d.data()?.app_key === clientId) ?? null;
    }
    if (!snap) {
      return res.redirect(`${config.server.publicUrl}/oauth/error?broker=shoonya&reason=credentials_not_found`);
    }
    const uid = snap.ref.path.split('/')[1];
    const d   = snap.data();
    if (!d.app_key || !d.secret_code) {
      return res.redirect(`${config.server.publicUrl}/oauth/error?broker=shoonya&reason=app_key_and_secret_required`);
    }
    const { getEgressIp } = require('./broker/ipRouter');
    const egressIp  = await getEgressIp(uid, null).catch(() => process.env.SERVER_IP || '31.172.87.141');
    const ipVersion = String(egressIp ?? '').includes(':') ? 'ipv6' : 'ipv4';
    const sh = require('./broker/shoonya');
    const session = await sh.exchangeToken(
      { appKey: d.app_key, secretCode: d.secret_code, authCode: code, ipVersion }, uid
    );
    await snap.ref.update({
      is_connected:        true,
      disconnected_reason: null,
      susertoken:          session.susertoken,
      user_id:             session.userId ?? d.user_id ?? '',
      ip_version:          ipVersion,
      token_expires_at:    Date.now() + 24 * 60 * 60 * 1000,
      last_verified_at:    admin.firestore.FieldValue.serverTimestamp(),
    });
    console.log(`[OAuth/Shoonya] ✅ Token saved via browser callback for ${uid} (ipVersion=${ipVersion})`);
    res.redirect(`${OAUTH_SUCCESS_URL}?broker=shoonya&uid=${uid}`);
  } catch (err) {
    console.error('[OAuth/Shoonya] Callback error:', err.message);
    res.redirect(`${config.server.publicUrl}/oauth/error?broker=shoonya&reason=${encodeURIComponent(err.message)}`);
  }
});
// ── OAuth login URL endpoints ─────────────────────────────────────────────────
// GET /oauth/login/zerodha?uid={uid}  — returns { loginUrl }
// GET /oauth/login/fyers?uid={uid}    — returns { loginUrl }
// The Flutter app opens loginUrl in a WebView.
//
// redirect_uri is hardcoded to http://localhost/oauth/callback/{broker} inside
// each broker's buildLoginUrl().  The WebView intercepts that navigation before
// any real network request is made, extracts the token from the URL, and POSTs
// it to /oauth/exchange/{broker}.  This URL must be registered exactly as-is in
// the broker's developer portal.  Do NOT change it to the server's public IP.

app.get('/oauth/login/zerodha', async (req, res) => {
  try {
    const { uid } = req.query;
    if (!uid) return res.status(400).json({ success: false, error: 'uid is required' });
    const snap = await admin.firestore().collection('users').doc(uid).collection('broker_connections').doc('zerodha').get();
    if (!snap.exists) return res.status(404).json({ success: false, error: 'Zerodha credentials not saved yet' });
    const { api_key } = snap.data();
    if (!api_key) return res.status(400).json({ success: false, error: 'api_key not found — save credentials first' });
    const zerodha = require('./broker/zerodha');
    const loginUrl = zerodha.buildLoginUrl({ apiKey: api_key, uid });
    res.json({ success: true, loginUrl });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/oauth/login/fyers', async (req, res) => {
  try {
    const { uid } = req.query;
    if (!uid) return res.status(400).json({ success: false, error: 'uid is required' });
    const snap = await admin.firestore().collection('users').doc(uid).collection('broker_connections').doc('fyers').get();
    if (!snap.exists) return res.status(404).json({ success: false, error: 'Fyers credentials not saved yet' });
    const { app_id } = snap.data();
    if (!app_id) return res.status(400).json({ success: false, error: 'app_id not found — save credentials first' });
    const fyers = require('./broker/fyers');
    const loginUrl = fyers.buildLoginUrl({ appId: app_id, uid });
    res.json({ success: true, loginUrl });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ── OAuth callback endpoints ──────────────────────────────────────────────────
// These are called by Zerodha/Fyers after the user logs in.
// They exchange the token and save to Firestore, then redirect to a
// success page the WebView detects to close itself.

const OAUTH_SUCCESS_URL = `${config.server.publicUrl}/oauth/success`;

// ── POST /oauth/exchange/zerodha ──────────────────────────────────────────────
// Called directly by the Flutter app (not the browser) after the WebView
// intercepts the callback redirect and extracts the request_token from the URL.
// This avoids the mobile device needing to reach the server as a browser target.
app.post('/oauth/exchange/zerodha', async (req, res) => {
  try {
    const idToken = (req.headers.authorization || '').replace('Bearer ', '');
    if (!idToken) return res.status(401).json({ success: false, error: 'Auth required' });
    await verifyToken(idToken); // validates Firebase token

    const { uid, request_token } = req.body;
    if (!uid || !request_token) {
      return res.status(400).json({ success: false, error: 'uid and request_token are required' });
    }

    const snap = await admin.firestore()
      .collection('users').doc(uid)
      .collection('broker_connections').doc('zerodha').get();
    if (!snap.exists) {
      return res.status(404).json({ success: false, error: 'Zerodha credentials not found — save API key first' });
    }

    const { api_key, api_secret } = snap.data();
    const zerodha = require('./broker/zerodha');
    const { accessToken, userId: kiteUserId } = await zerodha.exchangeToken({
      apiKey: api_key, apiSecret: api_secret, requestToken: request_token,
    });
    const expiresAt = zerodha._tokenExpiresAt();

    await snap.ref.update({
      access_token:     accessToken,
      token_expires_at: expiresAt,
      kite_user_id:     kiteUserId ?? null,
      is_connected:     true,
      last_verified_at: admin.firestore.FieldValue.serverTimestamp(),
    });

    console.log(`[OAuth/Zerodha] ✅ Token exchanged (mobile flow) for user ${uid}`);
    res.json({ success: true });
  } catch (err) {
    console.error('[OAuth/Zerodha] Exchange error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ── POST /oauth/exchange/fyers ────────────────────────────────────────────────
app.post('/oauth/exchange/fyers', async (req, res) => {
  try {
    const idToken = (req.headers.authorization || '').replace('Bearer ', '');
    if (!idToken) return res.status(401).json({ success: false, error: 'Auth required' });
    await verifyToken(idToken);

    const { uid, auth_code } = req.body;
    if (!uid || !auth_code) {
      return res.status(400).json({ success: false, error: 'uid and auth_code are required' });
    }

    const snap = await admin.firestore()
      .collection('users').doc(uid)
      .collection('broker_connections').doc('fyers').get();
    if (!snap.exists) {
      return res.status(404).json({ success: false, error: 'Fyers credentials not found — save App ID first' });
    }

    const { app_id, app_secret } = snap.data();
    // Log first/last 4 chars of secret so we can verify it matches the portal
    // without exposing the full secret in logs.
    const secretPreview = app_secret
      ? `${app_secret.slice(0, 4)}…${app_secret.slice(-4)} (len=${app_secret.length})`
      : 'MISSING';
    console.log(`[OAuth/Fyers] exchange: app_id=${app_id} secret=${secretPreview}`);
    const fyers = require('./broker/fyers');
    const { accessToken } = await fyers.exchangeToken({
      appId: app_id, appSecret: app_secret, authCode: auth_code,
    });
    const expiresAt = fyers._tokenExpiresAt();

    await snap.ref.update({
      access_token:     accessToken,
      token_expires_at: expiresAt,
      is_connected:     true,
      last_verified_at: admin.firestore.FieldValue.serverTimestamp(),
    });

    console.log(`[OAuth/Fyers] ✅ Token exchanged (mobile flow) for user ${uid}`);
    res.json({ success: true });
  } catch (err) {
    console.error('[OAuth/Fyers] Exchange error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/oauth/callback/zerodha', async (req, res) => {
  const { request_token, state: uid, action } = req.query;
  if (action === 'login_failed' || !request_token || !uid) {
    console.warn('[OAuth/Zerodha] Callback missing token or uid');
    return res.redirect(`${config.server.publicUrl}/oauth/error?broker=zerodha`);
  }
  try {
    const snap = await admin.firestore().collection('users').doc(uid).collection('broker_connections').doc('zerodha').get();
    if (!snap.exists) return res.redirect(`${config.server.publicUrl}/oauth/error?broker=zerodha&reason=credentials_not_found`);
    const { api_key, api_secret } = snap.data();
    const zerodha = require('./broker/zerodha');
    const { accessToken, userId: kiteUserId } = await zerodha.exchangeToken({ apiKey: api_key, apiSecret: api_secret, requestToken: request_token });
    const expiresAt = zerodha._tokenExpiresAt();
    await snap.ref.update({
      access_token:    accessToken,
      token_expires_at: expiresAt,
      kite_user_id:    kiteUserId ?? null,
      is_connected:    true,
      last_verified_at: admin.firestore.FieldValue.serverTimestamp(),
    });
    console.log(`[OAuth/Zerodha] ✅ Token saved for user ${uid}`);
    res.redirect(`${OAUTH_SUCCESS_URL}?broker=zerodha&uid=${uid}`);
  } catch (err) {
    console.error('[OAuth/Zerodha] Callback error:', err.message);
    res.redirect(`${config.server.publicUrl}/oauth/error?broker=zerodha&reason=${encodeURIComponent(err.message)}`);
  }
});

app.get('/oauth/callback/fyers', async (req, res) => {
  const { auth_code: authCode, state: uid } = req.query;
  if (!authCode || !uid) {
    console.warn('[OAuth/Fyers] Callback missing auth_code or uid');
    return res.redirect(`${config.server.publicUrl}/oauth/error?broker=fyers`);
  }
  try {
    const snap = await admin.firestore().collection('users').doc(uid).collection('broker_connections').doc('fyers').get();
    if (!snap.exists) return res.redirect(`${config.server.publicUrl}/oauth/error?broker=fyers&reason=credentials_not_found`);
    const { app_id, app_secret } = snap.data();
    const fyers = require('./broker/fyers');
    const { accessToken } = await fyers.exchangeToken({ appId: app_id, appSecret: app_secret, authCode });
    const expiresAt = fyers._tokenExpiresAt();
    await snap.ref.update({
      access_token:     accessToken,
      token_expires_at: expiresAt,
      is_connected:     true,
      last_verified_at: admin.firestore.FieldValue.serverTimestamp(),
    });
    console.log(`[OAuth/Fyers] ✅ Token saved for user ${uid}`);
    res.redirect(`${OAUTH_SUCCESS_URL}?broker=fyers&uid=${uid}`);
  } catch (err) {
    console.error('[OAuth/Fyers] Callback error:', err.message);
    res.redirect(`${config.server.publicUrl}/oauth/error?broker=fyers&reason=${encodeURIComponent(err.message)}`);
  }
});

// Simple success/error pages — the Flutter WebView detects these URLs
app.get('/oauth/success', (req, res) => {
  const { broker } = req.query;
  res.send(`<html><body style="font-family:sans-serif;text-align:center;padding:40px"><h2>✅ ${broker} Connected</h2><p>You can close this window.</p></body></html>`);
});
app.get('/oauth/error', (req, res) => {
  const { broker, reason } = req.query;
  res.send(`<html><body style="font-family:sans-serif;text-align:center;padding:40px"><h2>❌ ${broker} Connection Failed</h2><p>${reason ?? 'Unknown error'}</p><p>Please try again.</p></body></html>`);
});

// ── POST /broker/verify/zerodha ───────────────────────────────────────────────
// Zerodha/Fyers don't need a traditional verify — the OAuth callback already
// validates credentials. This endpoint just checks if a valid token exists.
app.post('/broker/verify/zerodha', async (req, res) => {
  try {
    const idToken = (req.headers.authorization || '').replace('Bearer ', '');
    if (!idToken) return res.status(401).json({ success: false, error: 'Auth required' });
    const decoded = await verifyToken(idToken);
    const { uid } = req.body;
    if (!uid || decoded.uid !== uid) return res.status(403).json({ success: false, error: 'Forbidden' });
    const snap = await admin.firestore().collection('users').doc(uid).collection('broker_connections').doc('zerodha').get();
    if (!snap.exists) return res.status(404).json({ success: false, error: 'Credentials not found' });
    const d = snap.data();
    // If access_token is already set and not expired, that's a valid connection
    if (d.access_token && d.token_expires_at > Date.now()) {
      return res.json({ success: true, message: 'token_valid' });
    }
    // No token yet — tell Flutter to initiate the WebView OAuth flow
    res.json({ success: false, error: 'oauth_required', requires_oauth: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/broker/verify/fyers', async (req, res) => {
  try {
    const idToken = (req.headers.authorization || '').replace('Bearer ', '');
    if (!idToken) return res.status(401).json({ success: false, error: 'Auth required' });
    const decoded = await verifyToken(idToken);
    const { uid } = req.body;
    if (!uid || decoded.uid !== uid) return res.status(403).json({ success: false, error: 'Forbidden' });
    const snap = await admin.firestore().collection('users').doc(uid).collection('broker_connections').doc('fyers').get();
    if (!snap.exists) return res.status(404).json({ success: false, error: 'Credentials not found' });
    const d = snap.data();
    if (d.access_token && d.token_expires_at > Date.now()) {
      return res.json({ success: true, message: 'token_valid' });
    }
    res.json({ success: false, error: 'oauth_required', requires_oauth: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ── POST /broker/verify/groww ─────────────────────────────────────────────────
app.post('/broker/verify/groww', async (req, res) => {
  try {
    const idToken = (req.headers.authorization || '').replace('Bearer ', '');
    if (!idToken) return res.status(401).json({ success: false, error: 'Auth required' });
    const decoded = await verifyToken(idToken);
    const { uid } = req.body;
    if (!uid || decoded.uid !== uid) return res.status(403).json({ success: false, error: 'Forbidden' });
    const snap = await admin.firestore().collection('users').doc(uid).collection('broker_connections').doc('groww').get();
    if (!snap.exists) return res.status(404).json({ success: false, error: 'Credentials not found' });
    const d = snap.data();
    if (!d.api_key || !d.api_secret) return res.status(400).json({ success: false, error: 'api_key and api_secret are required' });
    const groww = require('./broker/groww');
    try { await groww.loginWithCreds({ apiKey: d.api_key, apiSecret: d.api_secret }); }
    catch (e) { return res.json({ success: false, error: e.message }); }
    await snap.ref.update({ is_connected: true, last_verified_at: admin.firestore.FieldValue.serverTimestamp() });
    console.log(`[BrokerVerify] ✅ Groww verified for ${uid}`);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/start-broker', requireAuth('admin'), async (req, res) => {
  if (angelOne.isConnected()) {
    return res.json({ success: true, message: 'Broker already connected' });
  }
  try {
    await startBroker();
    res.json({ success: true, message: 'Broker started' });
  } catch (err) {
    console.error('[Broker] Manual start failed:', err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/stop-broker', requireAuth('admin'), (req, res) => {
  if (!angelOne.isConnected()) {
    return res.json({ success: true, message: 'Broker already disconnected' });
  }
  angelOne.disconnect();
  // Keep cache intact — don't clear prices on manual stop
  io.emit('broker_status', { status: 'market_closed', ts: Date.now() });
  console.log('[Broker] Manually stopped.');
  res.json({ success: true, message: 'Broker stopped' });
});
// ── Socket.IO ─────────────────────────────────────────────────────────────────

const io = new Server(server, {
  cors: {
    origin: config.server.allowedOrigins.length > 0
      ? config.server.allowedOrigins
      : '*',
    methods: ['GET', 'POST'],
  },
  transports: ['websocket', 'polling'],
  pingTimeout:  60_000,  // 60s — Android can hold a socket "alive" for longer
  pingInterval: 25_000,  // ping every 25s to detect dead connections
});

// ── Auth middleware ───────────────────────────────────────────────────────────

io.use(async (socket, next) => {
  try {
    const token = socket.handshake.auth?.token
               || socket.handshake.headers?.authorization?.replace('Bearer ', '');

    if (!token) {
      // Allow unauthenticated — price data is not sensitive
      socket.userId = 'anonymous';
      return next();
    }

    try {
      const decoded  = await verifyToken(token);
      socket.userId  = decoded.uid;
      socket.email   = decoded.email;
      console.log(`[Auth] ✅ Authenticated: ${decoded.uid}`);
    } catch (tokenErr) {
      // Token expired or invalid — still allow connection for price feed
      // The token expiry happens after long background sessions on Android.
      // Price data is not sensitive enough to block on auth failure.
      console.warn(`[Auth] Token verify failed (${tokenErr.message}) — allowing as anonymous`);
      socket.userId = 'anonymous';
    }

    next();
  } catch (err) {
    console.error('[Auth] Middleware error:', err.message);
    // Allow through even on middleware errors — don't block price data
    socket.userId = 'anonymous';
    next();
  }
});

// ── Connection handler ────────────────────────────────────────────────────────

io.on('connection', (socket) => {
  // Send current snapshot immediately so the client isn't blank
  const snapshot = priceCache.getAll();
  if (Object.keys(snapshot).length > 0) {
    socket.emit('snapshot', snapshot);
  }

  // Immediately tell the client whether the market is currently open or closed.
  // This handles the case where the client connects after market close —
  // the broker_status event already fired at 3:30 PM and won't fire again.
  const isMarketOpen = angelOne.isConnected();
  socket.emit('broker_status', {
    status: isMarketOpen ? 'connected' : 'market_closed',
    ts: Date.now(),
  });

  // ── subscribe ──────────────────────────────────────────────────────────────
  socket.on('subscribe', (symbols) => {
    const list = Array.isArray(symbols)
      ? symbols
      : typeof symbols === 'string'
        ? [symbols]
        : [];

    if (list.length === 0) return;

    list.forEach(symbol => {
      if (typeof symbol !== 'string' || symbol.length === 0) return;
      socket.join(symbol);
      const cached = priceCache.get(symbol);
      if (cached) {
        socket.emit('price', { symbol, ...cached });
      }
    });
  });

  // ── unsubscribe ────────────────────────────────────────────────────────────
  socket.on('unsubscribe', (symbols) => {
    const list = Array.isArray(symbols)
      ? symbols
      : typeof symbols === 'string'
        ? [symbols]
        : [];
    list.forEach(symbol => socket.leave(symbol));
  });

  socket.on('error', (err) => {
    console.error(`[Socket.IO] Socket error (${socket.id}):`, err.message);
  });
});

// ── Broadcast loop ────────────────────────────────────────────────────────────
// Every BROADCAST_INTERVAL_MS, drain pending price changes.
// Sends both individual 'price' events (for room-based delivery) AND
// a single 'prices_batch' event (for 500+ symbol setups where Flutter filters).

let _tickCount = 0;

setInterval(() => {
  const changed = priceCache.drainPending();
  if (changed.size === 0) return;

  _tickCount += changed.size;

  // Build batch object for clients that support prices_batch
  const batch = {};
  for (const [symbol, data] of changed) {
    batch[symbol] = data;
    // Also emit to individual rooms for backward compatibility
    io.to(symbol).emit('price', { symbol, ...data });
  }

  // Emit batch to all clients — Flutter handles both 'price' and 'prices_batch'
  io.emit('prices_batch', batch);
}, config.broadcast.intervalMs);

// ── Stats log every 30s ───────────────────────────────────────────────────────

setInterval(() => {
  const clientCount = io.engine.clientsCount;
  const cached = priceCache.getAll();
  const symbolCount = Object.keys(cached).length;
  const samples = Object.entries(cached)
    .slice(0, 3)
    .map(([s, d]) => `${s}=₹${d.ltp}`)
    .join(', ');

  console.log(
    `[Stats] clients=${clientCount} | symbols=${symbolCount} | ticks/30s=${_tickCount}` +
    (samples ? ` | ${samples}` : '')
  );
  _tickCount = 0;
}, 30_000);

// ── Stale price detector — runs every 5 minutes during market hours ───────────
// Detects symbols that have stopped receiving ticks (possible contract roll or
// Angel One disconnection). For MCX commodities, also suggests the next contract
// from ScripMaster. Writes alerts to Firestore `price_alerts` collection.

const STALE_THRESHOLD_MS = 10 * 60 * 1000; // 10 minutes without a tick = stale
const MCX_UNDERLYINGS    = ['GOLD', 'SILVER', 'CRUDEOIL', 'NATURALGAS', 'COPPER'];

// Track last tick time per symbol (updated in broadcast loop)
const _lastTickTime = {};

// Patch the broadcast loop to update _lastTickTime
const _origInterval = setInterval; // already running — we hook into priceCache instead

// We read from priceCache.getAll() which stores the last tick timestamp
function _isMcxOpen() {
  const IST = new Date(Date.now() + 5.5 * 60 * 60 * 1000);
  const h = IST.getUTCHours(), m = IST.getUTCMinutes();
  const totalMin = h * 60 + m;
  return totalMin >= 540 && totalMin < 1410; // 9:00 AM – 11:30 PM IST
}

function _isNseOpen() {
  const IST = new Date(Date.now() + 5.5 * 60 * 60 * 1000);
  const h = IST.getUTCHours(), m = IST.getUTCMinutes();
  const totalMin = h * 60 + m;
  const day = IST.getUTCDay();
  if (day === 0 || day === 6) return false;
  return totalMin >= 555 && totalMin < 930; // 9:15 AM – 3:30 PM IST
}

setInterval(async () => {
  if (!angelOne.isConnected()) return; // only check during live feed

  const cached   = priceCache.getAll();
  const { INSTRUMENT_TOKENS } = require('./broker/instrumentTokens');
  const now = Date.now();
  const staleAlerts = [];

  for (const [symbol, data] of Object.entries(cached)) {
    const inst = INSTRUMENT_TOKENS[symbol];
    if (!inst) continue;

    const isMcx = inst.exchange === 'MCX';
    const isNse = inst.exchange === 'NSE' || inst.exchange === 'BSE';

    // Only check during that exchange's open hours
    if (isMcx  && !_isMcxOpen()) continue;
    if (isNse  && !_isNseOpen()) continue;

    const tsSec  = data.ts || 0;
    const ageMs  = now - tsSec;

    if (ageMs > STALE_THRESHOLD_MS) {
      console.warn(`[Stale] ${symbol} — last tick ${Math.round(ageMs / 60000)}m ago`);

      const alert = {
        symbol,
        exchange: inst.exchange,
        token:    inst.token,
        last_tick_ms: tsSec,
        age_minutes:  Math.round(ageMs / 60000),
        detected_at:  now,
        suggestion:   null,
      };

      // For MCX commodities, search ScripMaster for the next active contract
      if (isMcx) {
        const underlying = MCX_UNDERLYINGS.find(u => symbol.startsWith(u));
        if (underlying) {
          try {
            const results = await searchInstruments(underlying, {
              exchange: 'MCX',
              instrumentType: 'FUTCOM',
              limit: 5,
            });
            // Pick the nearest-expiry active contract that isn't the current one
            const suggestion = results.find(r =>
              r.symbol !== symbol &&
              r.token  !== inst.token
            );
            if (suggestion) {
              alert.suggestion = {
                symbol:      suggestion.symbol,
                token:       suggestion.token,
                exchange:    suggestion.exchange,
                expiry:      suggestion.expiry,
                lot_size:    suggestion.lotSize,
              };
              console.log(`[Stale] Suggested replacement for ${symbol}: ${suggestion.symbol}`);
            }
          } catch (err) {
            console.warn(`[Stale] ScripMaster lookup failed for ${underlying}:`, err.message);
          }
        }
      }

      staleAlerts.push(alert);
    }
  }

  if (staleAlerts.length === 0) return;

  // Write alerts to Firestore `price_alerts` collection
  try {
    const admin = require('firebase-admin');
    const db    = admin.firestore();
    const batch = db.batch();

    for (const alert of staleAlerts) {
      // Use symbol as doc ID so re-runs update in place (no duplicates)
      const ref = db.collection('price_alerts').doc(alert.symbol);
      batch.set(ref, {
        ...alert,
        status:     'pending',   // 'pending' | 'dismissed' | 'resolved'
        updated_at: admin.firestore.FieldValue.serverTimestamp(),
      }, { merge: true });
    }

    await batch.commit();
    console.log(`[Stale] Wrote ${staleAlerts.length} alert(s) to Firestore.`);
  } catch (err) {
    console.error('[Stale] Firestore write failed:', err.message);
  }
}, 5 * 60 * 1000); // check every 5 minutes

// ── Expired F&O token cleanup — runs daily at midnight IST ───────────────────
// Disables instrument_tokens in Firestore where expiry date has passed.
// This keeps the price feed clean without manual maintenance.

let _lastCleanupDate = '';

setInterval(async () => {
  const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
  const nowIst = new Date(Date.now() + IST_OFFSET_MS);
  const istDateStr = nowIst.toISOString().slice(0, 10);
  const h = nowIst.getUTCHours();
  const m = nowIst.getUTCMinutes();

  // Run once per day at 00:05 IST (just after midnight)
  if (istDateStr === _lastCleanupDate) return;
  if (h !== 0 || m < 5) return;

  _lastCleanupDate = istDateStr;

  try {
    const admin = require('firebase-admin');
    const db = admin.firestore();
    const snap = await db
      .collection('instrument_tokens')
      .where('enabled', '==', true)
      .get();

    let disabled = 0;
    const batch = db.batch();

    snap.docs.forEach(doc => {
      const { expiry } = doc.data();
      if (!expiry) return; // no expiry = equity/index, keep it

      // Parse expiry: "29MAY2025" or "2025-05-29"
      let expDate;
      try {
        if (expiry.includes('-')) {
          expDate = new Date(expiry);
        } else {
          const months = { JAN:0,FEB:1,MAR:2,APR:3,MAY:4,JUN:5,JUL:6,AUG:7,SEP:8,OCT:9,NOV:10,DEC:11 };
          const day  = parseInt(expiry.slice(0, 2));
          const mon  = months[expiry.slice(2, 5)];
          const year = parseInt(expiry.slice(5));
          expDate = new Date(year, mon, day);
        }
      } catch { return; }

      // Disable if expired (add 1 day grace period)
      const gracePeriodMs = 24 * 60 * 60 * 1000;
      if (expDate && expDate.getTime() + gracePeriodMs < Date.now()) {
        batch.update(doc.ref, { enabled: false, disabled_reason: 'expired' });
        disabled++;
      }
    });

    if (disabled > 0) {
      await batch.commit();
      console.log(`[Cleanup] Disabled ${disabled} expired F&O token(s).`);
      // Reload symbols so broker stops subscribing to expired contracts
      await loadFromFirestore();
    }
  } catch (err) {
    console.error('[Cleanup] F&O expiry cleanup failed:', err.message);
  }
}, 60_000); // check every minute, runs once per day at 00:05 IST

// ── Daily ScripMaster refresh ─────────────────────────────────────────────────
// AngelOne updates the ScripMaster file every day with new tokens.
// Refresh at 08:45 IST (03:15 UTC) — 30 minutes before market open — so
// tokens are always current when the first order of the day is placed.

setInterval(async () => {
  const now     = new Date();
  const utcHour = now.getUTCHours();
  const utcMin  = now.getUTCMinutes();
  if (utcHour !== 3 || utcMin > 20) return; // 03:15–03:20 UTC = 08:45–08:50 IST
  try {
    const { loadScripMaster } = require('./broker/scripMaster');
    // Force re-download by clearing the cache date
    // loadScripMaster checks today's date — calling it here forces a fresh download
    // since it sets _cacheDate to today, resetting stale yesterday's cache.
    await loadScripMaster();
    console.log('[ScripMaster] 🔄 Daily refresh completed at market pre-open.');
  } catch (err) {
    console.error('[ScripMaster] Daily refresh failed:', err.message);
  }
}, 60_000); // runs every minute, acts only in the target window

// ── _sendBrokerExpiredNotification ────────────────────────────────────────────
// Reads the user's algo_fcm_token from Firestore and sends a push notification
// telling them their broker session expired and they need to reconnect.
// The notification data payload carries type=broker_expired and brokerId so
// the Flutter app can deep-link directly to the broker setup screen for that
// specific broker.
const BROKER_DISPLAY_NAMES = {
  zerodha:   'Zerodha',
  fyers:     'Fyers',
  shoonya:   'Shoonya',
  dhan:      'Dhan',
  alice_blue:'Alice Blue',
};

async function _sendBrokerExpiredNotification(uid, brokerId) {
  const db       = admin.firestore();
  const userSnap = await db.collection('users').doc(uid).get();
  if (!userSnap.exists) return;

  const fcmToken = userSnap.data().algo_fcm_token;
  if (!fcmToken) return; // user has no registered device

  const brokerName = BROKER_DISPLAY_NAMES[brokerId] ?? brokerId;

  await admin.messaging().send({
    token: fcmToken,
    notification: {
      title: `${brokerName} session expired`,
      body:  'Reconnect your broker to keep trading. Tap to fix it now.',
    },
    data: {
      type:     'broker_expired',
      brokerId: brokerId,
    },
    android: {
      priority: 'high',
      notification: {
        channelId:  'broker_session_v1',
        color:      '#D97706',
        clickAction:'FLUTTER_NOTIFICATION_CLICK',
      },
    },
    apns: {
      payload: {
        aps: {
          sound:            'default',
          'interruption-level': 'time-sensitive',
        },
      },
    },
  });

  console.log(`[BrokerExpiry] Push sent → ${uid} (${brokerName})`);
}

// ── Broker token expiry sweep — runs at 06:15 AM IST (00:45 UTC) Mon–Fri ─────
// All OAuth/manual brokers (Zerodha, Fyers, Shoonya, Dhan, AliceBlue) have
// tokens that expire overnight.  This sweep marks them is_connected:false in
// Firestore so the Flutter app shows the reconnect banner immediately when the
// user opens the app in the morning, rather than failing silently on the first
// order of the day.
//
// TOTP brokers (AngelOne, Upstox, MStock, KotakNeo, Groww) auto-login — we
// leave their is_connected flag alone.

const EXPIRING_BROKERS = ['zerodha', 'fyers', 'shoonya', 'dhan', 'alice_blue'];
let _lastExpirySweptDate = '';

setInterval(async () => {
  const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
  const nowIst = new Date(Date.now() + IST_OFFSET_MS);

  // Run once per weekday at 06:15 AM IST (00:45 UTC)
  const istDateStr  = nowIst.toISOString().slice(0, 10);
  const utcHour     = nowIst.getUTCHours();
  const utcMin      = nowIst.getUTCMinutes();
  const istDayOfWeek = nowIst.getUTCDay();

  if (istDayOfWeek === 0 || istDayOfWeek === 6) return; // skip weekends
  if (istDateStr === _lastExpirySweptDate)       return; // already ran today
  if (utcHour !== 0 || utcMin < 45)              return; // 00:45 UTC = 06:15 IST

  _lastExpirySweptDate = istDateStr;
  console.log('[BrokerExpiry] Running broker token expiry sweep...');

  try {
    const db = admin.firestore();
    const snap = await db.collectionGroup('broker_connections').get();

    const batch = db.batch();
    // Collect { uid, brokerId } pairs that need a push notification — sent
    // after the batch commits so we don't fire for already-expired connections.
    const toNotify = [];
    let flagged = 0;

    for (const doc of snap.docs) {
      const d = doc.data();
      const brokerId = doc.id;
      if (!EXPIRING_BROKERS.includes(brokerId)) continue;
      if (!d.is_connected) continue; // already disconnected

      // For token-based brokers, check expiry timestamp
      const expiresAt = d.token_expires_at ?? 0;
      if (!expiresAt || expiresAt > Date.now()) continue; // not expired yet

      batch.update(doc.ref, {
        is_connected:        false,
        disconnected_reason: 'token_expired',
        disconnected_at:     admin.firestore.FieldValue.serverTimestamp(),
      });
      flagged++;

      // Derive the userId (path: users/{uid}/broker_connections/{brokerId})
      const pathParts = doc.ref.path.split('/');
      const uid = pathParts[1] ?? 'unknown';
      console.log(`[BrokerExpiry] Marked ${brokerId} expired for user ${uid}`);
      toNotify.push({ uid, brokerId });
    }

    if (flagged > 0) {
      await batch.commit();
      console.log(`[BrokerExpiry] Flagged ${flagged} expired broker connection(s) as disconnected.`);
      // Send a push notification to each affected user so they can reconnect
      // before they open the app and find orders blocked.
      for (const { uid, brokerId } of toNotify) {
        await _sendBrokerExpiredNotification(uid, brokerId).catch(err =>
          console.error(`[BrokerExpiry] Push failed for ${uid}/${brokerId}:`, err.message)
        );
      }
    } else {
      console.log('[BrokerExpiry] No expired broker connections found.');
    }
  } catch (err) {
    console.error('[BrokerExpiry] Sweep failed:', err.message);
  }
}, 60_000); // check every minute, acts only in the target window

// ── Active-broker health ping — runs at 9:15 AM and 12:00 PM IST on weekdays ─
// Checks every active (selected) broker's token expiry during trading hours.
// Complements the 06:15 AM sweep by catching tokens that expire mid-session
// (e.g. Dhan / AliceBlue tokens that last only until noon).
// TOTP brokers (angel_one, upstox, mstock, kotak_neo, groww) auto-refresh —
// they are skipped entirely.

const OAUTH_BROKERS = new Set(['zerodha', 'fyers', 'shoonya', 'dhan', 'alice_blue']);
let _lastHealthPingMinutes = -1;

setInterval(async () => {
  const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
  const nowIst = new Date(Date.now() + IST_OFFSET_MS);
  const istDay = nowIst.getUTCDay();
  if (istDay === 0 || istDay === 6) return;
  const totalMin = nowIst.getUTCHours() * 60 + nowIst.getUTCMinutes();
  // Ping at 9:15 AM IST (555 min) and 12:00 PM IST (720 min)
  const isPingWindow = (totalMin === 555 || totalMin === 720);
  if (!isPingWindow || totalMin === _lastHealthPingMinutes) return;
  _lastHealthPingMinutes = totalMin;

  console.log(`[HealthPing] Running active broker health check at ${totalMin === 555 ? '9:15 AM' : '12:00 PM'} IST...`);
  try {
    const db = admin.firestore();
    const usersSnap = await db.collection('users')
      .where('active_broker_id', '!=', null)
      .select('active_broker_id')
      .get();

    let flagged = 0;
    for (const userDoc of usersSnap.docs) {
      const uid = userDoc.id;
      const activeBrokerId = userDoc.data().active_broker_id;
      if (!activeBrokerId || !OAUTH_BROKERS.has(activeBrokerId)) continue;

      const brokerSnap = await db.collection('users').doc(uid)
        .collection('broker_connections').doc(activeBrokerId).get();
      if (!brokerSnap.exists) continue;
      const b = brokerSnap.data();
      if (!b.is_connected) continue; // already marked disconnected
      const expiresAt = b.token_expires_at ?? 0;
      if (expiresAt > Date.now()) continue; // still valid

      await brokerSnap.ref.update({
        is_connected:        false,
        disconnected_reason: 'token_expired',
        disconnected_at:     admin.firestore.FieldValue.serverTimestamp(),
      });
      flagged++;
      console.log(`[HealthPing] Flagged ${activeBrokerId} expired for user ${uid}`);
      await _sendBrokerExpiredNotification(uid, activeBrokerId).catch(err =>
        console.error(`[HealthPing] Push failed for ${uid}/${activeBrokerId}:`, err.message)
      );
    }
    console.log(`[HealthPing] Done — ${flagged} active broker(s) flagged as expired.`);
  } catch (err) {
    console.error('[HealthPing] Failed:', err.message);
  }
}, 60_000);

// ── Broker connection ─────────────────────────────────────────────────────────

async function startBroker() {
  const symbols = getAllSymbols();
  console.log(`[Broker] Starting feed for ${symbols.length} symbols...`);

  await angelOne.connect(
    symbols,
    // onTick — called for every incoming price tick
    (symbol, data) => {
      priceCache.update(symbol, data);
    },
    // onStatus
    (status, msg) => {
      console.log(`[Broker] Status: ${status}${msg ? ` — ${msg}` : ''}`);
      // Broadcast broker status to all connected admin clients
      io.emit('broker_status', { status, ts: Date.now() });
    }
  );
}

// ── Market hours scheduler ────────────────────────────────────────────────────
// Checks every minute if it's time to open or close the broker.
// This repeats daily automatically — no one-shot setTimeout issues.

let _brokerStartedToday = false;
let _brokerStoppedToday = false;
let _lastSchedulerDate  = '';

setInterval(() => {
  const nowUtc = Date.now();
  const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
  const nowIst = new Date(nowUtc + IST_OFFSET_MS);

  const istDateStr = nowIst.toISOString().slice(0, 10); // YYYY-MM-DD

  // Reset daily flags at midnight IST
  if (istDateStr !== _lastSchedulerDate) {
    _lastSchedulerDate  = istDateStr;
    _brokerStartedToday = false;
    _brokerStoppedToday = false;
  }

  const h = nowIst.getUTCHours();
  const m = nowIst.getUTCMinutes();
  const totalMin = h * 60 + m;

  const openMin  = config.market.openHour  * 60 + config.market.openMinute;
  const closeMin = config.market.closeHour * 60 + config.market.closeMinute;

  // Skip weekends — NSE is closed Saturday (6) and Sunday (0)
  const istDayOfWeek = nowIst.getUTCDay(); // 0=Sun, 1=Mon, ..., 6=Sat
  const isWeekend = istDayOfWeek === 0 || istDayOfWeek === 6;

  // Market open window: start broker once per day (weekdays only)
  if (!isWeekend && totalMin >= openMin && totalMin < closeMin && !_brokerStartedToday) {
    _brokerStartedToday = true;
    console.log('[Scheduler] Market open — starting broker...');
    startBroker().catch(err => console.error('[Broker] Start failed:', err.message));
  }

  // Market close: stop broker once per day (weekdays only)
  if (!isWeekend && totalMin >= closeMin && !_brokerStoppedToday && angelOne.isConnected()) {
    _brokerStoppedToday = true;
    console.log('[Scheduler] Market closed — disconnecting broker.');
    angelOne.disconnect();
    // Do NOT clear the cache — keep last known prices in memory and on disk
    // so Flutter clients see closing prices after market hours.
    io.emit('broker_status', { status: 'market_closed', ts: Date.now() });
  }
}, 60_000); // check every minute

// ── Start ─────────────────────────────────────────────────────────────────────

async function main() {
  initFirebase();

  // Load instrument tokens from Firestore (falls back to hardcoded if unavailable)
  await loadFromFirestore();

  // Pre-warm ScripMaster so the first order doesn't wait for a 30s download
  // and tokens are always from today's file (they change daily).
  try {
    const { loadScripMaster } = require('./broker/scripMaster');
    await loadScripMaster();
    console.log('[Server] ScripMaster pre-warmed successfully.');
  } catch (err) {
    console.warn('[Server] ScripMaster pre-warm failed (non-fatal):', err.message);
  }

  server.listen(config.server.port, () => {
    console.log(`[Server] Algo Trading Price Server running on port ${config.server.port}`);
    console.log(`[Server] Health: http://localhost:${config.server.port}/health`);
  });

  // In development, connect immediately without waiting for market hours
  if (process.env.NODE_ENV === 'development') {
    startBroker().catch(err => {
      console.error('[Broker] Dev start failed (check credentials):', err.message);
    });
  }
  // Production: interval-based scheduler handles market hours automatically
}

main().catch(err => {
  console.error('[Fatal]', err);
  process.exit(1);
});
