/**
 * shoonya.js — Shoonya (Finvasia) broker adapter
 * ─────────────────────────────────────────────────
 * Auth: OAuth 2.0 (TOTP direct login no longer supported)
 *
 * Flow:
 *   1. User opens: https://<domain>/OAuthlogin/authorize/oauth?client_id=<app_key>
 *      domain = api.shoonya.com  (IPv4 egress)
 *      domain = trade.shoonya.com (IPv6 egress)
 *   2. Shoonya redirects to the registered redirect URL with ?code=<auth_code>
 *   3. Server exchanges: POST /NorenWClientAPI/GenAcsTok
 *      jData = { code: auth_code, checksum: SHA256(app_key + secret_code + auth_code) }
 *   4. Store susertoken for all subsequent requests
 *
 * ⚠️  Shoonya routes ALL calls (login, GenAcsTok, orders) through a DIFFERENT
 *     domain depending on the IP version the user whitelisted:
 *       IPv4 → api.shoonya.com
 *       IPv6 → trade.shoonya.com
 *     Using the wrong domain with a whitelisted IPv6 address returns INVALID_IP.
 *
 * Firestore fields: app_key, secret_code, user_id, susertoken,
 *                   token_expires_at, ip_version ('ipv4' | 'ipv6')
 */

const axios  = require('axios');
const crypto = require('crypto');
const { getProxyAgent, getEgressIp, withProxyFallback, resolveHostForProxy } = require('./ipRouter');

// ── Domain selection ──────────────────────────────────────────────────────────
// Shoonya uses api.shoonya.com for IPv4 clients and trade.shoonya.com for
// IPv6 clients. The choice is locked to the IP version the user registered.
const SH_DOMAIN_V4  = 'api.shoonya.com';
const SH_DOMAIN_V6  = 'trade.shoonya.com';

function _domain(ipVersion) {
  return (ipVersion === 'ipv6') ? SH_DOMAIN_V6 : SH_DOMAIN_V4;
}

function _base(ipVersion) {
  return `https://${_domain(ipVersion)}/NorenWClientAPI`;
}

function _oauthUrl(ipVersion) {
  return `https://${_domain(ipVersion)}/OAuthlogin/authorize/oauth`;
}

// Detect IPv6 from egress IP string (contains ':')
function _detectIpVersion(egressIp) {
  return String(egressIp ?? '').includes(':') ? 'ipv6' : 'ipv4';
}

// Token valid 24 hours from issue
const TOKEN_TTL_MS = 24 * 60 * 60 * 1000;

// ── Session cache ─────────────────────────────────────────────────────────────
const _sessionCache = new Map();

const _fp = (c) =>
  crypto.createHash('sha256')
    .update(`${c.appKey}|${c.susertoken}`)
    .digest('hex').slice(0, 16);

function invalidateSession(userId) { _sessionCache.delete(userId); }

// All Shoonya endpoints: Content-Type text/plain, jData=<json> body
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
// Shoonya's authorize endpoint takes only client_id — no redirect_uri or state.
// The domain must match the IP version the user registered.
function buildLoginUrl({ appKey, uid, ipVersion = 'ipv4' }) {
  void uid;
  return `${_oauthUrl(ipVersion)}?client_id=${encodeURIComponent(appKey)}`;
}

