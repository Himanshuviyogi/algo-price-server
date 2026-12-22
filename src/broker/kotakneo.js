/**
 * kotakneo.js — Kotak Neo broker adapter (new 2025 Trade API)
 * ─────────────────────────────────────────────────────────────
 * Auth flow (2-step):
 *   Step 1 — POST mis.kotaksecurities.com/login/1.0/tradeApiLogin
 *             Body: { mobileNumber, ucc, totp }
 *             Headers: Authorization: <access_token>, neo-fin-key: neotradeapi
 *             Returns: viewToken (token), viewSid (sid)
 *
 *   Step 2 — POST mis.kotaksecurities.com/login/1.0/tradeApiValidate
 *             Body: { mpin }
 *             Headers: Authorization: <access_token>, Auth: <viewToken>, sid: <viewSid>
 *             Returns: tradeToken (token), tradeSid (sid), baseUrl (dynamic per session)
 *
 * Post-login APIs use the dynamic baseUrl returned by Step 2.
 * Orders use application/x-www-form-urlencoded with jData=<JSON string>.
 *
 * Firestore fields: access_token, client_id (UCC), mobile, pin (MPIN), totp_secret
 */

const axios     = require('axios');
const crypto    = require('crypto');
const speakeasy = require('speakeasy');
const qs        = require('querystring');
const { getOutboundIp, withIpFallback } = require('./ipRouter');

const KN_LOGIN_BASE = 'https://mis.kotaksecurities.com';
const NEO_FIN_KEY   = 'neotradeapi';

// ── Session cache ─────────────────────────────────────────────────────────────
const _sessionCache = new Map();
const SESSION_TTL_MS = 90 * 60 * 1000; // 90 minutes

const _credsFingerprint = (c) =>
  crypto.createHash('sha256')
    .update(`${c.accessToken}|${c.ucc}|${c.mobile}|${c.mpin}|${c.totpSecret}`)
    .digest('hex').slice(0, 16);

function invalidateSession(userId) {
  _sessionCache.delete(userId);
}

// ── loginWithCreds ────────────────────────────────────────────────────────────
/**
 * Performs the full 2-step Kotak Neo login.
 *
 * @param {{ accessToken, ucc, mobile, mpin, totpSecret }} creds
 * @param {string|null} localAddress
 * @returns {{ tradeToken, tradeSid, baseUrl, accessToken }}
 */
async function loginWithCreds({ accessToken, ucc, mobile, mpin, totpSecret }, localAddress = null) {
  if (!accessToken || !ucc || !mobile || !mpin || !totpSecret) {
    throw new Error(
      'Kotak Neo credentials incomplete — access_token, client_id (UCC), mobile, pin (MPIN), and totp_secret are required'
    );
  }

  // Normalise mobile: ensure it starts with +91
  const normMobile = mobile.trim().startsWith('+')
    ? mobile.trim()
    : `+91${mobile.trim().replace(/^91/, '')}`;

  const totp = speakeasy.totp({ secret: totpSecret, encoding: 'base32' });

  const axiosOpts = (addr) => addr ? { localAddress: addr } : {};

  // ── Step 1: TOTP login — returns viewToken + viewSid ──────────────────────
  const step1 = await (localAddress
    ? withIpFallback(null, localAddress, (addr) =>
        axios.post(
          `${KN_LOGIN_BASE}/login/1.0/tradeApiLogin`,
          { mobileNumber: normMobile, ucc, totp },
          {
            headers: {
              'Authorization': accessToken,
              'neo-fin-key':   NEO_FIN_KEY,
              'Content-Type':  'application/json',
              'Accept':        'application/json',
            },
            timeout: 15_000,
            validateStatus: () => true,
            ...axiosOpts(addr),
          }
        )
      )
    : axios.post(
        `${KN_LOGIN_BASE}/login/1.0/tradeApiLogin`,
        { mobileNumber: normMobile, ucc, totp },
        {
          headers: {
            'Authorization': accessToken,
            'neo-fin-key':   NEO_FIN_KEY,
            'Content-Type':  'application/json',
            'Accept':        'application/json',
          },
          timeout: 15_000,
          validateStatus: () => true,
        }
      )
  );

  const s1 = step1.data?.data ?? step1.data;
  if (step1.status >= 400 || !s1?.token) {
    const msg = step1.data?.message ?? step1.data?.error ?? `Step 1 failed (HTTP ${step1.status})`;
    throw new Error(`Kotak Neo login step 1 failed: ${msg}`);
  }

  const viewToken = s1.token;
  const viewSid   = s1.sid;

  // ── Step 2: MPIN validate — returns tradeToken + tradeSid + baseUrl ───────
  const step2 = await (localAddress
    ? withIpFallback(null, localAddress, (addr) =>
        axios.post(
          `${KN_LOGIN_BASE}/login/1.0/tradeApiValidate`,
          { mpin },
          {
            headers: {
              'Authorization': accessToken,
              'neo-fin-key':   NEO_FIN_KEY,
              'Auth':          viewToken,
              'sid':           viewSid,
              'Content-Type':  'application/json',
              'Accept':        'application/json',
            },
            timeout: 15_000,
            validateStatus: () => true,
            ...axiosOpts(addr),
          }
        )
      )
    : axios.post(
        `${KN_LOGIN_BASE}/login/1.0/tradeApiValidate`,
        { mpin },
        {
          headers: {
            'Authorization': accessToken,
            'neo-fin-key':   NEO_FIN_KEY,
            'Auth':          viewToken,
            'sid':           viewSid,
            'Content-Type':  'application/json',
            'Accept':        'application/json',
          },
          timeout: 15_000,
          validateStatus: () => true,
        }
      )
  );

  const s2 = step2.data?.data ?? step2.data;
  if (step2.status >= 400 || !s2?.token) {
    const msg = step2.data?.message ?? step2.data?.error ?? `Step 2 failed (HTTP ${step2.status})`;
    throw new Error(`Kotak Neo MPIN validation failed: ${msg}`);
  }

  if (!s2.baseUrl) {
    throw new Error('Kotak Neo login succeeded but no baseUrl returned — cannot place orders');
  }

  return {
    tradeToken:  s2.token,
    tradeSid:    s2.sid,
    baseUrl:     s2.baseUrl.replace(/\/$/, ''), // strip trailing slash
    accessToken,                                // kept for re-login
  };
}

