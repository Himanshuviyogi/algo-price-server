/**
 * mstock.js — MStock (Mirae Asset MAPS) broker adapter
 * ──────────────────────────────────────────────────────
 * API Type : A  (portal dropdown shows "A")
 * Base URL : https://api.miraeassetmaps.in/
 *
 * Auth flow:
 *   Step 1  POST openapi/typea/connect/login
 *           form-encoded: Username=<clientId> & Password=<password>
 *           header: X-Mirae-Version: 1
 *           → response.data.request_token  (or response.data.data.request_token)
 *
 *   Step 2  POST openapi/typea/session/token
 *           form-encoded: api_key=<apiKey> & request_token=<token> & checksum=<sha256(apiKey+token+apiKey)>
 *           header: X-Mirae-Version: 1
 *           → response.data.access_token
 *
 *   (Optional) POST openapi/typea/session/verifytotp
 *           form-encoded: api_key=<apiKey> & totp=<6digit>
 *           → may refresh access_token
 *
 * All subsequent requests:
 *   Authorization: token <apiKey>:<accessToken>
 *   X-Mirae-Version: 1
 *
 * Firestore fields: client_id, api_key, password, totp_secret (optional)
 * Server IP 103.147.160.80 must be set as Primary IP in the MStock portal.
 */

const axios     = require('axios');
const crypto    = require('crypto');
const speakeasy = require('speakeasy');
const qs        = require('querystring');
const { getOutboundIp, withIpFallback } = require('./ipRouter');

const MS_BASE = 'https://api.miraeassetmaps.in/';

// ── Session cache ─────────────────────────────────────────────────────────────
const _sessionCache  = new Map();
const SESSION_TTL_MS = 8 * 60 * 60 * 1000; // 8 hours

const _fp = (c) =>
  crypto.createHash('sha256')
    .update(`${c.clientId}|${c.apiKey}|${c.password}`)
    .digest('hex').slice(0, 16);

function invalidateSession(userId) { _sessionCache.delete(userId); }

// ── helpers ───────────────────────────────────────────────────────────────────
const _baseHdrs = () => ({ 'X-Mirae-Version': '1' });

const _authHdrs = (apiKey, accessToken) => ({
  'X-Mirae-Version': '1',
  'Authorization':   `token ${apiKey}:${accessToken}`,
});

function _postForm(url, data, extraHeaders = {}, localAddress = null) {
  return axios.post(url, qs.stringify(data), {
    headers: { ..._baseHdrs(), 'Content-Type': 'application/x-www-form-urlencoded', ...extraHeaders },
    timeout: 15_000,
    validateStatus: () => true,
    ...(localAddress && { localAddress }),
  });
}

function _get(url, apiKey, accessToken, localAddress = null) {
  return axios.get(url, {
    headers: { ..._authHdrs(apiKey, accessToken), 'Accept': 'application/json' },
    timeout: 10_000,
    validateStatus: () => true,
    ...(localAddress && { localAddress }),
  });
}

