/**
 * mstock.js — MStock (Mirae Asset) broker adapter
 * ──────────────────────────────────────────────────
 * Auth: Type-B two-step flow
 *   Step 1  POST /openapi/typeb/connect/login
 *           body: { clientcode, password, totp, state }
 *           header: X-Mirae-Version: 1
 *           → returns refreshToken
 *
 *   Step 2  POST /openapi/typeb/session/verifytotp   (TOTP path)
 *       or  POST /openapi/typeb/session/token        (OTP path)
 *           body: { refreshToken, totp }  or  { refreshToken, otp }
 *           header: X-Mirae-Version: 1, X-PrivateKey: <api_key>
 *           → returns jwtToken + feedToken
 *
 * Subsequent requests use:
 *   Authorization: Bearer <jwtToken>
 *   X-Mirae-Version: 1
 *   X-UserType: USER
 *   X-SourceID: WEB
 *
 * Firestore fields: client_id, api_key, password, totp_secret
 * Note: IP must be whitelisted in MStock developer portal.
 */

const axios    = require('axios');
const crypto   = require('crypto');
const speakeasy = require('speakeasy');
const { getOutboundIp, withIpFallback } = require('./ipRouter');

const MS_BASE = 'https://api.mstock.trade';

// ── Session cache ─────────────────────────────────────────────────────────────
const _sessionCache = new Map();
const SESSION_TTL_MS = 8 * 60 * 60 * 1000; // 8 hours (MStock JWT TTL)

const _credsFingerprint = (c) =>
  crypto.createHash('sha256')
    .update(`${c.clientId}|${c.apiKey}|${c.password}`)
    .digest('hex').slice(0, 16);

function invalidateSession(userId) {
  _sessionCache.delete(userId);
}

// ── _baseHeaders ──────────────────────────────────────────────────────────────
function _baseHeaders(extra = {}) {
  return {
    'X-Mirae-Version': '1',
    'Content-Type':    'application/json',
    'Accept':          'application/json',
    ...extra,
  };
}

function _authHeaders(jwtToken, extra = {}) {
  return {
    'X-Mirae-Version': '1',
    'Authorization':   `Bearer ${jwtToken}`,
    'X-UserType':      'USER',
    'X-SourceID':      'WEB',
    'Accept':          'application/json',
    ...extra,
  };
}

