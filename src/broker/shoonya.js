/**
 * shoonya.js — Shoonya (Finvasia) broker adapter
 * ─────────────────────────────────────────────────
 * Auth: User ID + Password + TOTP secret + Vendor code + API secret
 * Form-encoded POST with jData + jKey=NORENAPI for all endpoints.
 * Firestore fields: client_id (userId), pin (password), totp_secret, vendor_code, api_secret
 */

const axios    = require('axios');
const crypto   = require('crypto');
const speakeasy = require('speakeasy');
const qs       = require('querystring');
const { getOutboundIp, withIpFallback } = require('./ipRouter');

const SH_LOGIN = 'https://api.shoonya.com/NorenWClientTP/';
const SH_ORDER = 'https://api.shoonya.com/NorenWClientTP/PlaceOrder';
const SH_HIST  = 'https://api.shoonya.com/NorenWClientTP/SingleOrdHist';
const JKEY     = 'NORENAPI';

// ── Session cache ─────────────────────────────────────────────────────────────
const _sessionCache = new Map();
const SESSION_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours

const _credsFingerprint = (c) =>
  crypto.createHash('sha256')
    .update(`${c.clientId}|${c.pin}|${c.vendorCode}|${c.totpSecret}`)
    .digest('hex').slice(0, 16);

function invalidateSession(userId) {
  _sessionCache.delete(userId);
}

function _sha256(str) {
  return crypto.createHash('sha256').update(str).digest('hex');
}

function _jdata(obj) {
  return qs.stringify({ jData: JSON.stringify(obj), jKey: JKEY });
}

// ── loginWithCreds ────────────────────────────────────────────────────────────
async function loginWithCreds({ clientId, pin, totpSecret, vendorCode, apiSecret }, localAddress = null) {
  if (!clientId || !pin || !totpSecret || !vendorCode || !apiSecret) {
    throw new Error('Shoonya credentials incomplete — client_id, pin, totp_secret, vendor_code, and api_secret are required');
  }

  const totp   = speakeasy.totp({ secret: totpSecret, encoding: 'base32' });
  const appkey = _sha256(clientId + '|' + apiSecret);
  const pwd    = _sha256(pin);

  const payload = {
    apkversion: '1.0.0',
    uid:        clientId,
    pwd,
    factor2:    totp,
    imei:       'abc1234',
    source:     'API',
    appkey,
    vc:         vendorCode,
  };

  const res = await withIpFallback(null, localAddress, (addr) =>
    axios.post(SH_LOGIN, _jdata(payload), {
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Accept':       'application/json',
      },
      timeout: 15_000,
      validateStatus: () => true,
      ...(addr && { localAddress: addr }),
    })
  );

  const d = res.data;
  if (res.status >= 400 || d?.stat !== 'Ok' || !d?.susertoken) {
    const msg = d?.emsg ?? `Login failed (HTTP ${res.status})`;
    throw new Error(`Shoonya login failed: ${msg}`);
  }

  return { userToken: d.susertoken, clientId };
}

// ── getSessionForUser ─────────────────────────────────────────────────────────
async function getSessionForUser(userId, creds) {
  const fp = _credsFingerprint(creds);
  const cached = _sessionCache.get(userId);
  if (cached && Date.now() < cached.expiresAt && cached.credsHash === fp) {
    return { userToken: cached.userToken, clientId: cached.clientId, localAddress: cached.localAddress };
  }

  const localAddress = await getOutboundIp(userId);
  const session = await withIpFallback(userId, localAddress, (addr) =>
    loginWithCreds(creds, addr)
  );
  const effectiveAddr = await getOutboundIp(userId);

  _sessionCache.set(userId, {
    userToken:    session.userToken,
    clientId:     session.clientId,
    credsHash:    fp,
    localAddress: effectiveAddr,
    expiresAt:    Date.now() + SESSION_TTL_MS,
  });

  console.log(`[Shoonya] ✅ Session created for user ${userId} — client ${creds.clientId}` +
    (effectiveAddr ? ` outboundIp=${effectiveAddr}` : ''));
  return { userToken: session.userToken, clientId: session.clientId, localAddress: effectiveAddr };
}

// ── _mapProduct ───────────────────────────────────────────────────────────────
function _mapProduct(p) {
  const m = { MIS: 'I', INTRADAY: 'I', CNC: 'C', NRML: 'M' };
  return m[(p ?? 'MIS').toUpperCase()] ?? 'I';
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

  const orderPayload = {
    uid:          sess.clientId,
    actid:        sess.clientId,
    susertoken:   sess.userToken,
    exch:         'NSE',
    tradingsymbol: symbol.toUpperCase(),
    qty:          String(quantity),
    prc:          String(price ?? 0),
    trgprc:       String(triggerPrice ?? 0),
    dscqty:       '0',
    prd:          _mapProduct(productType),
    trantype:     action.toUpperCase() === 'BUY' ? 'B' : 'S',
    prctyp:       _mapOrderType(orderType),
    ret:          validity.toUpperCase(),
    remarks:      'stockara',
    ordersource:  'API',
  };

  const res = await withIpFallback(userId, sess.localAddress, (addr) =>
    axios.post(SH_ORDER, _jdata(orderPayload), {
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Accept':       'application/json',
      },
      timeout: 15_000,
      validateStatus: () => true,
      ...(addr && { localAddress: addr }),
    })
  );

  const d = res.data;
  if (res.status >= 400 || d?.stat !== 'Ok' || !d?.norenordno) {
    const msg = d?.emsg ?? JSON.stringify(d).slice(0, 200);
    throw new Error(`Shoonya order rejected: ${msg}`);
  }

  console.log(`[Shoonya] ✅ Order placed for user ${userId}: ${action} ${quantity}×${symbol} → orderId=${d.norenordno}`);
  return { orderId: String(d.norenordno) };
}

// ── getOrderStatus ────────────────────────────────────────────────────────────
async function getOrderStatus(orderId, userId, creds) {
  const sess = await getSessionForUser(userId, creds);

  const payload = { uid: sess.clientId, susertoken: sess.userToken, norenordno: String(orderId) };

  const res = await withIpFallback(userId, sess.localAddress, (addr) =>
    axios.post(SH_HIST, _jdata(payload), {
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Accept':       'application/json',
      },
      timeout: 10_000,
      validateStatus: () => true,
      ...(addr && { localAddress: addr }),
    })
  );

  const orders = Array.isArray(res.data) ? res.data : (res.data?.stat === 'Ok' ? [res.data] : []);
  const o = orders[orders.length - 1];
  if (!o) return null;
  const raw = (o.status ?? '').toLowerCase();
  const status = raw.includes('reject') ? 'rejected'
    : raw.includes('complete') || raw.includes('traded') ? 'complete'
    : raw.includes('cancel') ? 'cancelled'
    : 'open';
  return { status, filledQty: Number(o.fillshares ?? 0), avgPrice: Number(o.avgprc ?? 0), rejectionReason: o.rejreason ?? null };
}

module.exports = { loginWithCreds, getSessionForUser, invalidateSession, placeOrderForUser, getOrderStatus };
