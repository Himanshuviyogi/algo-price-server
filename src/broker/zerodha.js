/**
 * zerodha.js — Zerodha Kite Connect broker adapter
 * ──────────────────────────────────────────────────
 * Auth: OAuth 2.0 — user logs in via WebView, your server exchanges
 *   request_token → access_token. Token expires at 06:00 AM IST daily.
 *
 * Token exchange (server-side):
 *   POST https://api.kite.trade/session/token
 *   Body: api_key, request_token, checksum = sha256(api_key + request_token + api_secret)
 *
 * Order placement:
 *   POST https://api.kite.trade/orders/{variety}
 *   Header: Authorization: token {api_key}:{access_token}
 *
 * Firestore fields: api_key, api_secret, access_token, token_expires_at
 */

const axios  = require('axios');
const crypto = require('crypto');
const dns    = require('dns');
const https  = require('https');
const { getProxyAgent, getEgressIp, withProxyFallback } = require('./ipRouter');

// ── IPv6-first direct agent ───────────────────────────────────────────────────
// api.kite.trade is behind Cloudflare, which blocks many datacenter IPv4
// egress ranges while leaving the same network's IPv6 egress unblocked.
// Node otherwise picks whatever the resolver returns first, so on an
// IPv4-only route every Kite call leaves via the blocked IPv4 address.
// This agent resolves AAAA first and falls back to A when IPv6 is absent,
// so Zerodha calls prefer the (working) IPv6 egress whenever it exists.
// Scoped to Zerodha ONLY — Angel One order IPs are user-whitelisted and
// must not silently change egress family.
const _lookupV6First = (hostname, options, callback) => {
  dns.lookup(hostname, { family: 6 }, (err6, address6, family6) => {
    if (!err6 && address6) return callback(null, address6, family6);
    dns.lookup(hostname, options, callback);
  });
};

const _v6FirstAgent = new https.Agent({ keepAlive: true, lookup: _lookupV6First });

/** Resolve the agent for a Kite call: user proxy if set, else IPv6-first direct. */
const _kiteAgent = (proxyAgent) => proxyAgent ?? _v6FirstAgent;

// ── Cloudflare block detection ────────────────────────────────────────────────
// A Cloudflare/WAF IP block returns HTTP 403 with an HTML body and a cf-ray
// header — NOT Zerodha's JSON TokenException shape. Distinguishing the two
// stops us telling users to "log in again" when their server IP is blocked.
function _isIpBlocked(res) {
  if (!res) return false;
  const htmlBody =
    typeof res.data === 'string' ||
    (res.headers?.['content-type'] ?? '').includes('text/html');
  const cfRay = !!res.headers?.['cf-ray'];
  return res.status === 403 && (htmlBody || cfRay);
}

function _blockedMessage(res) {
  const raw = typeof res.data === 'string' ? res.data.slice(0, 200) : '';
  return (
    'Zerodha (Cloudflare) is blocking this server\'s IPv4 address. ' +
    'Fix: enable IPv6 egress on the server, or assign this user a proxy ' +
    'whose exit IP is not blocked, in the admin IP pool.' +
    (raw ? ` (cf body: "${raw}")` : '')
  );
}

const KITE_BASE   = 'https://api.kite.trade';
const LOGIN_URL   = 'https://kite.zerodha.com/connect/login';
const IST_OFFSET  = 5.5 * 60 * 60 * 1000;

// ── Session cache ─────────────────────────────────────────────────────────────
const _sessionCache = new Map();

const _credsFingerprint = (c) =>
  crypto.createHash('sha256')
    .update(`${c.apiKey}|${c.accessToken}`)
    .digest('hex').slice(0, 16);

function invalidateSession(userId) {
  _sessionCache.delete(userId);
}

// ── _tokenExpiresAt ───────────────────────────────────────────────────────────
// Token expires at 06:00 AM IST the next calendar day.
function _tokenExpiresAt() {
  const istNow = new Date(Date.now() + IST_OFFSET);
  const target = new Date(istNow);
  target.setUTCHours(0, 30, 0, 0); // 06:00 IST = 00:30 UTC
  if (istNow.getTime() >= target.getTime()) {
    target.setUTCDate(target.getUTCDate() + 1);
  }
  return target.getTime();
}

