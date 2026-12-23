/**
 * mstock.js — MStock (Mirae Asset MAPS) broker adapter
 * ──────────────────────────────────────────────────────
 * Base URL : https://api.miraeassetmaps.in
 *
 * Auth flow (Type B — two step):
 *   Step 1  POST /openapi/typeb/connect/login
 *           JSON: { clientcode, password, totp, state }
 *           headers: X-Mirae-Version:1, X-PrivateKey:<apiKey>
 *           → data.refreshToken  (short-lived, use for step 2 only)
 *
 *   Step 2  POST /openapi/typeb/session/verifytotp
 *           JSON: { refreshToken, totp }   ← fresh TOTP, not reused from step 1
 *           headers: X-Mirae-Version:1, X-PrivateKey:<apiKey>
 *           → data.jwtToken  (long-lived ~8h, use for all subsequent requests)
 *
 * All subsequent requests need BOTH:
 *   Authorization: Bearer <jwtToken>
 *   X-PrivateKey:  <apiKey>
 *   X-Mirae-Version: 1
 *
 * Firestore fields: client_id, api_key, password, totp_secret
 */

const axios     = require('axios');
const crypto    = require('crypto');
const speakeasy = require('speakeasy');
const { getOutboundIp, withIpFallback } = require('./ipRouter');

const MS_BASE = 'https://api.miraeassetmaps.in';

// ── Session cache ─────────────────────────────────────────────────────────────
const _sessionCache  = new Map();
const SESSION_TTL_MS = 8 * 60 * 60 * 1000;

const _fp = (c) =>
  crypto.createHash('sha256')
    .update(`${c.clientId}|${c.apiKey}|${c.password}`)
    .digest('hex').slice(0, 16);

function invalidateSession(userId) { _sessionCache.delete(userId); }

// ── headers ───────────────────────────────────────────────────────────────────
const _baseHdrs = (apiKey) => ({
  'X-Mirae-Version': '1',
  'Content-Type':    'application/json',
  'Accept':          'application/json',
  'X-PrivateKey':    apiKey,
});

const _authHdrs = (jwtToken, apiKey) => ({
  'X-Mirae-Version': '1',
  'Authorization':   `Bearer ${jwtToken}`,
  'X-PrivateKey':    apiKey,
  'Accept':          'application/json',
});

// ── loginWithCreds ────────────────────────────────────────────────────────────
async function loginWithCreds({ clientId, apiKey, password, totpSecret }, localAddress = null) {
  if (!clientId || !apiKey || !password || !totpSecret) {
    throw new Error('MStock credentials incomplete — client_id, api_key, password and totp_secret are required');
  }

  const opts = localAddress ? { localAddress } : {};

  // Step 1 — login → refreshToken ───────────────────────────────────────────
  const totp1 = speakeasy.totp({ secret: totpSecret, encoding: 'base32' });
  const r1 = await axios.post(
    `${MS_BASE}/openapi/typeb/connect/login`,
    { clientcode: clientId, password, totp: totp1, state: '' },
    { headers: _baseHdrs(apiKey), timeout: 15_000, validateStatus: () => true, ...opts }
  );

  const b1 = r1.data ?? {};
  console.log(`[MStock] Step1 login → HTTP ${r1.status} status=${b1.status} msg=${b1.message}`);
  if (b1.status !== true && b1.status !== 'true') {
    throw new Error(`MStock login failed: ${b1.message ?? `HTTP ${r1.status}`}`);
  }

  const refreshToken = b1.data?.refreshToken;
  if (!refreshToken) {
    throw new Error(`MStock login: no refreshToken in response — ${JSON.stringify(b1).slice(0, 200)}`);
  }

  // Step 2 — verifytotp → long-lived jwtToken ───────────────────────────────
  // Generate a FRESH TOTP — do NOT reuse totp1
  const totp2 = speakeasy.totp({ secret: totpSecret, encoding: 'base32' });
  const r2 = await axios.post(
    `${MS_BASE}/openapi/typeb/session/verifytotp`,
    { refreshToken, totp: totp2 },
    { headers: _baseHdrs(apiKey), timeout: 15_000, validateStatus: () => true, ...opts }
  );

  const b2 = r2.data ?? {};
  console.log(`[MStock] Step2 verifytotp → HTTP ${r2.status} status=${b2.status} msg=${b2.message}`);
  if (b2.status !== true && b2.status !== 'true') {
    throw new Error(`MStock TOTP verification failed: ${b2.message ?? `HTTP ${r2.status}`}`);
  }

  const jwtToken = b2.data?.jwtToken;
  if (!jwtToken) {
    throw new Error(`MStock: no jwtToken in verifytotp response — ${JSON.stringify(b2).slice(0, 200)}`);
  }

  console.log(`[MStock] ✅ Auth OK — client ${clientId}`);
  return { jwtToken, clientId, apiKey };
}

