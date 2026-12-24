/**
 * aliceblue.js — Alice Blue broker adapter
 * ──────────────────────────────────────────
 * Auth: OAuth / redirect-based session (new a3 API)
 *
 * Login flow (new API, as of 2024):
 *   1. Redirect user to: https://ant.aliceblueonline.com/?appcode=<APP_CODE>
 *   2. User logs in; Alice Blue redirects to your registered redirect URL with:
 *        ?authCode=<auth_code>&userId=<user_id>
 *   3. Build checkSum = SHA-256(userId + authCode + apiSecret)
 *   4. POST https://a3.aliceblueonline.com/open-api/od/v1/vendor/getUserDetails
 *        { checkSum }
 *   5. Response: { stat: "Ok", clientId, userSession }
 *
 * Firestore fields: app_code, api_secret, user_session, user_id, client_id
 */

const axios  = require('axios');
const crypto = require('crypto');
const { getOutboundIp, withIpFallback } = require('./ipRouter');

const AB_BASE_NEW = 'https://a3.aliceblueonline.com/open-api/od/v1';
const ANT_LOGIN   = 'https://ant.aliceblueonline.com';

// ── Session cache ─────────────────────────────────────────────────────────────
const _sessionCache = new Map();
const SESSION_TTL_MS = 60 * 60 * 1000; // 1 hour

function invalidateSession(userId) {
  _sessionCache.delete(userId);
}

function _sha256(str) {
  return crypto.createHash('sha256').update(str).digest('hex');
}

// ── buildLoginUrl ─────────────────────────────────────────────────────────────
// Returns the URL the user must be directed to for OAuth login.
// appCode  — the App Code from Alice Blue developer portal
// uid      — your platform's user ID (passed back via state param)
// redirectUri — your registered redirect URL
function buildLoginUrl({ appCode, uid, redirectUri }) {
  if (!appCode) throw new Error('appCode is required to build Alice Blue login URL');
  // Alice Blue uses ?appcode= and their OAuth server carries the state through
  // the userId param in the callback. We embed uid in the redirect URI as a
  // query param so the callback handler can retrieve it.
  const redirect = new URL(redirectUri);
  redirect.searchParams.set('uid', uid);
  return `${ANT_LOGIN}/?appcode=${encodeURIComponent(appCode)}&redirect_uri=${encodeURIComponent(redirect.toString())}`;
}

// ── exchangeToken ─────────────────────────────────────────────────────────────
// Exchanges the authCode + userId from the OAuth callback for a userSession.
// authCode   — from ?authCode= in the callback URL
// userId     — from ?userId= in the callback URL (Alice Blue's client ID)
// apiSecret  — the app's API secret from the developer portal
async function exchangeToken({ authCode, userId, apiSecret }) {
  if (!authCode || !userId || !apiSecret) {
    throw new Error('authCode, userId, and apiSecret are all required');
  }

  const checkSum = _sha256(userId + authCode + apiSecret);
  console.log(`[AliceBlue] exchangeToken — userId=${userId}, checkSum=${checkSum.slice(0, 8)}...`);

  const res = await axios.post(
    `${AB_BASE_NEW}/vendor/getUserDetails`,
    { checkSum },
    {
      headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
      timeout: 15_000,
      validateStatus: () => true,
    }
  );

  const d = res.data;
  console.log('[AliceBlue] getUserDetails response:', JSON.stringify(d));

  if (res.status >= 400 || d?.stat !== 'Ok' || !d?.userSession) {
    const msg = d?.emsg ?? d?.message
      ?? (d?.stat ? `stat=${d.stat}` : null)
      ?? JSON.stringify(d).slice(0, 300);
    throw new Error(`Alice Blue token exchange failed: ${msg}`);
  }

  return { userSession: d.userSession, clientId: d.clientId ?? userId };
}

// ── _tokenExpiresAt ───────────────────────────────────────────────────────────
// Alice Blue sessions are valid until the user logs out of their trading
// account — there's no documented fixed expiry. We cache for 24 hours.
function _tokenExpiresAt() {
  return new Date(Date.now() + 24 * 60 * 60 * 1000);
}

