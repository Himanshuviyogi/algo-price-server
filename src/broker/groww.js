/**
 * groww.js — Groww broker adapter
 * ─────────────────────────────────
 * Auth: Access token (daily) — same pattern as Dhan.
 * User generates from: Groww app → Profile → Trade API → Generate Token
 * Firestore fields: client_id, access_token
 *
 * Groww Trade API v1: https://groww.in/trade-api/docs/curl
 */

const axios  = require('axios');
const crypto = require('crypto');
const { getOutboundIp, withIpFallback } = require('./ipRouter');

const GROWW_BASE = 'https://groww.in/v1/api/trade/contract';

// ── Session cache ─────────────────────────────────────────────────────────────
const _sessionCache = new Map();
const SESSION_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours (tokens are daily)

const _credsFingerprint = (c) =>
  crypto.createHash('sha256')
    .update(`${c.clientId}|${c.accessToken}`)
    .digest('hex').slice(0, 16);

function invalidateSession(userId) {
  _sessionCache.delete(userId);
}

// ── loginWithCreds ────────────────────────────────────────────────────────────
// Groww has no login endpoint — the access token IS the bearer token.
// Validate by calling the user profile endpoint.
async function loginWithCreds({ clientId, accessToken }, localAddress = null) {
  if (!clientId || !accessToken) {
    throw new Error('Groww credentials incomplete — client_id and access_token are required');
  }

  const res = await withIpFallback(null, localAddress, (addr) =>
    axios.get('https://groww.in/v1/api/user/profile', {
      headers: {
        'Authorization': `Bearer ${accessToken}`,
        'Content-Type':  'application/json',
        'Accept':        'application/json',
      },
      timeout: 15_000,
      validateStatus: () => true,
      ...(addr && { localAddress: addr }),
    })
  );

  if (res.status === 401 || res.status === 403) {
    throw new Error('Groww access token is invalid or expired — please regenerate from the Groww app');
  }
  if (res.status >= 500) {
    throw new Error(`Groww API error (HTTP ${res.status})`);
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

  console.log(`[Groww] ✅ Session created for user ${userId} — client ${creds.clientId}` +
    (effectiveAddr ? ` outboundIp=${effectiveAddr}` : ''));
  return { accessToken: session.accessToken, clientId: session.clientId, localAddress: effectiveAddr };
}

// ── _mapProduct ───────────────────────────────────────────────────────────────
function _mapProduct(p) {
  const m = { MIS: 'INTRADAY', INTRADAY: 'INTRADAY', CNC: 'DELIVERY', NRML: 'CARRY_FORWARD' };
  return m[(p ?? 'MIS').toUpperCase()] ?? 'INTRADAY';
}

function _mapOrderType(t) {
  const m = { LIMIT: 'LIMIT_ORDER', MARKET: 'MARKET_ORDER', SL: 'STOP_LOSS_LIMIT', 'SL-M': 'STOP_LOSS_MARKET' };
  return m[(t ?? 'LIMIT').toUpperCase()] ?? 'LIMIT_ORDER';
}

// ── placeOrderForUser ─────────────────────────────────────────────────────────
async function placeOrderForUser({
  userId, creds, symbol, action, orderType, quantity,
  price = 0, triggerPrice = 0, productType = 'MIS', validity = 'DAY',
}) {
  const sess = await getSessionForUser(userId, creds);

  const body = {
    trading_symbol:   symbol.toUpperCase(),
    exchange:         'NSE',
    segment:          'CASH',
    transaction_type: action.toUpperCase(),
    order_type:       _mapOrderType(orderType),
    product:          _mapProduct(productType),
    quantity:         Number(quantity),
    price:            Number(price ?? 0),
    trigger_price:    Number(triggerPrice ?? 0),
    validity:         validity.toUpperCase(),
  };

  const res = await withIpFallback(userId, sess.localAddress, (addr) =>
    axios.post(`${GROWW_BASE}/v1/order`, body, {
      headers: {
        'Authorization': `Bearer ${sess.accessToken}`,
        'Content-Type':  'application/json',
        'Accept':        'application/json',
      },
      timeout: 15_000,
      validateStatus: () => true,
      ...(addr && { localAddress: addr }),
    })
  );

  const d = res.data;
  if (res.status >= 400 || !d?.payload?.growwOrderId) {
    const msg = d?.error?.message ?? d?.message ?? JSON.stringify(d).slice(0, 200);
    throw new Error(`Groww order rejected: ${msg}`);
  }

  const orderId = String(d.payload.growwOrderId);
  console.log(`[Groww] ✅ Order placed for user ${userId}: ${action} ${quantity}×${symbol} → orderId=${orderId}`);
  return { orderId };
}

// ── getOrderStatus ────────────────────────────────────────────────────────────
async function getOrderStatus(orderId, userId, creds) {
  const sess = await getSessionForUser(userId, creds);

  const res = await withIpFallback(userId, sess.localAddress, (addr) =>
    axios.get(`${GROWW_BASE}/v1/order/${orderId}`, {
      headers: {
        'Authorization': `Bearer ${sess.accessToken}`,
        'Accept':        'application/json',
      },
      timeout: 10_000,
      validateStatus: () => true,
      ...(addr && { localAddress: addr }),
    })
  );

  const o = res.data?.payload;
  if (!o) return null;

  const raw = (o.orderStatus ?? '').toLowerCase();
  const status = raw.includes('reject') ? 'rejected'
    : raw.includes('complete') || raw.includes('traded') || raw === 'executed' ? 'complete'
    : raw.includes('cancel') ? 'cancelled'
    : raw.includes('transit') || raw.includes('pending') ? 'pending'
    : 'open';

  return {
    status,
    filledQty:       o.filledQuantity    ?? 0,
    avgPrice:        o.tradedPrice       ?? 0,
    rejectionReason: o.rejectionReason   ?? null,
  };
}

module.exports = { loginWithCreds, getSessionForUser, invalidateSession, placeOrderForUser, getOrderStatus };