// ── loginWithCreds ────────────────────────────────────────────────────────────
async function loginWithCreds({ clientId, apiKey, password, totpSecret }, localAddress = null) {
  if (!clientId || !apiKey || !password) {
    throw new Error('MStock credentials incomplete — client_id, api_key and password are required');
  }

  // Step 1 — login ────────────────────────────────────────────────────────────
  const r1 = await _postForm(
    `${MS_BASE}openapi/typea/connect/login`,
    { Username: clientId, Password: password },
    {},
    localAddress
  );

  const b1 = r1.data ?? {};
  if (b1.status === 'error' || b1.status === false) {
    throw new Error(`MStock login failed: ${b1.message ?? `HTTP ${r1.status}`}`);
  }

  // request_token / ugid — field name varies between SDK versions
  const d1 = b1.data?.data ?? b1.data ?? {};
  const requestToken = d1.request_token ?? d1.requestToken ?? d1.jwtToken ?? d1.ugid;
  if (!requestToken) {
    throw new Error(`MStock login: no request_token/ugid in response — ${JSON.stringify(b1).slice(0, 300)}`);
  }

  // Step 2 — exchange ugid/request_token for access_token ────────────────────
  // Generate a FRESH TOTP right before this call (not reused from step 1)
  // so the code is in the current 30-second window.
  // The 'checksum' field for TypeA = current TOTP code (if TOTP enabled),
  // or the SHA-256(api_key + request_token + api_key) for non-TOTP accounts.
  const totpNow = totpSecret
    ? speakeasy.totp({ secret: totpSecret, encoding: 'base32' })
    : null;

  const checksum = totpNow
    ? totpNow
    : crypto.createHash('sha256').update(apiKey + requestToken + apiKey).digest('hex');

  const r2 = await _postForm(
    `${MS_BASE}openapi/typea/session/token`,
    { api_key: apiKey, request_token: requestToken, checksum },
    {},
    localAddress
  );

  const b2 = r2.data ?? {};
  if (b2.status === 'error' || b2.status === false) {
    const errType = b2.error_type ? ` (${b2.error_type})` : '';
    throw new Error(`MStock session token failed: ${b2.message ?? `HTTP ${r2.status}`}${errType}`);
  }

  const d2 = b2.data?.data ?? b2.data ?? {};
  let accessToken = d2.access_token ?? d2.accessToken;
  if (!accessToken) {
    throw new Error(`MStock session token: no access_token in response — ${JSON.stringify(b2).slice(0, 200)}`);
  }

  // Step 3 (optional) — TOTP verify ──────────────────────────────────────────
  // Only needed if session/token does not consume the TOTP itself.
  // Try it non-fatally in case the account requires a separate verifytotp call.
  if (totpSecret && !accessToken) {
    const totp2 = speakeasy.totp({ secret: totpSecret, encoding: 'base32' });
    const r3 = await _postForm(
      `${MS_BASE}openapi/typea/session/verifytotp`,
      { api_key: apiKey, totp: totp2 },
      {},
      localAddress
    );
    const b3 = r3.data ?? {};
    if (b3.status !== 'error' && b3.status !== false) {
      const d3 = b3.data?.data ?? b3.data ?? {};
      accessToken = d3.access_token ?? d3.accessToken ?? accessToken;
    }
  }

  return { accessToken, apiKey, clientId };
}

// ── getSessionForUser ─────────────────────────────────────────────────────────
async function getSessionForUser(userId, creds) {
  const fp     = _fp(creds);
  const cached = _sessionCache.get(userId);
  if (cached && Date.now() < cached.expiresAt && cached.fp === fp) {
    return { accessToken: cached.accessToken, apiKey: cached.apiKey, clientId: cached.clientId, localAddress: cached.localAddress };
  }

  const localAddress = await getOutboundIp(userId);
  const sess = await withIpFallback(userId, localAddress, (addr) => loginWithCreds(creds, addr));
  const effectiveAddr = await getOutboundIp(userId);

  _sessionCache.set(userId, {
    accessToken:  sess.accessToken,
    apiKey:       sess.apiKey,
    clientId:     sess.clientId,
    fp,
    localAddress: effectiveAddr,
    expiresAt:    Date.now() + SESSION_TTL_MS,
  });

  console.log(`[MStock] ✅ Session created for user ${userId} — client ${creds.clientId}` +
    (effectiveAddr ? ` ip=${effectiveAddr}` : ''));
  return { accessToken: sess.accessToken, apiKey: sess.apiKey, clientId: sess.clientId, localAddress: effectiveAddr };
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

  const doPlace = (addr) => _postForm(
    `${MS_BASE}openapi/typea/orders/regular`,
    body,
    _authHdrs(sess.apiKey, sess.accessToken),
    addr
  );

  let res = await withIpFallback(userId, sess.localAddress, doPlace);

  // Token expired — re-login once and retry
  if (res.status === 401 || res.status === 403) {
    invalidateSession(userId);
    const sess2 = await getSessionForUser(userId, creds);
    res = await _postForm(
      `${MS_BASE}openapi/typea/orders/regular`,
      body,
      _authHdrs(sess2.apiKey, sess2.accessToken),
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
    _get(`${MS_BASE}openapi/typea/orders`, sess.apiKey, sess.accessToken, addr)
  );

  const orders = res.data?.data?.data ?? res.data?.data ?? res.data?.data ?? [];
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