// ── exchangeToken ─────────────────────────────────────────────────────────────
/**
 * Exchange a request_token for an access_token.
 * Called by the OAuth callback endpoint in server.js.
 */
async function exchangeToken({ apiKey, apiSecret, requestToken }, userId = null) {
  if (!apiKey || !apiSecret || !requestToken) {
    throw new Error('Zerodha: apiKey, apiSecret and requestToken are required');
  }

  const checksum = crypto.createHash('sha256')
    .update(apiKey + requestToken + apiSecret)
    .digest('hex');

  const params = new URLSearchParams({ api_key: apiKey, request_token: requestToken, checksum });
  const agent  = userId ? await getProxyAgent(userId, null) : null;

  const res = await withProxyFallback(userId, agent, (ag) =>
    axios.post(`${KITE_BASE}/session/token`, params.toString(), {
      headers: {
        'X-Kite-Version': '3',
        'Content-Type':   'application/x-www-form-urlencoded',
        'Accept':         'application/json',
      },
      timeout: 15_000,
      validateStatus: () => true,
      httpsAgent: _kiteAgent(ag),
    })
  );

  if (_isIpBlocked(res)) {
    throw new Error(_blockedMessage(res));
  }

  const d = res.data?.data ?? res.data;
  if (res.status >= 400 || !d?.access_token) {
    const msg = res.data?.message ?? res.data?.error ?? `HTTP ${res.status}`;
    throw new Error(`Zerodha token exchange failed: ${msg}`);
  }

  return { accessToken: d.access_token, userId: d.user_id ?? null };
}

// ── buildLoginUrl ─────────────────────────────────────────────────────────────
/**
 * Build the Zerodha OAuth login URL the user opens in WebView.
 * state encodes the Firebase UID so the callback knows which user to update.
 *
 * redirect_uri is always http://localhost/oauth/callback/zerodha — the WebView
 * intercepts this navigation before any real network request is made.
 * This exact URL must be registered in the Kite Connect developer portal.
 */
function buildLoginUrl({ apiKey, uid }) {
  const params = new URLSearchParams({
    api_key:      apiKey,
    v:            '3',
    state:        uid,
    redirect_uri: 'http://localhost/oauth/callback/zerodha',
  });
  return `${LOGIN_URL}?${params.toString()}`;
}

// ── getSessionForUser ─────────────────────────────────────────────────────────
async function getSessionForUser(userId, creds) {
  if (!creds.accessToken) {
    throw new Error('Zerodha access token not set — user needs to log in via the app first');
  }

  // Check token expiry (stored in Firestore as token_expires_at ms epoch)
  const expiresAt = creds.tokenExpiresAt ?? 0;
  if (Date.now() >= expiresAt) {
    throw new Error('Zerodha access token expired — user needs to log in again via the app');
  }

  const fp = _credsFingerprint(creds);
  const cached = _sessionCache.get(userId);

  // Resolve proxy first — include in fingerprint so IP changes bust cache
  const agent    = await getProxyAgent(userId, null);
  const egressIp = await getEgressIp(userId, null);

  if (cached && Date.now() < cached.expiresAt && cached.credsHash === fp) {
    return { accessToken: cached.accessToken, apiKey: cached.apiKey, agent: cached.agent, egressIp: cached.egressIp };
  }

  _sessionCache.set(userId, {
    accessToken: creds.accessToken,
    apiKey:      creds.apiKey,
    credsHash:   fp,
    agent,
    egressIp,
    expiresAt:   expiresAt,
  });

  return { accessToken: creds.accessToken, apiKey: creds.apiKey, agent, egressIp };
}

// ── _authHeader ───────────────────────────────────────────────────────────────
function _authHeader(apiKey, accessToken) {
  return `token ${apiKey}:${accessToken}`;
}

// ── _mapProduct ───────────────────────────────────────────────────────────────
function _mapProduct(p) {
  const m = { MIS: 'MIS', INTRADAY: 'MIS', CNC: 'CNC', NRML: 'NRML' };
  return m[(p ?? 'MIS').toUpperCase()] ?? 'MIS';
}

function _mapOrderType(t) {
  const m = { LIMIT: 'LIMIT', MARKET: 'MARKET', SL: 'SL', 'SL-M': 'SL-M' };
  return m[(t ?? 'LIMIT').toUpperCase()] ?? 'LIMIT';
}