// ── exchangeToken ─────────────────────────────────────────────────────────────
// POST /NorenWClientAPI/GenAcsTok — must egress from the whitelisted IP.
// Uses the correct domain for the user's IP version; resolves to AAAA when IPv6.
async function exchangeToken({ appKey, secretCode, authCode, ipVersion = 'ipv4' }, userId = null, agent = null) {
  if (!appKey || !secretCode || !authCode) {
    throw new Error('Shoonya: appKey, secretCode and authCode are required');
  }

  const checksum = crypto.createHash('sha256')
    .update(appKey + secretCode + authCode)
    .digest('hex');

  const proxyAgent = agent ?? (userId ? await getProxyAgent(userId, null) : null);
  const egressIp   = userId ? await getEgressIp(userId, null) : null;
  const version    = ipVersion || _detectIpVersion(egressIp);
  const hostname   = _domain(version);

  // For IPv6 egress, resolve the hostname to its AAAA record so the proxy
  // sends a literal IPv6 address in the CONNECT tunnel — hostname alone
  // may resolve to an A record the IPv6-only proxy cannot reach.
  const ipv6Base = (version === 'ipv6')
    ? await resolveHostForProxy(hostname, egressIp)
    : null;
  const url = ipv6Base
    ? `${ipv6Base}/NorenWClientAPI/GenAcsTok`
    : `${_base(version)}/GenAcsTok`;

  console.log(`[Shoonya] exchangeToken → ${url} (ipVersion=${version} egress=${egressIp ?? 'direct'})`);

  const res = await withProxyFallback(userId, proxyAgent, (ag) =>
    axios.post(
      url,
      `jData=${JSON.stringify({ code: authCode, checksum })}`,
      {
        headers: {
          'Content-Type': 'text/plain',
          'Accept':       'application/json',
          // When hitting a literal IP the proxy needs the real hostname for SNI
          ...(ipv6Base ? { 'Host': hostname } : {}),
        },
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

  return { susertoken: d.susertoken, userId: d.uid ?? d.actid ?? null, ipVersion: version };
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
    return { susertoken: cached.susertoken, userId: cached.userId, agent: cached.agent, egressIp: cached.egressIp, ipVersion: cached.ipVersion };
  }

  const agent    = await getProxyAgent(userId, null);
  const egressIp = await getEgressIp(userId, null);
  const ipVersion = creds.ipVersion || _detectIpVersion(egressIp);

  _sessionCache.set(userId, {
    susertoken: creds.susertoken,
    userId:     creds.userId,
    fp,
    agent,
    egressIp,
    ipVersion,
    expiresAt:  creds.tokenExpiresAt,
  });

  return { susertoken: creds.susertoken, userId: creds.userId, agent, egressIp, ipVersion };
}

// ── _shoonyaPost ──────────────────────────────────────────────────────────────
// Central axios POST helper — resolves to IPv6 URL when needed and sets the
// Host header for SNI, identical to the pattern used in dhan.js / upstox.js.
async function _shoonyaPost(path, body, susertoken, sess) {
  const { agent, egressIp, ipVersion } = sess;
  const hostname = _domain(ipVersion);
  const ipv6Base = (ipVersion === 'ipv6')
    ? await resolveHostForProxy(hostname, egressIp)
    : null;
  const url = ipv6Base ? `${ipv6Base}${path}` : `https://${hostname}${path}`;

  return withProxyFallback(sess.userId ?? 'unknown', agent, (ag) =>
    axios.post(url, body, {
      headers: {
        ..._authHeaders(susertoken),
        ...(ipv6Base ? { 'Host': hostname } : {}),
      },
      timeout: 15_000,
      validateStatus: () => true,
      ...(ag && { httpsAgent: ag }),
    })
  );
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
  const sym  = symbol.toUpperCase();
  const tsym = sym.includes('-') ? sym : `${sym}-EQ`;

  const orderPayload = {
    uid:         creds.userId,
    actid:       creds.userId,
    exch:        'NSE',
    tsym,
    qty:         String(quantity),
    prc:         String(price ?? 0),
    trgprc:      String(triggerPrice ?? 0),
    dscqty:      '0',
    prd:         _mapProduct(productType),
    trantype:    action.toUpperCase() === 'BUY' ? 'B' : 'S',
    prctyp:      _mapOrderType(orderType),
    ret:         validity.toUpperCase(),
    remarks:     'stockara',
    ordersource: 'API',
  };

  const res = await _shoonyaPost('/NorenWClientAPI/PlaceOrder', _jbody(orderPayload), sess.susertoken, sess);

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
  const res = await _shoonyaPost('/NorenWClientAPI/SingleOrdHist', _jbody(payload), sess.susertoken, sess);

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
