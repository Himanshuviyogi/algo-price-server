/**
 * dhan.js — Dhan broker adapter
 * ──────────────────────────────
 * Auth: Access token (no TOTP). User pastes their daily access token.
 * Firestore fields: client_id, access_token
 *
 * Dhan API v2: https://api.dhan.co/v2
 *
 * IMPORTANT: Dhan requires a numeric securityId (instrument ID), not the
 * trading symbol string. We download Dhan's instrument master CSV daily
 * and build a symbol → securityId lookup.
 */

const axios  = require('axios');
const crypto = require('crypto');
const { getOutboundIp, withIpFallback } = require('./ipRouter');

const DHAN_BASE   = 'https://api.dhan.co/v2';
const MASTER_URL  = 'https://images.dhan.co/api-data/api-scrip-master.csv';

// ── Instrument master ─────────────────────────────────────────────────────────
// Downloads Dhan's CSV master and builds symbol → securityId map.
// Cached 12 hours (refreshed once per trading session).

let _master = { expiresAt: 0, bySymbol: new Map() };

async function _loadMaster(force = false) {
  if (!force && Date.now() < _master.expiresAt) return _master.bySymbol;

  const res = await axios.get(MASTER_URL, { responseType: 'text', timeout: 30_000 });
  const lines = res.data.split('\n');

  // Dhan CSV columns (0-indexed):
  //  0: SEM_EXM_EXCH_ID   — exchange  (NSE / BSE / MCX)
  //  1: SEM_SEGMENT        — segment   (E=NSE equity, D=derivatives, C=currency)
  //  2: SEM_SMST_SECURITY_ID — Dhan numeric security ID  ← what we need
  //  3: SEM_INSTRUMENT_NAME  — EQUITY / FUTSTK / OPTSTK / …
  //  5: SEM_TRADING_SYMBOL   — trading symbol (e.g. SBIN, RELIANCE, NIFTY-Dec2026-FUT)
  // 14: SEM_SERIES           — EQ for equity cash segment

  const bySymbol = new Map();

  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    const cols = line.split(',');

    const exch   = cols[0] ?? '';
    const seg    = cols[1] ?? '';
    const secId  = cols[2] ?? '';
    const instr  = (cols[3] ?? '').toUpperCase();
    const symbol = (cols[5] ?? '').toUpperCase();
    const series = (cols[14] ?? '').toUpperCase();

    if (!symbol || !secId) continue;

    // Only index NSE equity cash segment instruments
    // NSE equity: exchange=NSE, segment=E, instrumentName=EQUITY, series=EQ
    if (exch === 'NSE' && seg === 'E' && instr === 'EQUITY' && series === 'EQ') {
      bySymbol.set(symbol, secId);
      // Also index without exchange suffix (e.g. "SBIN-EQ" → "SBIN")
      const bare = symbol.replace(/-EQ$/, '');
      if (bare !== symbol) bySymbol.set(bare, secId);
    }
  }

  _master = { expiresAt: Date.now() + 12 * 60 * 60 * 1000, bySymbol };
  console.log(`[Dhan] 📦 Loaded instrument master (${bySymbol.size} NSE equity symbols)`);
  return bySymbol;
}

async function _getSecurityId(symbol) {
  try {
    const map = await _loadMaster();
    const raw = symbol.toUpperCase();
    return map.get(raw) ?? map.get(raw.replace(/-EQ$/, '')) ?? null;
  } catch (err) {
    console.error(`[Dhan] Instrument master load failed: ${err.message}`);
    return null;
  }
}

// ── Session cache ─────────────────────────────────────────────────────────────
const _sessionCache = new Map();
const SESSION_TTL_MS = 8 * 60 * 60 * 1000; // 8 hours (tokens are daily)

const _credsFingerprint = (c) =>
  crypto.createHash('sha256')
    .update(`${c.clientId}|${c.accessToken}`)
    .digest('hex').slice(0, 16);

function invalidateSession(userId) {
  _sessionCache.delete(userId);
}

// ── loginWithCreds ────────────────────────────────────────────────────────────
// Dhan has no login endpoint — the access token IS the bearer token.
// We validate it exists and return it directly.
async function loginWithCreds({ clientId, accessToken }, localAddress = null) {
  if (!clientId || !accessToken) {
    throw new Error('Dhan credentials incomplete — client_id and access_token are required');
  }
  // Validate by calling the user profile endpoint
  const res = await withIpFallback(null, localAddress, (addr) =>
    axios.get(`${DHAN_BASE}/fundlimit`, {
      headers: {
        'access-token':   accessToken,
        'Content-Type':   'application/json',
        'Accept':         'application/json',
      },
      timeout: 15_000,
      validateStatus: () => true,
      ...(addr && { localAddress: addr }),
    })
  );
  if (res.status === 401 || res.status === 403) {
    throw new Error('Dhan access token is invalid or expired — please regenerate it from the Dhan app');
  }
  return { accessToken, clientId };
}

