/**
 * dhan.js — Dhan broker adapter
 * ──────────────────────────────
 * Auth: Access token (no TOTP). User pastes their daily access token.
 * Firestore fields: client_id, access_token, token_expires_at
 *
 * Token lifetime: Dhan tokens expire at midnight IST of the day they are
 * generated. There is no login API — the token is a static value the user
 * copies from the Dhan app. We therefore:
 *   1. Store token_expires_at = midnight IST at verify time (server.js).
 *   2. Validate the token on every session resolution (short 30-min cache).
 *   3. On any 401/403 — during validation OR during order placement — write
 *      is_connected:false + disconnected_reason:'token_expired' directly to
 *      Firestore so the Flutter app shows the reconnect card immediately.
 *
 * Dhan API v2: https://api.dhan.co/v2
 *
 * IMPORTANT: Dhan requires a numeric securityId (instrument ID), not the
 * trading symbol string. We download Dhan's instrument master CSV daily
 * and build a symbol → securityId lookup.
 */

const axios  = require('axios');
const crypto = require('crypto');
const admin  = require('firebase-admin');
const { getProxyAgent, getProxyAgentWithSni, getEgressIp, withProxyFallback, resolveHostForProxy } = require('./ipRouter');

const DHAN_BASE      = 'https://api.dhan.co/v2';
const DHAN_HOSTNAME  = 'api.dhan.co';
const MASTER_URL     = 'https://images.dhan.co/api-data/api-scrip-master.csv';

// ── Midnight IST helper ───────────────────────────────────────────────────────
// Returns ms epoch of midnight IST (00:00 IST = 18:30 UTC previous day).
// Dhan tokens expire at the end of the trading day — midnight IST is the safe
// ceiling. If called after 18:30 UTC (i.e. past midnight IST), returns the
// NEXT midnight IST so a token generated late at night gets a full day.
function _midnightIst() {
  const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
  const istNow = new Date(Date.now() + IST_OFFSET_MS);
  // Next midnight IST = today's date at 00:00 IST + 1 day
  const target = new Date(istNow);
  target.setUTCHours(18, 30, 0, 0); // 18:30 UTC = 00:00 IST next day
  if (Date.now() >= target.getTime()) {
    target.setUTCDate(target.getUTCDate() + 1);
  }
  return target.getTime();
}

// ── _markExpiredInFirestore ───────────────────────────────────────────────────
// Called whenever Dhan returns 401/403. Writes is_connected:false +
// disconnected_reason:'token_expired' so the Flutter expiry tier shows
// immediately without waiting for the 7 AM Cloud Function sweep.
async function _markExpiredInFirestore(userId) {
  try {
    const db = admin.firestore();
    // Resolve uid → Firestore path. userId here is the Firebase UID.
    await db
      .collection('users').doc(userId)
      .collection('broker_connections').doc('dhan')
      .update({
        is_connected:        false,
        disconnected_reason: 'token_expired',
        disconnected_at:     admin.firestore.FieldValue.serverTimestamp(),
      });
    console.log(`[Dhan] ⚠️  Marked dhan expired in Firestore for user ${userId}`);
  } catch (e) {
    // Non-fatal — the order error is still thrown to the caller
    console.warn(`[Dhan] Could not write expiry to Firestore for ${userId}: ${e.message}`);
  }
}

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
// 30 minutes — short enough to catch a revoked/expired token within the same
// session, without hammering /fundlimit on every order.
const SESSION_TTL_MS = 30 * 60 * 1000;

const _credsFingerprint = (c) =>
  crypto.createHash('sha256')
    .update(`${c.clientId}|${c.accessToken}`)
    .digest('hex').slice(0, 16);

function invalidateSession(userId) {
  _sessionCache.delete(userId);
}

// ── loginWithCreds ────────────────────────────────────────────────────────────
// Dhan has no login endpoint — the access token IS the bearer token.
// We validate it by calling /fundlimit. A 401/403 means the token is expired
// or invalid — caller must prompt the user to regenerate it from the Dhan app.
// Build Dhan request headers. When dhanBase contains a literal IPv6 address
// (resolved AAAA), CloudFront needs an explicit Host header to route to the
// correct origin — without it the request is rejected with HTTP 403.
function _dhanHeaders(accessToken, dhanBase) {
  const h = {
    'access-token': accessToken,
    'Content-Type': 'application/json',
    'Accept':       'application/json',
  };
  if (dhanBase !== DHAN_BASE) h['Host'] = DHAN_HOSTNAME;
  return h;
}