// ── loginWithCreds ────────────────────────────────────────────────────────────
// Full two-step auth. Returns { jwtToken, feedToken, clientId, apiKey }.
async function loginWithCreds({ clientId, apiKey, password, totpSecret }, localAddress = null) {
  if (!clientId || !apiKey || !password) {
    throw new Error('MStock credentials incomplete — client_id, api_key and password are required');
  }

  const makeOpts = (addr) => addr ? { localAddress: addr } : {};

  // ── Step 1: login ──────────────────────────────────────────────────────────
  const totp = totpSecret
    ? speakeasy.totp({ secret: totpSecret, encoding: 'base32' })
    : '';

  const loginRes = await axios.post(
    `${MS_BASE}/openapi/typeb/connect/login`,
    { clientcode: clientId, password, totp, state: '' },
    {
      headers: _baseHeaders(),
      timeout: 15_000,
      validateStatus: () => true,
      ...makeOpts(localAddress),
    }
  );

  const loginBody = loginRes.data ?? {};
  const loginStatus = loginBody.status;

  if (loginStatus !== true && loginStatus !== 'true') {
    const msg = loginBody.message ?? `HTTP ${loginRes.status}`;
    throw new Error(`MStock login failed: ${msg}`);
  }

  const refreshToken = loginBody.data?.refreshToken ?? loginBody.data?.jwtToken;
  if (!refreshToken) {
    throw new Error('MStock login did not return a refreshToken');
  }

  // ── Step 2: verify TOTP (or OTP) to get final jwtToken ────────────────────
  const verifyEndpoint = totpSecret
    ? `${MS_BASE}/openapi/typeb/session/verifytotp`
    : `${MS_BASE}/openapi/typeb/session/token`;

  const verifyBody = totpSecret
    ? { refreshToken, totp }
    : { refreshToken };          // OTP-only: no second factor sent here — user must call verifyOtp separately

  const verifyRes = await axios.post(
    verifyEndpoint,
    verifyBody,
    {
      headers: _baseHeaders({ 'X-PrivateKey': apiKey }),
      timeout: 15_000,
      validateStatus: () => true,
      ...makeOpts(localAddress),
    }
  );

  const verifyBody2 = verifyRes.data ?? {};
  const verifyStatus = verifyBody2.status;

  if (verifyStatus !== true && verifyStatus !== 'true') {
    const msg = verifyBody2.message ?? `HTTP ${verifyRes.status}`;
    throw new Error(`MStock TOTP verification failed: ${msg}`);
  }

  const jwtToken  = verifyBody2.data?.jwtToken;
  const feedToken = verifyBody2.data?.feedToken ?? null;

  if (!jwtToken) {
    throw new Error('MStock verification did not return a jwtToken');
  }

  return { jwtToken, feedToken, clientId, apiKey };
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
  const m = {
    MIS:        'INTRADAY',
    INTRADAY:   'INTRADAY',
    CNC:        'DELIVERY',
    DELIVERY:   'DELIVERY',
    NRML:       'CARRYFORWARD',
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

  const body = {
    variety:         'NORMAL',
    tradingsymbol:   symbol.toUpperCase(),
    symboltoken:     symbol.toUpperCase(),
    transactiontype: action.toUpperCase(),
    exchange:        'NSE',
    ordertype:       orderType.toUpperCase(),
    producttype:     _mapProduct(productType),
    duration:        validity.toUpperCase(),
    price:           String(price ?? 0),
    squareoff:       '0',
    stoploss:        '0',
    quantity:        String(quantity),
    triggerprice:    String(triggerPrice ?? 0),
  };

  const res = await withIpFallback(userId, sess.localAddress, (addr) =>
    axios.post(`${MS_BASE}/openapi/typeb/orders/placeorder`, body, {
      headers: _authHeaders(sess.jwtToken, { 'Content-Type': 'application/json' }),
      timeout: 15_000,
      validateStatus: () => true,
      ...(addr && { localAddress: addr }),
    })
  );

  if (res.status === 401 || res.status === 403) {
    // JWT expired — purge cache and retry once
    invalidateSession(userId);
    const sess2 = await getSessionForUser(userId, creds);
    const res2 = await axios.post(`${MS_BASE}/openapi/typeb/orders/placeorder`, body, {
      headers: _authHeaders(sess2.jwtToken, { 'Content-Type': 'application/json' }),
      timeout: 15_000,
      validateStatus: () => true,
      ...(sess2.localAddress && { localAddress: sess2.localAddress }),
    });
    return _extractOrderId(res2, userId, action, quantity, symbol);
  }

  return _extractOrderId(res, userId, action, quantity, symbol);
}

function _extractOrderId(res, userId, action, quantity, symbol) {
  const d = res.data?.data ?? res.data;
  const orderId = d?.orderid ?? d?.orderId ?? null;

  if (res.status >= 400 || !orderId) {
    const msg = res.data?.message ?? res.data?.errorMessage ?? JSON.stringify(res.data).slice(0, 200);
    throw new Error(`MStock order rejected: ${msg}`);
  }

  console.log(`[MStock] ✅ Order placed for user ${userId}: ${action} ${quantity}×${symbol} → orderId=${orderId}`);
  return { orderId: String(orderId) };
}

// ── getOrderStatus ────────────────────────────────────────────────────────────
async function getOrderStatus(orderId, userId, creds) {
  const sess = await getSessionForUser(userId, creds);
  const res = await withIpFallback(userId, sess.localAddress, (addr) =>
    axios.get(`${MS_BASE}/openapi/typeb/orders/orderbook`, {
      headers: _authHeaders(sess.jwtToken),
      timeout: 10_000,
      validateStatus: () => true,
      ...(addr && { localAddress: addr }),
    })
  );

  const orders = res.data?.data ?? [];
  const o = Array.isArray(orders) ? orders.find(x => String(x.orderid ?? x.orderId) === String(orderId)) : null;
  if (!o) return null;

  const raw = (o.status ?? '').toLowerCase();
  const status = raw.includes('reject') ? 'rejected'
    : raw.includes('complete') ? 'complete'
    : raw.includes('cancel') ? 'cancelled'
    : 'open';
  return {
    status,
    filledQty:        Number(o.filledshares ?? 0),
    avgPrice:         Number(o.averageprice ?? 0),
    rejectionReason:  o.text ?? null,
  };
}

module.exports = { loginWithCreds, getSessionForUser, invalidateSession, placeOrderForUser, getOrderStatus };
