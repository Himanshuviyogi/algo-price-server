/**
 * groww.js — Groww broker adapter
 * ─────────────────────────────────
 * Auth: Approach 2 — API Key + Secret (server auto-generates a daily token).
 * User obtains from: groww.in/trade-api → Generate API Keys → copy Key + Secret
 * Firestore fields: api_key, api_secret
 *
 * Token endpoint: POST https://api.groww.in/v1/token/api/access
 *   Header:  Authorization: Bearer {API_KEY}   (Bearer prefix required, same as other endpoints)
 *   Body:    { key_type: "approval", checksum: SHA256(secret+timestamp), timestamp }
 *   Returns: { token, expiry }  (top-level, no payload wrapper)
 *
 * Groww Trade API v1: https://groww.in/trade-api/docs/curl
 */

const axios  = require('axios');
const crypto = require('crypto');
const { getProxyAgent, getEgressIp, withProxyFallback } = require('./ipRouter');

const GROWW_BASE       = 'https://api.groww.in/v1';
const TOKEN_ENDPOINT   = `${GROWW_BASE}/token/api/access`;

// ── Session cache ─────────────────────────────────────────────────────────────
const _sessionCache = new Map();
// Tokens expire daily at 06:00 IST. Cache for 5.5 hours so we re-fetch well
// before expiry, while avoiding hammering the token endpoint on every order.
const SESSION_TTL_MS = 5.5 * 60 * 60 * 1000;

const _credsFingerprint = (c) =>
  crypto.createHash('sha256')
    .update(`${c.apiKey}|${c.apiSecret}`)
    .digest('hex').slice(0, 16);

function invalidateSession(userId) {
  _sessionCache.delete(userId);
}

// ── _generateToken ────────────────────────────────────────────────────────────
// Calls POST /v1/token/api/access with the approval (API Key + Secret) flow.
// The checksum is SHA256(apiSecret + timestamp_epoch_seconds).
async function _generateToken(apiKey, apiSecret, agent = null) {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const checksum  = crypto.createHash('sha256')
    .update(apiSecret + timestamp)
    .digest('hex');

  const res = await axios.post(TOKEN_ENDPOINT, {
    key_type:  'approval',
    checksum,
    timestamp,
  }, {
    headers: {
      'Authorization':  `Bearer ${apiKey}`,   // Bearer prefix required even for the token endpoint
      'Content-Type':   'application/json',
      'Accept':         'application/json',
      'X-API-VERSION':  '1.0',
    },
    timeout: 15_000,
    validateStatus: () => true,
    ...(agent && { httpsAgent: agent }),
  });

  const d = res.data;
  if (_isGrowwError(d, res.status)) {
    throw new Error(_friendlyError(d, res.status, 'token'));
  }

  // Success shape: { token, expiry } or { payload: { token } }
  const token = d?.token ?? d?.payload?.token;
  if (!token) {
    throw new Error(`Groww returned no token. HTTP ${res.status} — ${JSON.stringify(d).slice(0, 300)}`);
  }
  return token;
}

// ── loginWithCreds ────────────────────────────────────────────────────────────
// Generates a fresh access token using API Key + Secret and validates it.
async function loginWithCreds({ apiKey, apiSecret }, agent = null) {
  if (!apiKey || !apiSecret) {
    throw new Error('Groww credentials incomplete — api_key and api_secret are required');
  }
  const accessToken = await _generateToken(apiKey, apiSecret, agent);
  return { accessToken, apiKey };
}

// ── getSessionForUser ─────────────────────────────────────────────────────────
async function getSessionForUser(userId, creds) {
  const fp     = _credsFingerprint(creds);
  const cached = _sessionCache.get(userId);
  if (cached && Date.now() < cached.expiresAt && cached.credsHash === fp) {
    return { accessToken: cached.accessToken, agent: cached.agent, egressIp: cached.egressIp };
  }

  const agent    = await getProxyAgent(userId, null);
  const egressIp = await getEgressIp(userId, null);
  const session  = await withProxyFallback(userId, agent, (ag) =>
    loginWithCreds(creds, ag)
  );

  _sessionCache.set(userId, {
    accessToken: session.accessToken,
    credsHash:   fp,
    agent,
    egressIp,
    expiresAt:   Date.now() + SESSION_TTL_MS,
  });

  console.log(`[Groww] ✅ Session created for user ${userId}` +
    (egressIp ? ` egressIp=${egressIp}` : ''));
  return { accessToken: session.accessToken, agent, egressIp };
}

