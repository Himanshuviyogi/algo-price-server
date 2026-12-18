/**
 * aliceblue.js — Alice Blue broker adapter
 * ──────────────────────────────────────────
 * Auth: User ID + API key + TOTP secret
 * Login: SHA-256 based session ID from ANT platform
 * Firestore fields: client_id, api_key, totp_secret
 */

const axios    = require('axios');
const crypto   = require('crypto');
const speakeasy = require('speakeasy');
const { getOutboundIp, withIpFallback } = require('./ipRouter');

const AB_BASE = 'https://ant.aliceblueonline.com/rest/AliceBlueAPIService/api';

// ── Session cache ─────────────────────────────────────────────────────────────
const _sessionCache = new Map();
const SESSION_TTL_MS = 60 * 60 * 1000; // 1 hour

const _credsFingerprint = (c) =>
  crypto.createHash('sha256')
    .update(`${c.clientId}|${c.apiKey}|${c.totpSecret}`)
    .digest('hex').slice(0, 16);

function invalidateSession(userId) {
  _sessionCache.delete(userId);
}

function _sha256(str) {
  return crypto.createHash('sha256').update(str).digest('hex');
}

// ── loginWithCreds ────────────────────────────────────────────────────────────
async function loginWithCreds({ clientId, apiKey, totpSecret }, localAddress = null) {
  if (!clientId || !apiKey || !totpSecret) {
    throw new Error('Alice Blue credentials incomplete — client_id, api_key, and totp_secret are required');
  }

  const totp = speakeasy.totp({ secret: totpSecret, encoding: 'base32' });
  const userData = _sha256(clientId + apiKey + totp);

  const res = await withIpFallback(null, localAddress, (addr) =>
    axios.post(`${AB_BASE}/customer/getUserSID`, { userId: clientId, userData }, {
      headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
      timeout: 15_000,
      validateStatus: () => true,
      ...(addr && { localAddress: addr }),
    })
  );

  const d = res.data;
  if (res.status >= 400 || d?.stat !== 'Ok' || !d?.sessionID) {
    const msg = d?.emsg ?? d?.message ?? `Login failed (HTTP ${res.status})`;
    throw new Error(`Alice Blue login failed: ${msg}`);
  }

  return { sessionId: d.sessionID, clientId };
}

// ── getSessionForUser ─────────────────────────────────────────────────────────
async function getSessionForUser(userId, creds) {
  const fp = _credsFingerprint(creds);
  const cached = _sessionCache.get(userId);
  if (cached && Date.now() < cached.expiresAt && cached.credsHash === fp) {
    return { sessionId: cached.sessionId, clientId: cached.clientId, localAddress: cached.localAddress };
  }

  const localAddress = await getOutboundIp(userId);
  const session = await withIpFallback(userId, localAddress, (addr) =>
    loginWithCreds(creds, addr)
  );
  const effectiveAddr = await getOutboundIp(userId);

  _sessionCache.set(userId, {
    sessionId:    session.sessionId,
    clientId:     session.clientId,
    credsHash:    fp,
    localAddress: effectiveAddr,
    expiresAt:    Date.now() + SESSION_TTL_MS,
  });

  console.log(`[AliceBlue] ✅ Session created for user ${userId} — client ${creds.clientId}` +
    (effectiveAddr ? ` outboundIp=${effectiveAddr}` : ''));
  return { sessionId: session.sessionId, clientId: session.clientId, localAddress: effectiveAddr };
}

// ── _mapProduct ───────────────────────────────────────────────────────────────
function _mapProduct(p) {
  const m = { MIS: 'MIS', INTRADAY: 'MIS', CNC: 'CNC', NRML: 'NRML' };
  return m[(p ?? 'MIS').toUpperCase()] ?? 'MIS';
}

function _mapOrderType(t) {
  const m = { LIMIT: 'LMT', MARKET: 'MKT', SL: 'SL', 'SL-M': 'SL-M' };
  return m[(t ?? 'LIMIT').toUpperCase()] ?? 'LMT';
}

// ── placeOrderForUser ─────────────────────────────────────────────────────────
async function placeOrderForUser({
  userId, creds, symbol, action, orderType, quantity,
  price = 0, triggerPrice = 0, productType = 'MIS', validity = 'DAY',
}) {
  const sess = await getSessionForUser(userId, creds);

  const orderBody = [{
    complexty:       'regular',
    discqty:         '0',
    exch:            'NSE',
    pCode:           _mapProduct(productType),
    prctyp:          _mapOrderType(orderType),
    price:           String(price ?? 0),
    qty:             String(quantity),
    ret:             validity.toUpperCase(),
    symbol_id:       symbol.toUpperCase(),
    trading_symbol:  symbol.toUpperCase(),
    transtype:       action.toUpperCase(),
    trigPrice:       String(triggerPrice ?? 0),
    orderTag:        'stockara',
  }];

  const res = await withIpFallback(userId, sess.localAddress, (addr) =>
    axios.post(`${AB_BASE}/placeOrder/executePlaceOrder`, orderBody, {
      headers: {
        'Authorization': `Bearer ${sess.sessionId}`,
        'Content-Type':  'application/json',
        'Accept':        'application/json',
      },
      timeout: 15_000,
      validateStatus: () => true,
      ...(addr && { localAddress: addr }),
    })
  );

  const d = Array.isArray(res.data) ? res.data[0] : res.data;
  if (res.status >= 400 || d?.stat !== 'Ok' || !d?.NOrdNo) {
    const msg = d?.emsg ?? d?.message ?? JSON.stringify(res.data).slice(0, 200);
    throw new Error(`Alice Blue order rejected: ${msg}`);
  }

  console.log(`[AliceBlue] ✅ Order placed for user ${userId}: ${action} ${quantity}×${symbol} → orderId=${d.NOrdNo}`);
  return { orderId: String(d.NOrdNo) };
}

// ── getOrderStatus ────────────────────────────────────────────────────────────
async function getOrderStatus(orderId, userId, creds) {
  const sess = await getSessionForUser(userId, creds);
  const res = await withIpFallback(userId, sess.localAddress, (addr) =>
    axios.post(`${AB_BASE}/placeOrder/orderHistory`,
      { nestOrderNumber: String(orderId) },
      {
        headers: {
          'Authorization': `Bearer ${sess.sessionId}`,
          'Content-Type':  'application/json',
        },
        timeout: 10_000,
        validateStatus: () => true,
        ...(addr && { localAddress: addr }),
      }
    )
  );

  const orders = Array.isArray(res.data) ? res.data : [];
  const o = orders[orders.length - 1]; // last entry = most recent state
  if (!o) return null;
  const raw = (o.Status ?? '').toLowerCase();
  const status = raw.includes('reject') ? 'rejected'
    : raw.includes('complete') || raw.includes('traded') ? 'complete'
    : raw.includes('cancel') ? 'cancelled'
    : 'open';
  return { status, filledQty: Number(o.Fillshares ?? 0), avgPrice: Number(o.Avgprc ?? 0), rejectionReason: o.RejReason ?? null };
}

module.exports = { loginWithCreds, getSessionForUser, invalidateSession, placeOrderForUser, getOrderStatus };