// ── getSessionForUser ─────────────────────────────────────────────────────────
// Returns a cached session if still valid, else throws — caller must re-run
// the OAuth flow to get a fresh token.
async function getSessionForUser(userId, creds) {
  const cached = _sessionCache.get(userId);
  if (cached && Date.now() < cached.expiresAt) {
    return { userSession: cached.userSession, clientId: cached.clientId, localAddress: cached.localAddress };
  }

  // No cached session — use the userSession stored in Firestore (passed as creds)
  if (!creds?.userSession) {
    throw new Error('Alice Blue session expired — please reconnect your broker in the app');
  }

  const localAddress = await getOutboundIp(userId);

  _sessionCache.set(userId, {
    userSession:  creds.userSession,
    clientId:     creds.clientId ?? '',
    localAddress: localAddress,
    expiresAt:    Date.now() + SESSION_TTL_MS,
  });

  console.log(`[AliceBlue] ✅ Session loaded for user ${userId} — client ${creds.clientId}` +
    (localAddress ? ` outboundIp=${localAddress}` : ''));
  return { userSession: creds.userSession, clientId: creds.clientId ?? '', localAddress };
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
    axios.post(
      `https://ant.aliceblueonline.com/rest/AliceBlueAPIService/api/placeOrder/executePlaceOrder`,
      orderBody,
      {
        headers: {
          'Authorization': `Bearer ${sess.userSession}`,
          'Content-Type':  'application/json',
          'Accept':        'application/json',
        },
        timeout: 15_000,
        validateStatus: () => true,
        ...(addr && { localAddress: addr }),
      }
    )
  );

  const d = Array.isArray(res.data) ? res.data[0] : res.data;
  if (res.status >= 400 || d?.stat !== 'Ok' || !d?.NOrdNo) {
    const msg = d?.emsg ?? d?.message ?? JSON.stringify(res.data).slice(0, 200);
    // Session expired — invalidate cache so the next attempt loads the latest
    // userSession from Firestore (user may have reconnected via the app).
    if (res.status === 401 || res.status === 403 ||
        (msg ?? '').toLowerCase().includes('session') ||
        (msg ?? '').toLowerCase().includes('token')) {
      invalidateSession(userId);
      throw new Error('Alice Blue session expired — please reconnect your broker in the app');
    }
    throw new Error(`Alice Blue order rejected: ${msg}`);
  }

  console.log(`[AliceBlue] ✅ Order placed for user ${userId}: ${action} ${quantity}×${symbol} → orderId=${d.NOrdNo}`);
  return { orderId: String(d.NOrdNo) };
}

// ── getOrderStatus ────────────────────────────────────────────────────────────
async function getOrderStatus(orderId, userId, creds) {
  const sess = await getSessionForUser(userId, creds);

  const res = await withIpFallback(userId, sess.localAddress, (addr) =>
    axios.post(
      `https://ant.aliceblueonline.com/rest/AliceBlueAPIService/api/placeOrder/orderHistory`,
      { nestOrderNumber: String(orderId) },
      {
        headers: {
          'Authorization': `Bearer ${sess.userSession}`,
          'Content-Type':  'application/json',
        },
        timeout: 10_000,
        validateStatus: () => true,
        ...(addr && { localAddress: addr }),
      }
    )
  );

  const orders = Array.isArray(res.data) ? res.data : [];
  const o = orders[orders.length - 1];
  if (!o) return null;
  const raw = (o.Status ?? '').toLowerCase();
  const status = raw.includes('reject')   ? 'rejected'
    : raw.includes('complete') || raw.includes('traded') ? 'complete'
    : raw.includes('cancel')   ? 'cancelled'
    : 'open';
  return {
    status,
    filledQty:        Number(o.Fillshares ?? 0),
    avgPrice:         Number(o.Avgprc ?? 0),
    rejectionReason:  o.RejReason ?? null,
  };
}

module.exports = {
  buildLoginUrl,
  exchangeToken,
  _tokenExpiresAt,
  getSessionForUser,
  invalidateSession,
  placeOrderForUser,
  getOrderStatus,
};
