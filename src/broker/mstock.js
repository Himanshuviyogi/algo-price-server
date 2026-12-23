/**
 * mstock.js — MStock (Mirae Asset MAPS) broker adapter
 * ──────────────────────────────────────────────────────
 * Base URL : https://api.miraeassetmaps.in/
 *
 * Auth flow (Type A):
 *   Step 1  POST openapi/typea/connect/login
 *           form: Username=<clientId> & Password=<password>
 *           header: X-Mirae-Version: 1
 *           → returns data.request_token (or data.data.request_token)
 *
 *   Step 2  POST openapi/typea/session/token
 *           form: api_key=<apiKey> & request_token=<token> & checksum=<sha256(apiKey+requestToken+apiSecret)>
 *           header: X-Mirae-Version: 1
 *           → returns data.access_token
 *
 * All subsequent requests use:
 *   Authorization: token <apiKey>:<accessToken>
 *   X-Mirae-Version: 1
 *
 * Optional TOTP (if account has TOTP enabled):
 *   POST openapi/typea/session/verifytotp
 *   form: api_key=<apiKey> & totp=<6-digit>
 *   → may return an updated access_token
 *
 * Firestore fields: client_id, api_key, api_secret, password, totp_secret (optional)
 * Note: api_key must be whitelisted to the server IP in the MStock developer portal.
 */

const axios    = require('axios');
const crypto   = require('crypto');
const speakeasy = require('speakeasy');
const qs        = require('querystring');
const { getOutboundIp, withIpFallback } = require('./ipRouter');

const MS_BASE = 'https://api.miraeassetmaps.in/';

// ── Session cache ─────────────────────────────────────────────────────────────
const _sessionCache = new Map();
const SESSION_TTL_MS = 8 * 60 * 60 * 1000; // 8 hours

const _credsFingerprint = (c) =>
  crypto.createHash('sha256')
    .update(`${c.clientId}|${c.apiKey}|${c.apiSecret}|${c.password}`)
    .digest('hex').slice(0, 16);

function invalidateSession(userId) {
  _sessionCache.delete(userId);
}

// ── _headers ──────────────────────────────────────────────────────────────────
function _baseHeaders() {
  return { 'X-Mirae-Version': '1' };
}

function _authHeaders(apiKey, accessToken) {
  return {
    'X-Mirae-Version': '1',
    'Authorization':   `token ${apiKey}:${accessToken}`,
  };
}

// ── _postForm ─────────────────────────────────────────────────────────────────
function _postForm(url, data, extraHeaders = {}, localAddress = null) {
  return axios.post(url, qs.stringify(data), {
    headers: {
      ..._baseHeaders(),
      'Content-Type': 'application/x-www-form-urlencoded',
      ...extraHeaders,
    },
    timeout: 15_000,
    validateStatus: () => true,
    ...(localAddress && { localAddress }),
  });
}

// ── loginWithCreds ────────────────────────────────────────────────────────────
// Full two-step auth. Returns { accessToken, apiKey, clientId }.
async function loginWithCreds({ clientId, apiKey, apiSecret, password, totpSecret }, localAddress = null) {
  if (!clientId || !apiKey || !apiSecret || !password) {
    throw new Error('MStock credentials incomplete — client_id, api_key, api_secret and password are required');
  }

  // ── Step 1: login to get request_token ────────────────────────────────────
  const loginRes = await _postForm(
    `${MS_BASE}openapi/typea/connect/login`,
    { Username: clientId, Password: password },
    {},
    localAddress
  );

  const loginBody = loginRes.data ?? {};

  if (loginBody.status === 'error' || loginBody.status === false) {
    const msg = loginBody.message || `HTTP ${loginRes.status}`;
    throw new Error(`MStock login failed: ${msg}`);
  }

  // request_token can be nested under data.data or data directly
  const loginData = loginBody.data?.data ?? loginBody.data ?? {};
  const requestToken = loginData.request_token ?? loginData.requestToken;

  if (!requestToken) {
    throw new Error(`MStock login did not return a request_token. Response: ${JSON.stringify(loginBody).slice(0, 200)}`);
  }

  // ── Step 2: exchange request_token for access_token ───────────────────────
  const checksum = crypto.createHash('sha256')
    .update(apiKey + requestToken + apiSecret)
    .digest('hex');

  const sessionRes = await _postForm(
    `${MS_BASE}openapi/typea/session/token`,
    { api_key: apiKey, request_token: requestToken, checksum },
    {},
    localAddress
  );

  const sessionBody = sessionRes.data ?? {};

  if (sessionBody.status === 'error' || sessionBody.status === false) {
    const msg = sessionBody.message || `HTTP ${sessionRes.status}`;
    const errType = sessionBody.error_type ? ` (${sessionBody.error_type})` : '';
    throw new Error(`MStock session token failed: ${msg}${errType}`);
  }

  const sessionData = sessionBody.data?.data ?? sessionBody.data ?? {};
  let accessToken = sessionData.access_token ?? sessionData.accessToken;

  if (!accessToken) {
    throw new Error(`MStock session token did not return access_token. Response: ${JSON.stringify(sessionBody).slice(0, 200)}`);
  }

  // ── Step 3 (optional): verify TOTP if secret is configured ────────────────
  if (totpSecret) {
    const totp = speakeasy.totp({ secret: totpSecret, encoding: 'base32' });
    const totpRes = await _postForm(
      `${MS_BASE}openapi/typea/session/verifytotp`,
      { api_key: apiKey, totp },
      {},
      localAddress
    );
    const totpBody = totpRes.data ?? {};
    if (totpBody.status !== 'error' && totpBody.status !== false) {
      const totpData = totpBody.data?.data ?? totpBody.data ?? {};
      if (totpData.access_token || totpData.accessToken) {
        accessToken = totpData.access_token ?? totpData.accessToken;
      }
    }
    // TOTP failure is non-fatal if we already have an access_token from step 2
  }

  return { accessToken, apiKey, clientId };
}

