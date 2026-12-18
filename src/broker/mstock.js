/**
 * mstock.js — MStock (Mirae Asset) broker adapter
 * ──────────────────────────────────────────────────
 * Auth: API key + Client ID (key-based, no TOTP)
 * Every request uses X-Mirae-API-Key header — no login step needed.
 * Firestore fields: client_id, api_key
 */

const axios  = require('axios');
const crypto = require('crypto');
const { getOutboundIp, withIpFallback } = require('./ipRouter');

const MS_BASE = 'https://api.mstock.trade';

// ── Session cache ─────────────────────────────────────────────────────────────
const _sessionCache = new Map();
const SESSION_TTL_MS = 8 * 60 * 60 * 1000; // 8 hours

const _credsFingerprint = (c) =>
  crypto.createHash('sha256')
    .update(`${c.clientId}|${c.apiKey}`)
    .digest('hex').slice(0, 16);

function invalidateSession(userId) {
  _sessionCache.delete(userId);
}

// ── loginWithCreds ────────────────────────────────────────────────────────────
// No login endpoint — validate api_key and client_id exist, then verify by
// hitting the profile endpoint.
async function loginWithCreds({ clientId, apiKey }, localAddress = null) {
  if (!clientId || !apiKey) {
    throw new Error('MStock credentials incomplete — client_id and api_key are required');
  }

  const res = await withIpFallback(null, localAddress, (addr) =>
    axios.get(`${MS_BASE}/api/v1/user/profile`, {
      headers: {
        'X-Mirae-API-Key': apiKey,
        'X-ClientCode':    clientId,
        'Accept':          'application/json',
      },
      timeout: 15_000,
      validateStatus: () => true,
      ...(addr && { localAddress: addr }),
    })
  );

  if (res.status === 401 || res.status === 403) {
    throw new Error('MStock API key is invalid or not authorised for this client ID');
  }
  if (res.status >= 500) {
    throw new Error(`MStock API error (HTTP ${res.status})`);
  }

  return { clientId, apiKey };
}

// ── getSessionForUser ─────────────────────────────────────────────────────────
async function getSessionForUser(userId, creds) {
  const fp = _credsFingerprint(creds);
  const cached = _sessionCache.get(userId);
  if (cached && Date.now() < cached.expiresAt && cached.credsHash === fp) {
    return { clientId: cached.clientId, apiKey: cached.apiKey, localAddress: cached.localAddress };
  }

  const localAddress = await getOutboundIp(userId);
  const session = await withIpFallback(userId, localAddress, (addr) =>
    loginWithCreds(creds, addr)
  );
  const effectiveAddr = await getOutboundIp(userId);

  _sessionCache.set(userId, {
    clientId:     session.clientId,
    apiKey:       session.apiKey,
    credsHash:    fp,
    localAddress: effectiveAddr,
    expiresAt:    Date.now() + SESSION_TTL_MS,
  });

  console.log(`[MStock] ✅ Session created for user ${userId} — client ${creds.clientId}` +
    (effectiveAddr ? ` outboundIp=${effectiveAddr}` : ''));
  return { clientId: session.clientId, apiKey: session.apiKey, localAddress: effectiveAddr };
}

// ── _mapProduct ───────────────────────────────────────────────────────────────
function _mapProduct(p) {
  const m = { MIS: 'INTRADAY', INTRADAY: 'INTRADAY', CNC: 'DELIVERY', NRML: 'CARRYFORWARD' };
  return m[(p ?? 'MIS').toUpperCase()] ?? 'INTRADAY';
}

// ── placeOrderForUser ─────────────────────────────────────────────────────────
async function placeOrderForUser({
  userId, creds, symbol, action, orderType, quantity,
  price = 0, triggerPrice = 0, productType = 'MIS', validity = 'DAY',
}) {
  const sess = await getSessionForUser(userId, creds);

  const body = {
    variety:        'NORMAL',
    tradingsymbol:  symbol.toUpperCase(),
    symboltoken:    symbol.toUpperCase(),
    transactiontype: action.toUpperCase(),
    exchange:       'NSE',
    ordertype:      orderType.toUpperCase(),
    producttype:    _mapProduct(productType),
    duration:       validity.toUpperCase(),
    price:          String(price ?? 0),
    squareoff:      '0',
    stoploss:       '0',
    quantity:       String(quantity),
    triggerprice:   String(triggerPrice ?? 0),
  };

  const res = await withIpFallback(userId, sess.localAddress, (addr) =>
    axios.post(`${MS_BASE}/api/v1/orders`, body, {
      headers: {
        'X-Mirae-API-Key': sess.apiKey,
        'X-ClientCode':    sess.clientId,
        'Content-Type':    'application/json',
        'Accept':          'application/json',
      },
      timeout: 15_000,
      validateStatus: () => true,
      ...(addr && { localAddress: addr }),
    })
  );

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
    axios.get(`${MS_BASE}/api/v1/order-book`, {
      headers: {
        'X-Mirae-API-Key': sess.apiKey,
        'X-ClientCode':    sess.clientId,
        'Accept':          'application/json',
      },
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
  return { status, filledQty: Number(o.filledshares ?? 0), avgPrice: Number(o.averageprice ?? 0), rejectionReason: o.text ?? null };
}

module.exports = { loginWithCreds, getSessionForUser, invalidateSession, placeOrderForUser, getOrderStatus };