async function loginWithCreds({ clientId, accessToken }, agent = null, dhanBase = DHAN_BASE) {
  if (!clientId || !accessToken) {
    throw new Error('Dhan credentials incomplete — client_id and access_token are required');
  }
  const res = await withProxyFallback(null, agent, (ag) =>
    axios.get(`${dhanBase}/fundlimit`, {
      headers: _dhanHeaders(accessToken, dhanBase),
      timeout: 15_000,
      validateStatus: () => true,
      ...(ag && { httpsAgent: ag }),
    })
  );
  if (res.status === 401 || res.status === 403) {
    const code = res.data?.errorCode ?? res.data?.errorcode ?? '';
    if (code === 'DH-911' || /invalid\s*ip|not\s*whitelisted/i.test(String(res.data?.errorMessage ?? ''))) {
      throw new Error(
        'Dhan says the calling IP is not whitelisted (DH-911) even for this validation call. ' +
        'The whitelist entry does not match the address Dhan sees for requests through the assigned proxy.'
      );
    }
    throw new Error(
      'Dhan access token is invalid or expired — please open the Dhan app, ' +
      'generate a new access token, and paste it in the broker setup screen'
    );
  }
  return { accessToken, clientId };
}

// ── getSessionForUser ─────────────────────────────────────────────────────────
async function getSessionForUser(userId, creds) {
  const fp = _credsFingerprint(creds);
  const cached = _sessionCache.get(userId);
  if (cached && Date.now() < cached.expiresAt && cached.credsHash === fp) {
    return { accessToken: cached.accessToken, clientId: cached.clientId, agent: cached.agent, egressIp: cached.egressIp, dhanBase: cached.dhanBase };
  }

  // Resolve egress IP first — needed to pick the right DNS record type
  const egressIp = await getEgressIp(userId, null);

  const resolvedBase = await resolveHostForProxy(DHAN_HOSTNAME, egressIp);
  const dhanBase = resolvedBase ? `${resolvedBase}/v2` : DHAN_BASE;
  // When using a literal IPv6 URL, TLS SNI must still carry the real hostname —
  // without it Dhan's server returns SSL alert 40 (handshake failure).
  const agent = resolvedBase
    ? await getProxyAgentWithSni(userId, null, DHAN_HOSTNAME)
    : await getProxyAgent(userId, null);

  let session;
  try {
    session = await withProxyFallback(userId, agent, (ag) =>
      loginWithCreds(creds, ag, dhanBase)
    );
  } catch (err) {
    if (/invalid or expired/i.test(err.message)) {
      await _markExpiredInFirestore(userId);
    }
    throw err;
  }

  _sessionCache.set(userId, {
    accessToken: session.accessToken,
    clientId:    session.clientId,
    credsHash:   fp,
    agent,
    egressIp,
    dhanBase,
    expiresAt:   Date.now() + SESSION_TTL_MS,
  });

  console.log(`[Dhan] ✅ Session validated for user ${userId} — client ${creds.clientId}` +
    (egressIp ? ` egressIp=${egressIp}` : '') +
    (resolvedBase ? ` dhanBase=${dhanBase}` : ''));
  return { accessToken: session.accessToken, clientId: session.clientId, agent, egressIp, dhanBase };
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

  console.log(`[Dhan] Placing order for user ${userId}: ${action} ${quantity}x${symbol} securityId=${securityId} egressIp=${sess.egressIp || 'server-default'} base=${sess.dhanBase}`);
  const res = await withProxyFallback(userId, sess.agent, (ag) =>
    axios.post(`${sess.dhanBase}/orders`, body, {
      headers: _dhanHeaders(sess.accessToken, sess.dhanBase),
      timeout: 15_000,
      validateStatus: () => true,
      ...(ag && { httpsAgent: ag }),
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
    // DH-911 = static IP not whitelisted. Must be checked BEFORE the
    // 401/403 branch: Dhan returns DH-911 with an HTTP 4xx status, so the
    // token-expiry branch would otherwise mislabel it as an expired token.
    if (code === 'DH-911' || /invalid\s*ip|not\s*whitelisted/i.test(String(msg))) {
      throw new Error(
        `Dhan rejected the order: the calling IP is not whitelisted. ` +
        `Dhan sees the IP your server's request actually leaves from — if only IPv6 ` +
        `is whitelisted but the server calls over IPv4 (the default), it will never match. ` +
        `Open http://<server>:3002/egress-check and whitelist BOTH the v4_egress and ` +
        `v6_egress IPs shown there under Dhan → Profile → DhanHQ APIs → Static IP Setting. ` +
        `(session thought egressIp=${sess.egressIp || 'server-default'})`
      );
    }
    // Token expired mid-session — invalidate cache and mark Firestore immediately
    if (res.status === 401 || res.status === 403) {
      invalidateSession(userId);
      await _markExpiredInFirestore(userId);
      throw new Error(
        'Dhan access token expired — please open the Dhan app, ' +
        'generate a new access token, and paste it in the broker setup screen'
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
  const res = await withProxyFallback(userId, sess.agent, (ag) =>
    axios.get(`${sess.dhanBase}/orders/${orderId}`, {
      headers: _dhanHeaders(sess.accessToken, sess.dhanBase),
      timeout: 10_000,
      validateStatus: () => true,
      ...(ag && { httpsAgent: ag }),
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

module.exports = { loginWithCreds, getSessionForUser, invalidateSession, placeOrderForUser, getOrderStatus, midnightIst: _midnightIst };