// ── _isError / _friendlyError ─────────────────────────────────────────────────
// Groww API uses TWO error shapes depending on context:
//   Auth/gateway errors:  { errorCode: 401, errorMessage: { message: "..." } }
//   Business errors:      { status: "FAILURE", error: { code: "GA001", message: "..." } }
// We normalise both so every caller sees a consistent code + message.

function _extractError(d, httpStatus) {
  // Shape 1: { errorCode, errorMessage: { message } }
  if (d?.errorCode != null) {
    const msg = typeof d.errorMessage === 'object'
      ? (d.errorMessage?.message ?? JSON.stringify(d.errorMessage))
      : String(d.errorMessage ?? '');
    return { code: String(d.errorCode), message: msg };
  }
  // Shape 2: { status: "FAILURE", error: { code, message } }
  if (d?.status === 'FAILURE' || d?.error) {
    return {
      code:    d?.error?.code    ?? String(httpStatus),
      message: d?.error?.message ?? d?.remark ?? '',
    };
  }
  return { code: String(httpStatus), message: '' };
}

function _isGrowwError(d, httpStatus) {
  if (httpStatus >= 400) return true;
  // Only treat as error if errorCode is a 4xx/5xx number, not 0 or 200
  if (d?.errorCode != null && Number(d.errorCode) >= 400) return true;
  if (d?.status === 'FAILURE') return true;
  return false;
}

// Maps Groww error codes and HTTP statuses to plain user-readable messages.
function _friendlyError(d, httpStatus, context = 'order') {
  const { code, message: rawMsg } = _extractError(d, httpStatus);

  const codeMap = {
    GA000: 'Groww is experiencing an issue right now. Please try again in a moment.',
    GA001: 'The order details are invalid. Please check the quantity, price, and symbol.',
    GA003: 'Groww cannot process orders right now (service unavailable). Try again shortly.',
    GA004: 'The stock or instrument was not found on Groww. Check the trading symbol.',
    GA005: 'Your Groww account is not authorised to place this order. Check your account permissions.',
    GA006: 'This order cannot be processed by Groww. It may be outside market hours or against exchange rules.',
    GA007: 'A duplicate order was detected. This order may have already been placed.',
  };
  if (codeMap[code]) return codeMap[code];

  if (httpStatus === 401 || httpStatus === 403 || code === '401' || code === '403') {
    return context === 'token'
      ? 'Groww API key or secret is invalid. Please reconnect your Groww account.'
      : 'Groww session expired. The token will be refreshed on the next order.';
  }
  if (httpStatus === 429) return 'Too many requests to Groww. Please wait a moment before trying again.';
  if (httpStatus >= 500)  return 'Groww servers are down. Please try again in a few minutes.';

  if (rawMsg && rawMsg.length < 120) return rawMsg;
  return `Groww order failed [${code}]. Please try again.`;
}

function _mapProduct(p) {
  const m = { MIS: 'MIS', INTRADAY: 'MIS', CNC: 'CNC', DELIVERY: 'CNC', NRML: 'NRML', CARRY_FORWARD: 'NRML' };
  return m[(p ?? 'MIS').toUpperCase()] ?? 'MIS';
}

function _mapOrderType(t) {
  const m = { LIMIT: 'LIMIT', MARKET: 'MARKET', SL: 'SL', 'SL-M': 'SL_M' };
  return m[(t ?? 'LIMIT').toUpperCase()] ?? 'LIMIT';
}