// ── getSessionForUser ─────────────────────────────────────────────────────────
async function getSessionForUser(userId, creds) {
  const fp = _credsFingerprint(creds);
  const cached = _sessionCache.get(userId);
  if (cached && Date.now() < cached.expiresAt && cached.credsHash === fp) {
    return { accessToken: cached.accessToken, apiKey: cached.apiKey, clientId: cached.clientId, localAddress: cached.localAddress };
  }

  const localAddress = await getOutboundIp(userId);
  const session = await withIpFallback(userId, localAddress, (addr) =>
    loginWithCreds(creds, addr)
  );
  const effectiveAddr = await getOutboundIp(userId);

  _sessionCache.set(userId, {
    accessToken:  session.accessToken,
    apiKey:       session.apiKey,
    clientId:     session.clientId,
    credsHash:    fp,
    localAddress: effectiveAddr,
    expiresAt:    Date.now() + SESSION_TTL_MS,
  });

  console.log(`[MStock] ✅ Session created for user ${userId} — client ${creds.clientId}` +
    (effectiveAddr ? ` outboundIp=${effectiveAddr}` : ''));
  return { accessToken: session.accessToken, apiKey: session.apiKey, clientId: session.clientId, localAddress: effectiveAddr };
}

// ── _mapProduct ───────────────────────────────────────────────────────────────
function _mapProduct(p) {
  const m = {
    MIS:          'MIS',
    INTRADAY:     'MIS',
    CNC:          'CNC',
    DELIVERY:     'CNC',
    NRML:         'NRML',
    CARRYFORWARD: 'NRML',
  };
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

  const doPlace = (addr) => _postForm(
    `${MS_BASE}openapi/typea/orders/regular`,
    body,
    _authHeaders(sess.apiKey, sess.accessToken),
    addr
  );

  let res = await withIpFallback(userId, sess.localAddress, doPlace);

  if (res.status === 401 || res.status === 403) {
    // Token expired — purge cache and retry once
    invalidateSession(userId);
    const sess2 = await getSessionForUser(userId, creds);
    res = await _postForm(
      `${MS_BASE}openapi/typea/orders/regular`,
      body,
      _authHeaders(sess2.apiKey, sess2.accessToken),
      sess2.localAddress
    );
  }

  return _extractOrderId(res, userId, action, quantity, symbol);
}

function _extractOrderId(res, userId, action, quantity, symbol) {
  const d = res.data?.data?.data ?? res.data?.data ?? res.data;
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
    axios.get(`${MS_BASE}openapi/typea/orders`, {
      headers: {
        ..._authHeaders(sess.apiKey, sess.accessToken),
        'Accept': 'application/json',
      },
      timeout: 10_000,
      validateStatus: () => true,
      ...(addr && { localAddress: addr }),
    })
  );

  const orders = res.data?.data?.data ?? res.data?.data ?? [];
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
