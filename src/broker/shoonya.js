/**
 * shoonya.js — Shoonya (Finvasia) broker adapter
 * ─────────────────────────────────────────────────
 * Auth: OAuth 2.0 (new API — TOTP direct login no longer supported)
 *
 * Flow:
 *   1. User opens: https://api.shoonya.com/OAuthlogin/authorize/oauth?client_id=<app_key>&state=<uid>
 *   2. Shoonya redirects to registered redirect_uri with ?code=<auth_code>&state=<uid>
 *   3. Server exchanges: POST /NorenWClientAPI/GenAcsTok
 *      jData = { code: auth_code, checksum: SHA256(app_key + secret_code + auth_code) }
 *   4. Store susertoken for all subsequent requests
 *
 * Subsequent requests:
 *   POST with jData=<json>&jKey=NORENAPI  (unchanged from old API)
 *   susertoken included in jData payload
 *
 * Firestore fields: app_key, secret_code, user_id, susertoken, token_expires_at
 */

const axios  = require('axios');
const crypto = require('crypto');
const { getProxyAgent, getEgressIp, withProxyFallback } = require('./ipRouter');

const SH_BASE     = 'https://api.shoonya.com/NorenWClientAPI';
const SH_ORDER    = `${SH_BASE}/PlaceOrder`;
const SH_HIST     = `${SH_BASE}/SingleOrdHist`;
const OAUTH_URL   = 'https://api.shoonya.com/OAuthlogin/authorize/oauth';

// Token valid 24 hours from issue
const TOKEN_TTL_MS = 24 * 60 * 60 * 1000;

// ── Session cache ─────────────────────────────────────────────────────────────
const _sessionCache = new Map();

const _fp = (c) =>
  crypto.createHash('sha256')
    .update(`${c.appKey}|${c.susertoken}`)
    .digest('hex').slice(0, 16);

function invalidateSession(userId) { _sessionCache.delete(userId); }

// All Shoonya endpoints use Content-Type: text/plain with raw jData=<json>
// Auth token goes in Authorization: Bearer header (new OAuth API)
function _jbody(obj) {
  return `jData=${JSON.stringify(obj)}`;
}

function _authHeaders(susertoken) {
  return {
    'Content-Type':  'text/plain',
    'Accept':        'application/json',
    'Authorization': `Bearer ${susertoken}`,
  };
}

function _tokenExpiresAt() {
  return Date.now() + TOKEN_TTL_MS;
}

// ── buildLoginUrl ─────────────────────────────────────────────────────────────
// Shoonya's authorize endpoint takes ONLY client_id — there is no redirect_uri
// and no state parameter (see /api-documentation/manual-authentication-oauth).
// After the user logs in, Shoonya redirects to the redirect URL registered
// against their Client ID with ?code=<auth_code> appended. The WebView in the
// app intercepts that redirect before any request is made; the server callback
// route /oauth/callback/shoonya exists as the registered-URL fallback.
function buildLoginUrl({ appKey, uid }) {
  void uid; // accepted for signature parity with the other broker adapters
  return `${OAUTH_URL}?client_id=${encodeURIComponent(appKey)}`;
}

// ── exchangeToken ─────────────────────────────────────────────────────────────
// POST /NorenWClientAPI/GenAcsTok — must egress from the IP whitelisted against
// the user's Client ID, so this runs through their assigned proxy when present.
async function exchangeToken({ appKey, secretCode, authCode }, userId = null, agent = null) {
  if (!appKey || !secretCode || !authCode) {
    throw new Error('Shoonya: appKey, secretCode and authCode are required');
  }

  const checksum = crypto.createHash('sha256')
    .update(appKey + secretCode + authCode)
    .digest('hex');

  const proxyAgent = agent ?? (userId ? await getProxyAgent(userId, null) : null);
  const res = await withProxyFallback(userId, proxyAgent, (ag) =>
    axios.post(
      `${SH_BASE}/GenAcsTok`,
      `jData=${JSON.stringify({ code: authCode, checksum })}`,
      {
        headers: { 'Content-Type': 'text/plain', 'Accept': 'application/json' },
        timeout: 15_000,
        validateStatus: () => true,
        ...(ag && { httpsAgent: ag }),
      }
    )
  );

  const d = res.data;
  if (res.status >= 400 || d?.stat !== 'Ok' || !d?.susertoken) {
    const msg = d?.emsg ?? (d ? JSON.stringify(d).slice(0, 200) : `HTTP ${res.status}`);
    throw new Error(`Shoonya token exchange failed: ${msg}`);
  }

  return { susertoken: d.susertoken, userId: d.uid ?? d.actid ?? null };
}

