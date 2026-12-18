/**
 * kotakneo.js — Kotak Neo broker adapter
 * ────────────────────────────────────────
 * Auth: Consumer key + Consumer secret + Mobile number + PIN + TOTP secret
 * Two-step login: session token → TOTP verification → final token
 * Firestore fields: client_id, consumer_key, consumer_secret, mobile, pin, totp_secret
 */

const axios    = require('axios');
const crypto   = require('crypto');
const speakeasy = require('speakeasy');
const { getOutboundIp, withIpFallback } = require('./ipRouter');

const KN_BASE = 'https://napi.kotaksecurities.com/apim';

// ── Session cache ─────────────────────────────────────────────────────────────
const _sessionCache = new Map();
const SESSION_TTL_MS = 90 * 60 * 1000; // 90 minutes

const _credsFingerprint = (c) =>
  crypto.createHash('sha256')
    .update(`${c.consumerKey}|${c.mobile}|${c.pin}|${c.totpSecret}`)
    .digest('hex').slice(0, 16);

function invalidateSession(userId) {
  _sessionCache.delete(userId);
}

// ── loginWithCreds ────────────────────────────────────────────────────────────
async function loginWithCreds({ consumerKey, consumerSecret, mobile, pin, totpSecret }, localAddress = null) {
  if (!consumerKey || !mobile || !pin || !totpSecret) {
    throw new Error('Kotak Neo credentials incomplete — consumer_key, mobile, pin, and totp_secret are required');
  }

  const totp = speakeasy.totp({ secret: totpSecret, encoding: 'base32' });

  // Step 1: userid login
  const step1 = await withIpFallback(null, localAddress, (addr) =>
    axios.post(`${KN_BASE}/session/1.0/session/login/userid`,
      { mobileNumber: String(mobile), password: String(pin) },
      {
        headers: {
          'consumerKey': consumerKey,
          'ip':          localAddress || '127.0.0.1',
          'appId':       'kotak_neo_web',
          'Content-Type': 'application/json',
          'Accept':       'application/json',
        },
        timeout: 15_000,
        validateStatus: () => true,
        ...(addr && { localAddress: addr }),
      }
    )
  );

  const s1 = step1.data?.data ?? step1.data;
  if (step1.status >= 400 || !s1?.token) {
    const msg = step1.data?.message ?? step1.data?.fault?.faultstring ?? `Step 1 failed (HTTP ${step1.status})`;
    throw new Error(`Kotak Neo login step 1 failed: ${msg}`);
  }

  const { token: step1Token, sid, rid } = s1;

  // Step 2: TOTP verification
  const step2 = await withIpFallback(null, localAddress, (addr) =>
    axios.post(`${KN_BASE}/session/1.0/session/2fa/totp`,
      { mobileNumber: String(mobile), totp },
      {
        headers: {
          'Authorization': `Bearer ${step1Token}`,
          'sid':           sid ?? '',
          'rid':           rid ?? '',
          'Content-Type':  'application/json',
          'Accept':        'application/json',
        },
        timeout: 15_000,
        validateStatus: () => true,
        ...(addr && { localAddress: addr }),
      }
    )
  );

  const s2 = step2.data?.data ?? step2.data;
  if (step2.status >= 400 || !s2?.token) {
    const msg = step2.data?.message ?? step2.data?.fault?.faultstring ?? `Step 2 failed (HTTP ${step2.status})`;
    throw new Error(`Kotak Neo TOTP verification failed: ${msg}`);
  }

  return {
    finalToken:  s2.token,
    sid:         s2.sid ?? sid,
    step1Token,
    consumerKey,
  };
}

// ── getSessionForUser ─────────────────────────────────────────────────────────
async function getSessionForUser(userId, creds) {
  const fp = _credsFingerprint(creds);
  const cached = _sessionCache.get(userId);
  if (cached && Date.now() < cached.expiresAt && cached.credsHash === fp) {
    return { finalToken: cached.finalToken, sid: cached.sid, step1Token: cached.step1Token, consumerKey: cached.consumerKey, localAddress: cached.localAddress };
  }

  const localAddress = await getOutboundIp(userId);
  const session = await withIpFallback(userId, localAddress, (addr) =>
    loginWithCreds(creds, addr)
  );
  const effectiveAddr = await getOutboundIp(userId);

  _sessionCache.set(userId, {
    finalToken:   session.finalToken,
    sid:          session.sid,
    step1Token:   session.step1Token,
    consumerKey:  session.consumerKey,
    credsHash:    fp,
    localAddress: effectiveAddr,
    expiresAt:    Date.now() + SESSION_TTL_MS,
  });

  console.log(`[KotakNeo] ✅ Session created for user ${userId}` +
    (effectiveAddr ? ` outboundIp=${effectiveAddr}` : ''));
  return { ...session, localAddress: effectiveAddr };
}