// ── placeOrderForUser ─────────────────────────────────────────────────────────
async function placeOrderForUser({
  userId, creds, symbol, action, orderType, quantity,
  price = 0, triggerPrice = 0, productType = 'MIS', validity = 'DAY',
}) {
  const sess = await getSessionForUser(userId, creds);  // auto-generates token

  // order_reference_id: 8–20 alphanumeric chars, at most two hyphens.
  // Use last 10 digits of epoch ms + 4-digit random = 14 chars, always within limit.
  const orderRefId = `GW${String(Date.now()).slice(-10)}${String(Math.floor(Math.random() * 9000) + 1000)}`;

  const body = {
    trading_symbol:    symbol.toUpperCase(),
    exchange:          'NSE',
    segment:           'CASH',
    transaction_type:  action.toUpperCase(),
    order_type:        _mapOrderType(orderType),
    product:           _mapProduct(productType),
    quantity:          Number(quantity),
    price:             Number(price ?? 0),
    trigger_price:     Number(triggerPrice ?? 0),
    validity:          validity.toUpperCase(),
    order_reference_id: orderRefId,
  };

  const res = await withProxyFallback(userId, sess.agent, (ag) =>
    axios.post(`${GROWW_BASE}/order/create`, body, {
      headers: {
        'Authorization':  `Bearer ${sess.accessToken}`,
        'Content-Type':   'application/json',
        'Accept':         'application/json',
        'X-API-VERSION':  '1.0',
      },
      timeout: 15_000,
      validateStatus: () => true,
      ...(ag && { httpsAgent: ag }),
    })
  );

  const d = res.data;
  console.log(`[Groww] order response HTTP ${res.status}: ${JSON.stringify(d).slice(0, 300)}`);

  const payload     = d?.payload ?? d;
  const orderId     = payload?.groww_order_id;
  const orderStatus = (payload?.order_status ?? '').toUpperCase();
  const remark      = payload?.remark ?? '';

  if (_isGrowwError(d, res.status)) {
    if (res.status === 401 || Number(d?.errorCode) === 401) {
      invalidateSession(userId);
    }
    throw new Error(_friendlyError(d, res.status, 'order'));
  }

  // Groww returns HTTP 200 / status SUCCESS even when the order itself is
  // rejected by the risk engine (order_status: "FAILED", groww_order_id: null).
  // Surface the remark directly so the user sees the real reason.
  if (orderStatus === 'FAILED' || (!orderId && orderStatus !== '')) {
    throw new Error(remark || 'Groww rejected the order. Please check your funds and try again.');
  }

  if (!orderId) {
    throw new Error(_friendlyError(d, res.status, 'order'));
  }

  const finalOrderId = String(orderId);
  console.log(`[Groww] ✅ Order placed for user ${userId}: ${action} ${quantity}×${symbol} → orderId=${finalOrderId}`);
  return { orderId: finalOrderId };
}

// ── getOrderStatus ────────────────────────────────────────────────────────────
async function getOrderStatus(orderId, userId, creds) {
  const sess = await getSessionForUser(userId, creds);

  const res = await withProxyFallback(userId, sess.agent, (ag) =>
    axios.get(`${GROWW_BASE}/order/status/${orderId}`, {
      params: { segment: 'CASH' },
      headers: {
        'Authorization':  `Bearer ${sess.accessToken}`,
        'Accept':         'application/json',
        'X-API-VERSION':  '1.0',
      },
      timeout: 10_000,
      validateStatus: () => true,
      ...(ag && { httpsAgent: ag }),
    })
  );

  const o = res.data?.payload ?? res.data;
  if (!o || _isGrowwError(res.data, res.status)) return null;

  const raw = (o.order_status ?? '').toUpperCase();
  const status =
      ['REJECTED', 'FAILED'].includes(raw)                                        ? 'rejected'
    : ['COMPLETED', 'EXECUTED', 'DELIVERY_AWAITED'].includes(raw)                 ? 'complete'
    : ['CANCELLED', 'CANCELLATION_REQUESTED'].includes(raw)                       ? 'cancelled'
    : ['ACKED', 'APPROVED', 'NEW', 'TRIGGER_PENDING', 'MODIFICATION_REQUESTED'].includes(raw) ? 'open'
    : 'open';

  return {
    status,
    filledQty:       o.filled_quantity    ?? 0,
    avgPrice:        o.average_fill_price ?? 0,
    rejectionReason: o.remark             ?? null,
  };
}

module.exports = { loginWithCreds, getSessionForUser, invalidateSession, placeOrderForUser, getOrderStatus };