// ── getSessionForUser ─────────────────────────────────────────────────────────
async function getSessionForUser(userId, creds) {
  if (!creds.susertoken) {
    throw new Error('Shoonya access token not set — user needs to log in via the app first');
  }

  const expiresAt = creds.tokenExpiresAt ?? 0;
  if (Date.now() >= expiresAt) {
    throw new Error('Shoonya access token expired — user needs to log in again via the app');
  }

  const fp     = _fp(creds);
  const cached = _sessionCache.get(userId);
  if (cached && Date.now() < cached.expiresAt && cached.fp === fp) {
    return { susertoken: cached.susertoken, userId: cached.userId, agent: cached.agent, egressIp: cached.egressIp };
  }

  const agent    = await getProxyAgent(userId, null);
  const egressIp = await getEgressIp(userId, null);

  _sessionCache.set(userId, {
    susertoken: creds.susertoken,
    userId:     creds.userId,
    fp,
    agent,
    egressIp,
    expiresAt:  creds.tokenExpiresAt,
  });

  return { susertoken: creds.susertoken, userId: creds.userId, agent, egressIp };
}

// ── _mapProduct ───────────────────────────────────────────────────────────────
function _mapProduct(p) {
  const m = { MIS: 'I', INTRADAY: 'I', CNC: 'C', DELIVERY: 'C', NRML: 'M', CARRYFORWARD: 'M' };
  return m[(p ?? 'MIS').toUpperCase()] ?? 'I';
}

function _mapOrderType(t) {
  const m = { LIMIT: 'LMT', MARKET: 'LMT', SL: 'SL-LMT', 'SL-M': 'SL-LMT' };
  return m[(t ?? 'LIMIT').toUpperCase()] ?? 'LMT';
}

// ── placeOrderForUser ─────────────────────────────────────────────────────────
async function placeOrderForUser({
  userId, creds, symbol, action, orderType, quantity,
  price = 0, triggerPrice = 0, productType = 'MIS', validity = 'DAY',
}) {
  const sess = await getSessionForUser(userId, creds);

  // Shoonya NSE equity symbols require '-EQ' suffix (e.g. SBIN → SBIN-EQ)
  const sym = symbol.toUpperCase();
  const tsym = sym.includes('-') ? sym : `${sym}-EQ`;

  const orderPayload = {
    uid:      creds.userId,
    actid:    creds.userId,
    exch:     'NSE',
    tsym,
    qty:      String(quantity),
    prc:      String(price ?? 0),
    trgprc:   String(triggerPrice ?? 0),
    dscqty:   '0',
    prd:      _mapProduct(productType),
    trantype: action.toUpperCase() === 'BUY' ? 'B' : 'S',
    prctyp:   _mapOrderType(orderType),  // prctyp not prctype
    ret:      validity.toUpperCase(),
    remarks:  'stockara',
    ordersource: 'API',
  };

  const res = await withProxyFallback(userId, sess.agent, (ag) =>
    axios.post(SH_ORDER, _jbody(orderPayload), {
      headers: _authHeaders(sess.susertoken),
      timeout: 15_000,
      validateStatus: () => true,
      ...(ag && { httpsAgent: ag }),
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

  const payload = { uid: creds.userId, norenordno: String(orderId) };

  const res = await withProxyFallback(userId, sess.agent, (ag) =>
    axios.post(SH_HIST, _jbody(payload), {
      headers: _authHeaders(sess.susertoken),
      timeout: 10_000,
      validateStatus: () => true,
      ...(ag && { httpsAgent: ag }),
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
  return {
    status,
    filledQty:       Number(o.fillshares ?? 0),
    avgPrice:        Number(o.avgprc ?? 0),
    rejectionReason: o.rejreason ?? null,
  };
}

module.exports = { buildLoginUrl, exchangeToken, getSessionForUser, invalidateSession, placeOrderForUser, getOrderStatus };
