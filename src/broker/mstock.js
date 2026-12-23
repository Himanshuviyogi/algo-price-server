/**
 * mstock.js — MStock (Mirae Asset) broker adapter
 * ──────────────────────────────────────────────────
 * Base URL : https://api.mstock.trade
 *
 * Auth flow (Type B — two step):
 *   Step 1  POST /openapi/typeb/connect/login
 *           JSON: { clientcode, password, totp, state }
 *           header: X-Mirae-Version: 1
 *           → data.refreshToken
 *
 *   Step 2  POST /openapi/typeb/session/verifytotp
 *           JSON: { refreshToken, totp }          ← fresh TOTP, NOT reused from step 1
 *           headers: X-Mirae-Version: 1, X-PrivateKey: <apiKey>
 *           → data.jwtToken
 *
 * All subsequent requests:
 *   Authorization: Bearer <jwtToken>
 *   X-Mirae-Version: 1
 *
 * Firestore fields: client_id, api_key, password, totp_secret
 * Server IP 103.147.160.80 must be set as Primary IP in MStock portal.
 */

const axios     = require('axios');
const crypto    = require('crypto');
const speakeasy = require('speakeasy');
const { getOutboundIp, withIpFallback } = require('./ipRouter');

const MS_BASE = 'https://api.mstock.trade';

// ── Session cache ─────────────────────────────────────────────────────────────
const _sessionCache  = new Map();
const SESSION_TTL_MS = 8 * 60 * 60 * 1000;

const _fp = (c) =>
  crypto.createHash('sha256')
    .update(`${c.clientId}|${c.apiKey}|${c.password}`)
    .digest('hex').slice(0, 16);

function invalidateSession(userId) { _sessionCache.delete(userId); }

// ── headers ───────────────────────────────────────────────────────────────────
const _jsonHdrs = (extra = {}) => ({
  'X-Mirae-Version': '1',
  'Content-Type':    'application/json',
  'Accept':          'application/json',
  ...extra,
});

const _authHdrs = (jwtToken) => ({
  'X-Mirae-Version': '1',
  'Authorization':   `Bearer ${jwtToken}`,
  'X-UserType':      'USER',
  'X-SourceID':      'WEB',
  'Accept':          'application/json',
});

// ── loginWithCreds ────────────────────────────────────────────────────────────
async function loginWithCreds({ clientId, apiKey, password, totpSecret }, localAddress = null) {
  if (!clientId || !apiKey || !password) {
    throw new Error('MStock credentials incomplete — client_id, api_key and password are required');
  }
  if (!totpSecret) {
    throw new Error('MStock requires a TOTP secret for automated login — please add your TOTP secret');
  }

  const opts = localAddress ? { localAddress } : {};

  // Step 1 — login → refreshToken ───────────────────────────────────────────
  const totp1 = speakeasy.totp({ secret: totpSecret, encoding: 'base32' });

  const r1 = await axios.post(
    `${MS_BASE}/openapi/typeb/connect/login`,
    { clientcode: clientId, password, totp: totp1, state: '' },
    { headers: _jsonHdrs(), timeout: 15_000, validateStatus: () => true, ...opts }
  );

  const b1 = r1.data ?? {};
  console.log(`[MStock] Step1 login → HTTP ${r1.status} status=${b1.status} msg=${b1.message}`);
  if (b1.status !== true && b1.status !== 'true') {
    throw new Error(`MStock login failed: ${b1.message ?? `HTTP ${r1.status}`}`);
  }

  const refreshToken = b1.data?.refreshToken ?? b1.data?.jwtToken;
  if (!refreshToken) {
    throw new Error(`MStock login: no refreshToken in response — ${JSON.stringify(b1).slice(0, 200)}`);
  }

  // Step 2 — verifytotp → jwtToken  (fresh TOTP — do NOT reuse totp1) ────────
  const totp2 = speakeasy.totp({ secret: totpSecret, encoding: 'base32' });

  const r2 = await axios.post(
    `${MS_BASE}/openapi/typeb/session/verifytotp`,
    { refreshToken, totp: totp2 },
    { headers: _jsonHdrs({ 'X-PrivateKey': apiKey }), timeout: 15_000, validateStatus: () => true, ...opts }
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

  console.log(`[MStock] ✅ Session cached for user ${userId} — client ${creds.clientId}` +
    (effectiveAddr ? ` ip=${effectiveAddr}` : ''));
  return { jwtToken: sess.jwtToken, clientId: sess.clientId, apiKey: sess.apiKey, localAddress: effectiveAddr };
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
    tradingsymbol:      symbol.toUpperCase(),
    exchange:           'NSE',
    transaction_type:   action.toUpperCase(),
    order_type:         orderType.toUpperCase(),
    product:            _mapProduct(productType),
    validity:           validity.toUpperCase(),
    price:              String(price ?? 0),
    trigger_price:      String(triggerPrice ?? 0),
    quantity:           String(quantity),
    disclosed_quantity: '0',
    tag:                '',
  };

  const doPlace = (addr) => axios.post(
    `${MS_BASE}/openapi/typeb/orders/regular`,
    body,
    { headers: _authHdrs(sess.jwtToken), timeout: 15_000, validateStatus: () => true, ...(addr && { localAddress: addr }) }
  );

  let res = await withIpFallback(userId, sess.localAddress, doPlace);

  if (res.status === 401 || res.status === 403) {
    invalidateSession(userId);
    const sess2 = await getSessionForUser(userId, creds);
    res = await axios.post(
      `${MS_BASE}/openapi/typeb/orders/regular`, body,
      { headers: _authHdrs(sess2.jwtToken), timeout: 15_000, validateStatus: () => true, ...(sess2.localAddress && { localAddress: sess2.localAddress }) }
    );
  }

  return _extractOrderId(res, userId, action, quantity, symbol);
}

function _extractOrderId(res, userId, action, quantity, symbol) {
  const d = res.data?.data ?? res.data;
  const orderId = d?.order_id ?? d?.orderId ?? d?.orderid ?? null;
  if (res.status >= 400 || !orderId) {
    throw new Error(`MStock order rejected: ${res.data?.message ?? JSON.stringify(res.data).slice(0, 200)}`);
  }
  console.log(`[MStock] ✅ Order placed for user ${userId}: ${action} ${quantity}×${symbol} → orderId=${orderId}`);
  return { orderId: String(orderId) };
}

// ── getOrderStatus ────────────────────────────────────────────────────────────
async function getOrderStatus(orderId, userId, creds) {
  const sess = await getSessionForUser(userId, creds);

  const res = await withIpFallback(userId, sess.localAddress, (addr) =>
    axios.get(`${MS_BASE}/openapi/typeb/orders`, {
      headers: _authHdrs(sess.jwtToken),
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
    : raw.includes('cancel')   ? 'cancelled'
    : 'open';

  return {
    status,
    filledQty:       Number(o.filled_quantity ?? o.filledshares ?? 0),
    avgPrice:        Number(o.average_price   ?? o.averageprice  ?? 0),
    rejectionReason: o.status_message ?? o.text ?? null,
  };
}

module.exports = { loginWithCreds, getSessionForUser, invalidateSession, placeOrderForUser, getOrderStatus };
