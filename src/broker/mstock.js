/**
 * mstock.js — MStock (Mirae Asset) broker adapter
 * ──────────────────────────────────────────────────
 * Base URL : https://api.mstock.trade
 *
 * Auth flow (Type B — two step):
 *
 *   Step 1  POST /openapi/typeb/connect/login
 *           JSON: { clientcode, password, totp, state }
 *           header: X-Mirae-Version: 1
 *           → returns data.refreshToken
 *
 *   Step 2  POST /openapi/typeb/session/verifytotp   (if TOTP enabled)
 *       or  POST /openapi/typeb/session/token        (if OTP / no TOTP)
 *           JSON: { refreshToken, totp }  or  { refreshToken, otp }
 *           headers: X-Mirae-Version: 1, X-PrivateKey: <apiKey>
 *           → returns data.jwtToken
 *
 * All subsequent requests use:
 *   Authorization: Bearer <jwtToken>
 *   X-Mirae-Version: 1
 *   X-UserType: USER
 *   X-SourceID: WEB
 *
 * Firestore fields: client_id, api_key, password, totp_secret (optional)
 * Note: api_key must be whitelisted to the server IP in the MStock developer portal.
 *       The portal only issues one key — there is no separate "API secret".
 */

const axios    = require('axios');
const crypto   = require('crypto');
const speakeasy = require('speakeasy');
const { getOutboundIp, withIpFallback } = require('./ipRouter');

const MS_BASE = 'https://api.mstock.trade';

// ── Session cache ─────────────────────────────────────────────────────────────
const _sessionCache = new Map();
const SESSION_TTL_MS = 8 * 60 * 60 * 1000; // 8 hours

const _credsFingerprint = (c) =>
  crypto.createHash('sha256')
    .update(`${c.clientId}|${c.apiKey}|${c.password}`)
    .digest('hex').slice(0, 16);

function invalidateSession(userId) {
  _sessionCache.delete(userId);
}

// ── _headers ──────────────────────────────────────────────────────────────────
function _loginHeaders() {
  return { 'X-Mirae-Version': '1', 'Content-Type': 'application/json', 'Accept': 'application/json' };
}

function _verifyHeaders(apiKey) {
  return { 'X-Mirae-Version': '1', 'X-PrivateKey': apiKey, 'Content-Type': 'application/json', 'Accept': 'application/json' };
}

function _authHeaders(jwtToken) {
  return { 'X-Mirae-Version': '1', 'Authorization': `Bearer ${jwtToken}`, 'X-UserType': 'USER', 'X-SourceID': 'WEB', 'Accept': 'application/json' };
}

// ── loginWithCreds ────────────────────────────────────────────────────────────
async function loginWithCreds({ clientId, apiKey, password, totpSecret }, localAddress = null) {
  if (!clientId || !apiKey || !password) {
    throw new Error('MStock credentials incomplete — client_id, api_key and password are required');
  }

  const opts = localAddress ? { localAddress } : {};

  // ── Step 1: login → refreshToken ──────────────────────────────────────────
  const totp = totpSecret ? speakeasy.totp({ secret: totpSecret, encoding: 'base32' }) : '';

  const loginRes = await axios.post(
    `${MS_BASE}/openapi/typeb/connect/login`,
    { clientcode: clientId, password, totp, state: '' },
    { headers: _loginHeaders(), timeout: 15_000, validateStatus: () => true, ...opts }
  );

  const lb = loginRes.data ?? {};
  if (lb.status !== true && lb.status !== 'true') {
    throw new Error(`MStock login failed: ${lb.message ?? `HTTP ${loginRes.status}`}`);
  }

  const refreshToken = lb.data?.refreshToken ?? lb.data?.jwtToken;
  if (!refreshToken) {
    throw new Error(`MStock login did not return a refreshToken. Response: ${JSON.stringify(lb).slice(0, 200)}`);
  }

  // ── Step 2: verify TOTP/OTP → jwtToken ───────────────────────────────────
  const verifyEndpoint = totpSecret
    ? `${MS_BASE}/openapi/typeb/session/verifytotp`
    : `${MS_BASE}/openapi/typeb/session/token`;

  const verifyBody = totpSecret
    ? { refreshToken, totp }
    : { refreshToken };

  const verifyRes = await axios.post(
    verifyEndpoint,
    verifyBody,
    { headers: _verifyHeaders(apiKey), timeout: 15_000, validateStatus: () => true, ...opts }
  );

  const vb = verifyRes.data ?? {};
  if (vb.status !== true && vb.status !== 'true') {
    throw new Error(`MStock TOTP/OTP verification failed: ${vb.message ?? `HTTP ${verifyRes.status}`}`);
  }

  const jwtToken = vb.data?.jwtToken;
  if (!jwtToken) {
    throw new Error(`MStock verification did not return a jwtToken. Response: ${JSON.stringify(vb).slice(0, 200)}`);
  }

  return { jwtToken, clientId, apiKey };
}