// ── _mapProduct ───────────────────────────────────────────────────────────────
function _mapProduct(p) {
  const m = { MIS: 'MIS', INTRADAY: 'MIS', CNC: 'CNC', NRML: 'NRML' };
  return m[(p ?? 'MIS').toUpperCase()] ?? 'MIS';
}

function _mapOrderType(t) {
  const m = { LIMIT: 'L', MARKET: 'MKT', SL: 'SL', 'SL-M': 'SL-M' };
  return m[(t ?? 'LIMIT').toUpperCase()] ?? 'L';
}

// ── placeOrderForUser ─────────────────────────────────────────────────────────
async function placeOrderForUser({
  userId, creds, symbol, action, orderType, quantity,
  price = 0, triggerPrice = 0, productType = 'MIS', validity = 'DAY',
}) {
  const sess = await getSessionForUser(userId, creds);

  const body = {
    am:  'N',
    dq:  '0',
    es:  'nse_cm',
    mp:  '0',
    pc:  _mapProduct(productType),
    pf:  'N',
    pr:  String(price ?? 0),
    pt:  _mapOrderType(orderType),
    qt:  String(quantity),
    rt:  validity.toUpperCase(),
    tp:  String(triggerPrice ?? 0),
    ts:  symbol.toUpperCase(),
    tt:  action.toUpperCase() === 'BUY' ? 'B' : 'S',
  };

  const headers = {
    'Authorization': `Bearer ${sess.finalToken}`,
    'Sid':           sess.sid,
    'Auth':          sess.step1Token,
    'neo-fin-key':   sess.consumerKey,
    'Content-Type':  'application/json',
    'Accept':        'application/json',
  };

  const res = await withIpFallback(userId, sess.localAddress, (addr) =>
    axios.post(`${KN_BASE}/placeOrder/1.0/order/v2/place`, body, {
      headers,
      timeout: 15_000,
      validateStatus: () => true,
      ...(addr && { localAddress: addr }),
    })
  );

  const d = res.data?.data ?? res.data;
  if (res.status >= 400 || !d?.nOrdNo) {
    const msg = res.data?.message ?? res.data?.fault?.faultstring ?? JSON.stringify(res.data).slice(0, 200);
    throw new Error(`Kotak Neo order rejected: ${msg}`);
  }

  console.log(`[KotakNeo] ✅ Order placed for user ${userId}: ${action} ${quantity}×${symbol} → orderId=${d.nOrdNo}`);
  return { orderId: String(d.nOrdNo) };
}

// ── getOrderStatus ────────────────────────────────────────────────────────────
async function getOrderStatus(orderId, userId, creds) {
  const sess = await getSessionForUser(userId, creds);
  const headers = {
    'Authorization': `Bearer ${sess.finalToken}`,
    'Sid':           sess.sid,
    'Auth':          sess.step1Token,
    'neo-fin-key':   sess.consumerKey,
    'Accept':        'application/json',
  };

  const res = await withIpFallback(userId, sess.localAddress, (addr) =>
    axios.get(`${KN_BASE}/orderReport/1.0/order/v2/report`, {
      headers,
      timeout: 10_000,
      validateStatus: () => true,
      ...(addr && { localAddress: addr }),
    })
  );

  const orders = res.data?.data ?? [];
  const o = Array.isArray(orders) ? orders.find(x => String(x.nOrdNo) === String(orderId)) : null;
  if (!o) return null;
  const raw = (o.ordSt ?? '').toLowerCase();
  const status = raw.includes('reject') ? 'rejected'
    : raw.includes('complete') || raw.includes('traded') ? 'complete'
    : raw.includes('cancel') ? 'cancelled'
    : 'open';
  return { status, filledQty: Number(o.fldQty ?? 0), avgPrice: Number(o.avgPrc ?? 0), rejectionReason: o.rejRsn ?? null };
}

module.exports = { loginWithCreds, getSessionForUser, invalidateSession, placeOrderForUser, getOrderStatus };