// ── getSessionForUser ─────────────────────────────────────────────────────────
async function getSessionForUser(userId, creds) {
  const fp     = _fp(creds);
  const cached = _sessionCache.get(userId);
  if (cached && Date.now() < cached.expiresAt && cached.fp === fp) {
    return { jwtToken: cached.jwtToken, clientId: cached.clientId, apiKey: cached.apiKey, localAddress: cached.localAddress };
  }

  const localAddress = await getOutboundIp(userId);
  const sess = await withIpFallback(userId, localAddress, (addr) => loginWithCreds(creds, addr));
  const effectiveAddr = await getOutboundIp(userId);

  _sessionCache.set(userId, {
    jwtToken:     sess.jwtToken,
    clientId:     sess.clientId,
    apiKey:       sess.apiKey,
    fp,
    localAddress: effectiveAddr,
    expiresAt:    Date.now() + SESSION_TTL_MS,
  });

  console.log(`[MStock] ✅ Session cached for user ${userId} — client ${creds.clientId}`);
  return { jwtToken: sess.jwtToken, clientId: sess.clientId, apiKey: sess.apiKey, localAddress: effectiveAddr };
}

// ── _mapProduct ───────────────────────────────────────────────────────────────
function _mapProduct(p) {
  const m = {
    MIS:          'INTRADAY',
    INTRADAY:     'INTRADAY',
    CNC:          'DELIVERY',
    DELIVERY:     'DELIVERY',
    NRML:         'CARRYFORWARD',
    CARRYFORWARD: 'CARRYFORWARD',
  };
  return m[(p ?? 'MIS').toUpperCase()] ?? 'INTRADAY';
}

// ── placeOrderForUser ─────────────────────────────────────────────────────────
async function placeOrderForUser({
  userId, creds, symbol, action, orderType, quantity,
  price = 0, triggerPrice = 0, productType = 'MIS', validity = 'DAY',
}) {
  const sess = await getSessionForUser(userId, creds);

  // MStock NSE equity symbols require '-EQ' suffix (e.g. SBIN → SBIN-EQ)
  // BSE symbols use '-A' suffix. For now default to NSE equity format.
  const sym = symbol.toUpperCase();
  const tradingsymbol = sym.includes('-') ? sym : `${sym}-EQ`;

  const body = {
    variety:         'NORMAL',
    tradingsymbol:   tradingsymbol,
    symboltoken:     '3045',   // placeholder — MStock ignores this when tradingsymbol is valid
    exchange:        'NSE',
    transactiontype: action.toUpperCase(),
    ordertype:       orderType.toUpperCase(),
    producttype:     _mapProduct(productType),
    duration:        validity.toUpperCase(),
    price:           String(price ?? 0),
    triggerprice:    String(triggerPrice ?? 0),
    quantity:        String(quantity),
    squareoff:       '0',
    stoploss:        '0',
  };

  const doPlace = (addr) => axios.post(
    `${MS_BASE}/openapi/typeb/orders/regular`,
    body,
    { headers: _authHdrs(sess.jwtToken, sess.apiKey), timeout: 15_000, validateStatus: () => true, ...(addr && { localAddress: addr }) }
  );

  let res = await withIpFallback(userId, sess.localAddress, doPlace);

  if (res.status === 401 || res.status === 403) {
    invalidateSession(userId);
    const sess2 = await getSessionForUser(userId, creds);
    res = await axios.post(
      `${MS_BASE}/openapi/typeb/orders/regular`, body,
      { headers: _authHdrs(sess2.jwtToken, sess2.apiKey), timeout: 15_000, validateStatus: () => true, ...(sess2.localAddress && { localAddress: sess2.localAddress }) }
    );
  }

  return _extractOrderId(res, userId, action, quantity, symbol);
}

function _extractOrderId(res, userId, action, quantity, symbol) {
  // Response can be array [{...}] or object {data:{...}}
  const raw = Array.isArray(res.data) ? res.data[0] : res.data;
  const d = raw?.data ?? raw;
  const orderId = d?.orderid ?? d?.order_id ?? d?.orderId ?? null;
  if (res.status >= 400 || !orderId) {
    const msg = raw?.message ?? JSON.stringify(res.data).slice(0, 200);
    throw new Error(`MStock order rejected: ${msg}`);
  }
  console.log(`[MStock] ✅ Order placed for user ${userId}: ${action} ${quantity}×${symbol} → orderId=${orderId}`);
  return { orderId: String(orderId) };
}

// ── getOrderStatus ────────────────────────────────────────────────────────────
async function getOrderStatus(orderId, userId, creds) {
  const sess = await getSessionForUser(userId, creds);

  const res = await withIpFallback(userId, sess.localAddress, (addr) =>
    axios.get(`${MS_BASE}/openapi/typeb/orders`, {
      headers: _authHdrs(sess.jwtToken, sess.apiKey),
      timeout: 10_000,
      validateStatus: () => true,
      ...(addr && { localAddress: addr }),
    })
  );

  const raw = Array.isArray(res.data) ? res.data[0] : res.data;
  const orders = raw?.data ?? [];
  const o = Array.isArray(orders)
    ? orders.find(x => String(x.orderid ?? x.order_id ?? x.orderId) === String(orderId))
    : null;
  if (!o) return null;

  const statusRaw = (o.status ?? '').toLowerCase();
  const status = statusRaw.includes('reject') ? 'rejected'
    : statusRaw.includes('complete') ? 'complete'
    : statusRaw.includes('cancel')   ? 'cancelled'
    : 'open';

  return {
    status,
    filledQty:       Number(o.filledshares ?? o.filled_quantity ?? 0),
    avgPrice:        Number(o.averageprice ?? o.average_price   ?? 0),
    rejectionReason: o.text ?? o.status_message ?? null,
  };
}

module.exports = { loginWithCreds, getSessionForUser, invalidateSession, placeOrderForUser, getOrderStatus };