// ── getSessionForUser ─────────────────────────────────────────────────────────
async function getSessionForUser(userId, creds) {
  const fp = _credsFingerprint(creds);
  const cached = _sessionCache.get(userId);
  if (cached && Date.now() < cached.expiresAt && cached.credsHash === fp) {
    return { accessToken: cached.accessToken, clientId: cached.clientId, localAddress: cached.localAddress };
  }

  const localAddress = await getOutboundIp(userId);
  const session = await withIpFallback(userId, localAddress, (addr) =>
    loginWithCreds(creds, addr)
  );
  const effectiveAddr = await getOutboundIp(userId);

  _sessionCache.set(userId, {
    accessToken:  session.accessToken,
    clientId:     session.clientId,
    credsHash:    fp,
    localAddress: effectiveAddr,
    expiresAt:    Date.now() + SESSION_TTL_MS,
  });

  console.log(`[Dhan] ✅ Session created for user ${userId} — client ${creds.clientId}` +
    (effectiveAddr ? ` outboundIp=${effectiveAddr}` : ''));
  return { accessToken: session.accessToken, clientId: session.clientId, localAddress: effectiveAddr };
}

// ── _mapProduct ───────────────────────────────────────────────────────────────
function _mapProduct(p) {
  const m = { MIS: 'INTRADAY', INTRADAY: 'INTRADAY', CNC: 'CNC', NRML: 'MARGIN', MARGIN: 'MARGIN' };
  return m[(p ?? 'MIS').toUpperCase()] ?? 'INTRADAY';
}

function _mapOrderType(t) {
  const m = { LIMIT: 'LIMIT', MARKET: 'MARKET', SL: 'STOP_LOSS', 'SL-M': 'STOP_LOSS_MARKET' };
  return m[(t ?? 'LIMIT').toUpperCase()] ?? 'LIMIT';
}

// ── placeOrderForUser ─────────────────────────────────────────────────────────
async function placeOrderForUser({
  userId, creds, symbol, action, orderType, quantity,
  price = 0, triggerPrice = 0, productType = 'MIS', validity = 'DAY',
}) {
  const sess = await getSessionForUser(userId, creds);

  // Dhan requires numeric securityId — resolve from instrument master
  const securityId = await _getSecurityId(symbol);
  if (!securityId) {
    throw new Error(
      `Dhan: no securityId found for symbol "${symbol}". ` +
      `Check that the symbol exists on Dhan's instrument master.`
    );
  }

  const body = {
    dhanClientId:      sess.clientId,
    transactionType:   action.toUpperCase(),
    exchangeSegment:   'NSE_EQ',
    productType:       _mapProduct(productType),
    orderType:         _mapOrderType(orderType),
    validity:          validity.toUpperCase(),
    tradingSymbol:     symbol.toUpperCase(),
    securityId:        String(securityId),   // ← numeric ID required by Dhan
    quantity:          Number(quantity),
    price:             Number(price ?? 0),
    triggerPrice:      Number(triggerPrice ?? 0),
    disclosedQuantity: 0,
    afterMarketOrder:  false,
  };

  console.log(`[Dhan] Placing order for user ${userId}: ${action} ${quantity}x${symbol} securityId=${securityId} outboundIp=${sess.localAddress || 'server-default'}`);
  const res = await withIpFallback(userId, sess.localAddress, (addr) =>
    axios.post(`${DHAN_BASE}/orders`, body, {
      headers: {
        'access-token': sess.accessToken,
        'Content-Type': 'application/json',
        'Accept':       'application/json',
      },
      timeout: 15_000,
      validateStatus: () => true,
      ...(addr && { localAddress: addr }),
    })
  );

  const d = res.data;
  if (res.status >= 400 || !d?.orderId) {
    const code = d?.errorCode ?? d?.errorcode ?? '';
    const msg  = d?.errorMessage ?? d?.message ?? JSON.stringify(d).slice(0, 300);
    console.error(
      `[Dhan] ❌ Order failed for user ${userId}: ` +
      `HTTP ${res.status} errorCode=${code} message=${msg}`
    );
    // DH-911 = static IP not whitelisted — give a clear actionable message
    if (code === 'DH-911') {
      throw new Error(
        `Dhan rejected the order: IP ${sess.localAddress || '(server default)'} is not whitelisted. ` +
        `Please whitelist your server IP (103.147.160.74) in Dhan → Profile → DhanHQ APIs → Static IP Setting.`
      );
    }
    throw new Error(`Dhan order rejected [${code}]: ${msg}`);
  }

  console.log(`[Dhan] ✅ Order placed for user ${userId}: ${action} ${quantity}×${symbol} → orderId=${d.orderId}`);
  return { orderId: String(d.orderId) };
}

// ── getOrderStatus ────────────────────────────────────────────────────────────
async function getOrderStatus(orderId, userId, creds) {
  const sess = await getSessionForUser(userId, creds);
  const res = await withIpFallback(userId, sess.localAddress, (addr) =>
    axios.get(`${DHAN_BASE}/orders/${orderId}`, {
      headers: { 'access-token': sess.accessToken, 'Accept': 'application/json' },
      timeout: 10_000,
      validateStatus: () => true,
      ...(addr && { localAddress: addr }),
    })
  );
  const o = res.data;
  if (!o) return null;
  const raw = (o.orderStatus ?? '').toLowerCase();
  const status = raw.includes('reject') ? 'rejected'
    : raw.includes('traded') || raw.includes('complete') ? 'complete'
    : raw.includes('cancel') ? 'cancelled'
    : raw.includes('transit') || raw.includes('pending') ? 'pending'
    : 'open';
  return {
    status,
    filledQty:        o.filledQty     ?? 0,
    avgPrice:         o.price         ?? 0,
    rejectionReason:  o.omsErrorDescription ?? null,
  };
}

module.exports = { loginWithCreds, getSessionForUser, invalidateSession, placeOrderForUser, getOrderStatus };
