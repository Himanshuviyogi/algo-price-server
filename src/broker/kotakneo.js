/**
 * kotakneo.js - Kotak Neo broker adapter (new 2025 Trade API)
 *
 * Auth flow (2-step):
 *   Step 1 - POST mis.kotaksecurities.com/login/1.0/tradeApiLogin
 *             Body: { mobileNumber, ucc, totp }
 *             Headers: Authorization: <access_token>, neo-fin-key: neotradeapi
 *             Returns: viewToken (token), viewSid (sid)
 *
 *   Step 2 - POST mis.kotaksecurities.com/login/1.0/tradeApiValidate
 *             Body: { mpin }
 *             Headers: Authorization: <access_token>, Auth: <viewToken>, sid: <viewSid>
 *             Returns: tradeToken (token), tradeSid (sid), baseUrl (dynamic per session)
 *
 * Post-login APIs use the dynamic baseUrl returned by Step 2.
 * Orders use application/x-www-form-urlencoded with jData=<JSON string>.
 *
 * Firestore fields: access_token, client_id (UCC), mobile, pin (MPIN), totp_secret
 *
 * Symbol format (ts field):
 *   NSE equity  -> SYMBOL-EQ   e.g. SBIN-EQ, RELIANCE-EQ
 *   BSE equity  -> SYMBOL      e.g. SBIN  (no suffix for BSE)
 *   NSE F&O     -> as-is       e.g. NIFTY24DECFUT, SBIN24DEC500CE
 *   MCX         -> as-is       e.g. CRUDEOIL24DECFUT
 */

const axios     = require('axios');
const crypto    = require('crypto');
const speakeasy = require('speakeasy');
const qs        = require('querystring');
const { getOutboundIp, withIpFallback } = require('./ipRouter');

const KN_LOGIN_BASE = 'https://mis.kotaksecurities.com';
const NEO_FIN_KEY   = 'neotradeapi';

// Session cache
const _sessionCache  = new Map();
// Kotak Neo trade tokens have no published expiry but fail after ~3–4 hours.
// Use 3.5 hours so we re-login proactively mid-session rather than waiting
// for a live order to surface a 401.
const SESSION_TTL_MS = 3.5 * 60 * 60 * 1000;

const _credsFingerprint = (c) =>
  crypto.createHash('sha256')
    .update(`${c.accessToken}|${c.ucc}|${c.mobile}|${c.mpin}|${c.totpSecret}`)
    .digest('hex').slice(0, 16);

function invalidateSession(userId) {
  _sessionCache.delete(userId);
}

// ── loginWithCreds ────────────────────────────────────────────────────────────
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

  const ipOpt = (addr) => (addr ? { localAddress: addr } : {});

  // Step 1: TOTP login -> viewToken + viewSid
  const step1Res = await axios.post(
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
      ...ipOpt(localAddress),
    }
  );

  const s1 = step1Res.data?.data ?? step1Res.data;
  if (step1Res.status >= 400 || !s1?.token) {
    const msg = step1Res.data?.message ?? step1Res.data?.error ?? `Step 1 failed (HTTP ${step1Res.status})`;
    throw new Error(`Kotak Neo login step 1 failed: ${msg}`);
  }

  const viewToken = s1.token;
  const viewSid   = s1.sid;

  // Step 2: MPIN validate -> tradeToken + tradeSid + baseUrl
  const step2Res = await axios.post(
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
      ...ipOpt(localAddress),
    }
  );

  const s2 = step2Res.data?.data ?? step2Res.data;
  if (step2Res.status >= 400 || !s2?.token) {
    const msg = step2Res.data?.message ?? step2Res.data?.error ?? `Step 2 failed (HTTP ${step2Res.status})`;
    throw new Error(`Kotak Neo MPIN validation failed: ${msg}`);
  }

  if (!s2.baseUrl) {
    throw new Error('Kotak Neo login succeeded but no baseUrl returned — cannot place orders');
  }

  return {
    tradeToken:  s2.token,
    tradeSid:    s2.sid,
    baseUrl:     s2.baseUrl.replace(/\/$/, ''),
    accessToken,
  };
}

// ── getSessionForUser ─────────────────────────────────────────────────────────
async function getSessionForUser(userId, creds) {
  const fp     = _credsFingerprint(creds);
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
  const session      = await withIpFallback(userId, localAddress, (addr) =>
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
    `[KotakNeo] Session created for user ${userId}` +
    (effectiveAddr ? ` outboundIp=${effectiveAddr}` : '') +
    ` baseUrl=${session.baseUrl}`
  );

  return { ...session, localAddress: effectiveAddr };
}

// ── Mappers ───────────────────────────────────────────────────────────────────

function _mapProduct(p) {
  const m = { MIS: 'MIS', INTRADAY: 'MIS', CNC: 'CNC', NRML: 'NRML', DELIVERY: 'CNC', CARRYFORWARD: 'NRML' };
  return m[(p ?? 'MIS').toUpperCase()] ?? 'MIS';
}

function _mapOrderType(t) {
  const m = { LIMIT: 'L', MARKET: 'MKT', SL: 'SL', 'SL-M': 'SL-M' };
  return m[(t ?? 'LIMIT').toUpperCase()] ?? 'L';
}