// ── getSessionForUser ─────────────────────────────────────────────────────────
async function getSessionForUser(userId, creds) {
  const fp = _credsFingerprint(creds);
  const cached = _sessionCache.get(userId);
  if (cached && Date.now() < cached.expiresAt && cached.credsHash === fp) {
    return { jwtToken: cached.jwtToken, clientId: cached.clientId, apiKey: cached.apiKey, localAddress: cached.localAddress };
  }

  const localAddress = await getOutboundIp(userId);
  const session = await withIpFallback(userId, localAddress, (addr) =>
    loginWithCreds(creds, addr)
  );
  const effectiveAddr = await getOutboundIp(userId);

  _sessionCache.set(userId, {
    jwtToken:     session.jwtToken,
    clientId:     session.clientId,
    apiKey:       session.apiKey,
    credsHash:    fp,
    localAddress: effectiveAddr,
    expiresAt:    Date.now() + SESSION_TTL_MS,
  });

  console.log(`[MStock] ✅ Session created for user ${userId} — client ${creds.clientId}` +
    (effectiveAddr ? ` outboundIp=${effectiveAddr}` : ''));
  return { jwtToken: session.jwtToken, clientId: session.clientId, apiKey: session.apiKey, localAddress: effectiveAddr };
}

// ── _mapProduct ───────────────────────────────────────────────────────────────
function _mapProduct(p) {
  const m = { MIS: 'MIS', INTRADAY: 'MIS', CNC: 'CNC', DELIVERY: 'CNC', NRML: 'NRML', CARRYFORWARD: 'NRML' };
  return m[(p ?? 'MIS').toUpperCase()] ?? 'MIS';
}

// ── placeOrderForUser ─────────────────────────────────────────────────────────
async function placeOrderForUser({
  userId, creds, symbol, action, orderType, quantity,
  price = 0, triggerPrice = 0, productType = 'MIS', validity = 'DAY',
}) {
  const sess = await getSessionForUser(userId, creds);

  const body = {
    tradingsymbol:    symbol.toUpperCase(),
    exchange:         'NSE',
    transaction_type: action.toUpperCase(),
    order_type:       orderType.toUpperCase(),
    product:          _mapProduct(productType),
    validity:         validity.toUpperCase(),
    price:            String(price ?? 0),
    trigger_price:    String(triggerPrice ?? 0),
    quantity:         String(quantity),
    disclosed_quantity: '0',
    tag:              '',
  };

  const doPlace = (addr) => axios.post(
    `${MS_BASE}/openapi/typeb/orders/regular`,
    body,
    { headers: _authHeaders(sess.jwtToken), timeout: 15_000, validateStatus: () => true, ...(addr && { localAddress: addr }) }
  );

  let res = await withIpFallback(userId, sess.localAddress, doPlace);

  if (res.status === 401 || res.status === 403) {
    invalidateSession(userId);
    const sess2 = await getSessionForUser(userId, creds);
    res = await axios.post(
      `${MS_BASE}/openapi/typeb/orders/regular`,
      body,
      { headers: _authHeaders(sess2.jwtToken), timeout: 15_000, validateStatus: () => true, ...(sess2.localAddress && { localAddress: sess2.localAddress }) }
    );
  }

  return _extractOrderId(res, userId, action, quantity, symbol);
}

function _extractOrderId(res, userId, action, quantity, symbol) {
  const d = res.data?.data ?? res.data;
  const orderId = d?.order_id ?? d?.orderId ?? d?.orderid ?? null;

  if (res.status >= 400 || !orderId) {
    const msg = res.data?.message ?? JSON.stringify(res.data).slice(0, 200);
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
      headers: _authHeaders(sess.jwtToken),
      timeout: 10_000,
      validateStatus: () => true,
      ...(addr && { localAddress: addr }),
    })
  );

  const orders = res.data?.data ?? [];
  const o = Array.isArray(orders)
    ? orders.find(x => String(x.order_id ?? x.orderId ?? x.orderid) === String(orderId))
    : null;
  if (!o) return null;

  const raw = (o.status ?? '').toLowerCase();
  const status = raw.includes('reject') ? 'rejected'
    : raw.includes('complete') ? 'complete'
    : raw.includes('cancel') ? 'cancelled'
    : 'open';
  return {
    status,
    filledQty:       Number(o.filled_quantity ?? o.filledshares ?? 0),
    avgPrice:        Number(o.average_price ?? o.averageprice ?? 0),
    rejectionReason: o.status_message ?? o.text ?? null,
  };
}

module.exports = { loginWithCreds, getSessionForUser, invalidateSession, placeOrderForUser, getOrderStatus };