// ── getSessionForUser ─────────────────────────────────────────────────────────
async function getSessionForUser(userId, creds) {
  const fp = _credsFingerprint(creds);
  const cached = _sessionCache.get(userId);
  if (cached && Date.now() < cached.expiresAt && cached.credsHash === fp) {
    return {
      tradeToken:   cached.tradeToken,
      tradeSid:     cached.tradeSid,
      baseUrl:      cached.baseUrl,
      accessToken:  cached.accessToken,
      localAddress: cached.localAddress,
    };
  }

  const localAddress = await getOutboundIp(userId);
  const session = await withIpFallback(userId, localAddress, (addr) =>
    loginWithCreds(creds, addr)
  );
  const effectiveAddr = await getOutboundIp(userId);

  _sessionCache.set(userId, {
    tradeToken:   session.tradeToken,
    tradeSid:     session.tradeSid,
    baseUrl:      session.baseUrl,
    accessToken:  session.accessToken,
    credsHash:    fp,
    localAddress: effectiveAddr,
    expiresAt:    Date.now() + SESSION_TTL_MS,
  });

  console.log(
    `[KotakNeo] ✅ Session created for user ${userId}` +
    (effectiveAddr ? ` outboundIp=${effectiveAddr}` : '') +
    ` baseUrl=${session.baseUrl}`
  );

  return { ...session, localAddress: effectiveAddr };
}

// ── _mapProduct ───────────────────────────────────────────────────────────────
function _mapProduct(p) {
  const m = { MIS: 'MIS', INTRADAY: 'MIS', CNC: 'CNC', NRML: 'NRML', DELIVERY: 'CNC', CARRYFORWARD: 'NRML' };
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

  const jData = JSON.stringify({
    am:  'NO',
    dq:  '0',
    es:  'nse_cm',
    mp:  '0',
    pc:  _mapProduct(productType),
    pf:  'N',
    pr:  String(price ?? 0),
    pt:  _mapOrderType(orderType),
    qt:  String(quantity),
    rt:  (validity ?? 'DAY').toUpperCase(),
    tp:  String(triggerPrice ?? 0),
    ts:  symbol.toUpperCase(),
    tt:  action.toUpperCase() === 'BUY' ? 'B' : 'S',
  });

  const headers = {
    'Auth':          sess.tradeToken,
    'Sid':           sess.tradeSid,
    'neo-fin-key':   NEO_FIN_KEY,
    'Content-Type':  'application/x-www-form-urlencoded',
    'Accept':        'application/json',
  };

  const res = await withIpFallback(userId, sess.localAddress, (addr) =>
    axios.post(
      `${sess.baseUrl}/quick/order/rule/ms/place`,
      qs.stringify({ jData }),
      {
        headers,
        timeout: 15_000,
        validateStatus: () => true,
        ...(addr && { localAddress: addr }),
      }
    )
  );

  const d = res.data?.data ?? res.data;
  if (res.status >= 400 || !d?.nOrdNo) {
    const msg = res.data?.message ?? res.data?.error ?? JSON.stringify(res.data).slice(0, 200);
    throw new Error(`Kotak Neo order rejected: ${msg}`);
  }

  console.log(
    `[KotakNeo] ✅ Order placed for user ${userId}: ` +
    `${action} ${quantity}×${symbol} → orderId=${d.nOrdNo}`
  );
  return { orderId: String(d.nOrdNo) };
}

// ── getOrderStatus ────────────────────────────────────────────────────────────
async function getOrderStatus(orderId, userId, creds) {
  const sess = await getSessionForUser(userId, creds);

  const headers = {
    'Auth':        sess.tradeToken,
    'Sid':         sess.tradeSid,
    'neo-fin-key': NEO_FIN_KEY,
    'Accept':      'application/json',
  };

  const res = await withIpFallback(userId, sess.localAddress, (addr) =>
    axios.get(`${sess.baseUrl}/quick/user/orders`, {
      headers,
      timeout: 10_000,
      validateStatus: () => true,
      ...(addr && { localAddress: addr }),
    })
  );

  const orders = res.data?.data ?? [];
  const o = Array.isArray(orders)
    ? orders.find((x) => String(x.nOrdNo) === String(orderId))
    : null;
  if (!o) return null;

  const raw = (o.ordSt ?? '').toLowerCase();
  const status = raw.includes('reject')                        ? 'rejected'
    : raw.includes('complete') || raw.includes('traded')      ? 'complete'
    : raw.includes('cancel')                                   ? 'cancelled'
    : 'open';

  return {
    status,
    filledQty:        Number(o.fldQty ?? 0),
    avgPrice:         Number(o.avgPrc ?? 0),
    rejectionReason:  o.rejRsn ?? null,
  };
}

module.exports = {
  loginWithCreds,
  getSessionForUser,
  invalidateSession,
  placeOrderForUser,
  getOrderStatus,
};