// Maps exchange to Kotak Neo's es (exchange segment) code and
// the correct symbol suffix for the ts (trading symbol) field.
//
// NSE equity  -> es=nse_cm,  ts=SYMBOL-EQ  (e.g. SBIN-EQ)
// BSE equity  -> es=bse_cm,  ts=SYMBOL     (no suffix)
// NSE F&O     -> es=nse_fo,  ts=as-is      (e.g. NIFTY24DECFUT)
// BSE F&O     -> es=bse_fo,  ts=as-is
// CDS         -> es=cde_fo,  ts=as-is
// MCX         -> es=mcx_fo,  ts=as-is
function _mapExchange(exchange) {
  switch ((exchange ?? 'NSE').toUpperCase()) {
    case 'NSE': return { es: 'nse_cm', suffix: '-EQ' };
    case 'BSE': return { es: 'bse_cm', suffix: ''    };
    case 'NFO': return { es: 'nse_fo', suffix: ''    };
    case 'BFO': return { es: 'bse_fo', suffix: ''    };
    case 'CDS': return { es: 'cde_fo', suffix: ''    };
    case 'MCX': return { es: 'mcx_fo', suffix: ''    };
    default:    return { es: 'nse_cm', suffix: '-EQ' };
  }
}

// Appends the suffix if not already present. Handles both SBIN and SBIN-EQ input.
function _buildTradingSymbol(symbol, suffix) {
  const s = symbol.toUpperCase();
  if (!suffix) return s;
  return s.endsWith(suffix) ? s : `${s}${suffix}`;
}

// ── placeOrderForUser ─────────────────────────────────────────────────────────
async function placeOrderForUser({
  userId, creds, symbol, exchange, action, orderType, quantity,
  price = 0, triggerPrice = 0, productType = 'MIS', validity = 'DAY',
}) {
  const sess = await getSessionForUser(userId, creds);

  const { es, suffix } = _mapExchange(exchange);
  const ts = _buildTradingSymbol(symbol, suffix);

  const jData = JSON.stringify({
    am: 'NO',
    dq: '0',
    es,
    mp: '0',
    pc: _mapProduct(productType),
    pf: 'N',
    pr: String(price ?? 0),
    pt: _mapOrderType(orderType),
    qt: String(quantity),
    rt: (validity ?? 'DAY').toUpperCase(),
    tp: String(triggerPrice ?? 0),
    ts,
    tt: action.toUpperCase() === 'BUY' ? 'B' : 'S',
  });

  const _buildHeaders = (s) => ({
    'Auth':         s.tradeToken,
    'Sid':          s.tradeSid,
    'neo-fin-key':  NEO_FIN_KEY,
    'Content-Type': 'application/x-www-form-urlencoded',
    'Accept':       'application/json',
  });

  const _doPlace = (s, addr) =>
    axios.post(
      `${s.baseUrl}/quick/order/rule/ms/place`,
      qs.stringify({ jData }),
      {
        headers: _buildHeaders(s),
        timeout: 15_000,
        validateStatus: () => true,
        ...(addr && { localAddress: addr }),
      }
    );

  let res = await withIpFallback(userId, sess.localAddress, (addr) => _doPlace(sess, addr));

  // Kotak Neo returns 401/403 when the trade token has expired mid-session.
  // Re-login once and retry rather than failing the order.
  if (res.status === 401 || res.status === 403 ||
      (res.data?.message ?? '').toLowerCase().includes('token')) {
    console.warn(`[KotakNeo] Token expired for user ${userId} — re-logging in`);
    invalidateSession(userId);
    const sess2 = await getSessionForUser(userId, creds);
    res = await withIpFallback(userId, sess2.localAddress, (addr) => _doPlace(sess2, addr));
  }

  const d = res.data?.data ?? res.data;
  if (res.status >= 400 || !d?.nOrdNo) {
    const msg = res.data?.message ?? res.data?.error ?? JSON.stringify(res.data).slice(0, 200);
    throw new Error(`Kotak Neo order rejected: ${msg}`);
  }

  console.log(`[KotakNeo] Order placed for user ${userId}: ${action} ${quantity}x${symbol} (${ts} on ${es}) -> orderId=${d.nOrdNo}`);
  return { orderId: String(d.nOrdNo) };
}

// ── getOrderStatus ────────────────────────────────────────────────────────────
async function getOrderStatus(orderId, userId, creds) {
  const sess = await getSessionForUser(userId, creds);

  const res = await withIpFallback(userId, sess.localAddress, (addr) =>
    axios.get(`${sess.baseUrl}/quick/user/orders`, {
      headers: {
        'Auth':        sess.tradeToken,
        'Sid':         sess.tradeSid,
        'neo-fin-key': NEO_FIN_KEY,
        'Accept':      'application/json',
      },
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

  const raw    = (o.ordSt ?? '').toLowerCase();
  const status = raw.includes('reject')                     ? 'rejected'
    : raw.includes('complete') || raw.includes('traded')   ? 'complete'
    : raw.includes('cancel')                               ? 'cancelled'
    : 'open';

  return {
    status,
    filledQty:       Number(o.fldQty ?? 0),
    avgPrice:        Number(o.avgPrc ?? 0),
    rejectionReason: o.rejRsn ?? null,
  };
}

module.exports = { loginWithCreds, getSessionForUser, invalidateSession, placeOrderForUser, getOrderStatus };