// ── placeOrderForUser ─────────────────────────────────────────────────────────
async function placeOrderForUser({
  userId, creds, symbol, action, orderType, quantity,
  price = 0, triggerPrice = 0, productType = 'MIS', validity = 'DAY',
}) {
  const sess = await getSessionForUser(userId, creds);

  const mappedOrderType = _mapOrderType(orderType);

  // For MARKET orders Zerodha requires price=0. Guard against a stale
  // limit price being passed in — it would land below circuit and reject.
  const effectivePrice = mappedOrderType === 'MARKET' ? 0 : (price ?? 0);

  const params = new URLSearchParams({
    tradingsymbol:    symbol.toUpperCase(),
    exchange:         'NSE',
    transaction_type: action.toUpperCase(),
    order_type:       mappedOrderType,
    product:          _mapProduct(productType),
    quantity:         String(quantity),
    price:            String(effectivePrice),
    trigger_price:    String(triggerPrice ?? 0),
    validity:         validity.toUpperCase(),
  });

  const res = await withProxyFallback(userId, sess.agent, (ag) =>
    axios.post(`${KITE_BASE}/orders/regular`, params.toString(), {
      headers: {
        'X-Kite-Version': '3',
        'Authorization':  _authHeader(sess.apiKey, sess.accessToken),
        'Content-Type':   'application/x-www-form-urlencoded',
        'Accept':         'application/json',
      },
      timeout: 15_000,
      validateStatus: () => true,
      httpsAgent: _kiteAgent(ag),
    })
  );

  if (_isIpBlocked(res)) {
    throw new Error(_blockedMessage(res));
  }

  const d = res.data;
  if (res.status >= 400 || d?.status !== 'success' || !d?.data?.order_id) {
    // Token expired — genuine Zerodha JSON TokenException (not a Cloudflare 403)
    if ((res.status === 403 || res.status === 401) && d?.error_type === 'TokenException') {
      invalidateSession(userId);
      throw new Error('Zerodha session expired — please log in again from the app');
    }
    // Extract the most descriptive message Zerodha provides.
    // Kite API returns: { status, message, error_type, data }
    // message is usually the human-readable reason (e.g. "Insufficient funds",
    // "Your order price is outside the circuit limit range").
    const msg =
      d?.message ??
      d?.error_type ??
      (d ? JSON.stringify(d).slice(0, 300) : `HTTP ${res.status}`);
    throw new Error(`Zerodha order rejected: ${msg}`);
  }

  const orderId = String(d.data.order_id);
  console.log(`[Zerodha] ✅ Order placed for user ${userId}: ${action} ${quantity}×${symbol} → orderId=${orderId}`);
  return { orderId };
}

// ── getOrderStatus ────────────────────────────────────────────────────────────
async function getOrderStatus(orderId, userId, creds) {
  const sess = await getSessionForUser(userId, creds);

  const res = await withProxyFallback(userId, sess.agent, (ag) =>
    axios.get(`${KITE_BASE}/orders/${orderId}`, {
      headers: {
        'X-Kite-Version': '3',
        'Authorization':  _authHeader(sess.apiKey, sess.accessToken),
        'Accept':         'application/json',
      },
      timeout: 10_000,
      validateStatus: () => true,
      httpsAgent: _kiteAgent(ag),
    })
  );

  if (_isIpBlocked(res)) {
    throw new Error(_blockedMessage(res));
  }

  const orders = res.data?.data ?? [];
  const o = Array.isArray(orders) ? orders[orders.length - 1] : orders;
  if (!o) return null;

  const raw = (o.status ?? '').toLowerCase();
  const status = raw.includes('reject') ? 'rejected'
    : raw === 'complete' ? 'complete'
    : raw.includes('cancel') ? 'cancelled'
    : 'open';

  return {
    status,
    filledQty:       o.filled_quantity  ?? 0,
    avgPrice:        o.average_price    ?? 0,
    rejectionReason: o.status_message   ?? null,
  };
}

module.exports = {
  buildLoginUrl,
  exchangeToken,
  getSessionForUser,
  invalidateSession,
  placeOrderForUser,
  getOrderStatus,
  _tokenExpiresAt,
};
