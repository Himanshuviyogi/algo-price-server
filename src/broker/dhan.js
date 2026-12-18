/**
 * dhan.js — Dhan broker adapter
 * ──────────────────────────────
 * Auth: Access token (no TOTP). User pastes their daily access token.
 * Firestore fields: client_id, access_token
 *
 * Dhan API v2: https://api.dhan.co/v2
 */

const axios   = require('axios');
const crypto  = require('crypto');
const { getOutboundIp, withIpFallback } = require('./ipRouter');

const DHAN_BASE = 'https://api.dhan.co/v2';

// ── Session cache ─────────────────────────────────────────────────────────────
const _sessionCache = new Map();
const SESSION_TTL_MS = 8 * 60 * 60 * 1000; // 8 hours (tokens are daily)

const _credsFingerprint = (c) =>
  crypto.createHash('sha256')
    .update(`${c.clientId}|${c.accessToken}`)
    .digest('hex').slice(0, 16);

function invalidateSession(userId) {
  _sessionCache.delete(userId);
}

// ── loginWithCreds ────────────────────────────────────────────────────────────
// Dhan has no login endpoint — the access token IS the bearer token.
// We validate it exists and return it directly.
async function loginWithCreds({ clientId, accessToken }, localAddress = null) {
  if (!clientId || !accessToken) {
    throw new Error('Dhan credentials incomplete — client_id and access_token are required');
  }
  // Validate by calling the user profile endpoint
  const res = await withIpFallback(null, localAddress, (addr) =>
    axios.get(`${DHAN_BASE}/fundlimit`, {
      headers: {
        'access-token':   accessToken,
        'Content-Type':   'application/json',
        'Accept':         'application/json',
      },
      timeout: 15_000,
      validateStatus: () => true,
      ...(addr && { localAddress: addr }),
    })
  );
  if (res.status === 401 || res.status === 403) {
    throw new Error('Dhan access token is invalid or expired — please regenerate it from the Dhan app');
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

  console.log(`[Dhan] ✅ Session created for user ${userId} — client ${creds.clientId}` +
    (effectiveAddr ? ` outboundIp=${effectiveAddr}` : ''));
  return { accessToken: session.accessToken, clientId: session.clientId, localAddress: effectiveAddr };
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

  const body = {
    dhanClientId:      sess.clientId,
    transactionType:   action.toUpperCase(),
    exchangeSegment:   'NSE_EQ',
    productType:       _mapProduct(productType),
    orderType:         _mapOrderType(orderType),
    validity:          validity.toUpperCase(),
    tradingSymbol:     symbol.toUpperCase(),
    securityId:        symbol.toUpperCase(),
    quantity:          Number(quantity),
    price:             Number(price ?? 0),
    triggerPrice:      Number(triggerPrice ?? 0),
    disclosedQuantity: 0,
    afterMarketOrder:  false,
  };

  const res = await withIpFallback(userId, sess.localAddress, (addr) =>
    axios.post(`${DHAN_BASE}/orders`, body, {
      headers: {
        'access-token': sess.accessToken,
        'Content-Type': 'application/json',
        'Accept':       'application/json',
      },
      timeout: 15_000,
      validateStatus: () => true,
      ...(addr && { localAddress: addr }),
    })
  );

  const d = res.data;
  if (res.status >= 400 || !d?.orderId) {
    const msg = d?.errorMessage ?? d?.message ?? JSON.stringify(d).slice(0, 200);
    throw new Error(`Dhan order rejected: ${msg}`);
  }

  console.log(`[Dhan] ✅ Order placed for user ${userId}: ${action} ${quantity}×${symbol} → orderId=${d.orderId}`);
  return { orderId: String(d.orderId) };
}

// ── getOrderStatus ────────────────────────────────────────────────────────────
async function getOrderStatus(orderId, userId, creds) {
  const sess = await getSessionForUser(userId, creds);
  const res = await withIpFallback(userId, sess.localAddress, (addr) =>
    axios.get(`${DHAN_BASE}/orders/${orderId}`, {
      headers: { 'access-token': sess.accessToken, 'Accept': 'application/json' },
      timeout: 10_000,
      validateStatus: () => true,
      ...(addr && { localAddress: addr }),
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

module.exports = { loginWithCreds, getSessionForUser, invalidateSession, placeOrderForUser, getOrderStatus };
