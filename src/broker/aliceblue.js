/**
 * aliceblue.js — Alice Blue broker adapter (new A3 API)
 * ───────────────────────────────────────────────────────
 * Auth: OAuth / redirect-based session
 *
 * Login flow:
 *   1. Redirect user → https://ant.aliceblueonline.com/?appcode=<APP_CODE>
 *   2. Alice Blue redirects back with ?authCode=<code>&userId=<id>
 *   3. checkSum = SHA-256(userId + authCode + apiSecret)
 *   4. POST https://a3.aliceblueonline.com/open-api/od/v1/vendor/getUserDetails { checkSum }
 *   5. Response: { stat: "Ok", clientId, userSession }
 *
 * All subsequent API calls use:
 *   BASE:          https://a3.aliceblueonline.com/open-api/od/v1
 *   Authorization: Bearer <userSession>
 *
 * Firestore fields: app_code, api_secret, user_session, user_id, client_id
 */

const axios  = require('axios');
const crypto = require('crypto');
const { getProxyAgent, getEgressIp, withProxyFallback } = require('./ipRouter');

const AB_BASE   = 'https://a3.aliceblueonline.com/open-api/od/v1';
const ANT_LOGIN = 'https://ant.aliceblueonline.com';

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
// Alice Blue's login URL only takes ?appcode= — it does NOT support a
// redirect_uri override. The redirect URL is fixed at registration time in
// the developer portal. Must be registered as:
//   http://localhost/oauth/callback/alice_blue
// The uid is recovered in the WebView callback from widget.uid (passed when
// opening the WebView), not from Alice Blue's redirect params.
function buildLoginUrl({ appCode }) {
  if (!appCode) throw new Error('appCode is required to build Alice Blue login URL');
  return `${ANT_LOGIN}/?appcode=${encodeURIComponent(appCode)}`;
}

// ── exchangeToken ─────────────────────────────────────────────────────────────
async function exchangeToken({ authCode, userId, apiSecret }) {
  if (!authCode || !userId || !apiSecret) {
    throw new Error('authCode, userId, and apiSecret are all required');
  }

  const checkSum = _sha256(userId + authCode + apiSecret);
  console.log(`[AliceBlue] exchangeToken — userId=${userId}, checkSum=${checkSum.slice(0, 8)}...`);

  const res = await axios.post(
    `${AB_BASE}/vendor/getUserDetails`,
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

function _tokenExpiresAt() {
  return new Date(Date.now() + 24 * 60 * 60 * 1000);
}

// ── getSessionForUser ─────────────────────────────────────────────────────────
async function getSessionForUser(userId, creds) {
  const cached = _sessionCache.get(userId);
  if (cached && Date.now() < cached.expiresAt) {
    return { userSession: cached.userSession, clientId: cached.clientId, agent: cached.agent, egressIp: cached.egressIp };
  }

  if (!creds?.userSession) {
    throw new Error('Alice Blue session expired — please reconnect your broker in the app');
  }

  const agent    = await getProxyAgent(userId, null);
  const egressIp = await getEgressIp(userId, null);

  _sessionCache.set(userId, {
    userSession: creds.userSession,
    clientId:    creds.clientId ?? '',
    agent,
    egressIp,
    expiresAt:   Date.now() + SESSION_TTL_MS,
  });

  console.log(`[AliceBlue] ✅ Session loaded for user ${userId} — client ${creds.clientId}` +
    (egressIp ? ` egressIp=${egressIp}` : ''));

  return { userSession: creds.userSession, clientId: creds.clientId ?? '', agent, egressIp };
}

// ── _mapProduct ───────────────────────────────────────────────────────────────
// New A3 API product values: INTRADAY | LONGTERM | NORMAL | MTF
function _mapProduct(p) {
  const m = {
    MIS:       'INTRADAY',
    INTRADAY:  'INTRADAY',
    CNC:       'LONGTERM',
    DELIVERY:  'LONGTERM',
    LONGTERM:  'LONGTERM',
    NRML:      'NORMAL',
    NORMAL:    'NORMAL',
  };
  return m[(p ?? 'MIS').toUpperCase()] ?? 'INTRADAY';
}

// New A3 API order type values: LIMIT | MARKET | SL | SLM
function _mapOrderType(t) {
  const m = {
    LIMIT:  'LIMIT',
    LMT:    'LIMIT',
    MARKET: 'MARKET',
    MKT:    'MARKET',
    SL:     'SL',
    'SL-M': 'SLM',
    SLM:    'SLM',
  };
  return m[(t ?? 'LIMIT').toUpperCase()] ?? 'LIMIT';
}

// ── placeOrderForUser ─────────────────────────────────────────────────────────
async function placeOrderForUser({
  userId, creds, symbol, exchange = 'NSE', action, orderType, quantity,
  price = 0, triggerPrice = 0, productType = 'MIS', validity = 'DAY',
  instrumentId = null,
}) {
  const sess = await getSessionForUser(userId, creds);

  // instrumentId is required by the new API. It's the numeric scrip token.
  // The orderExecutor resolves this via findToken() before calling us.
  // If not provided we cannot place the order.
  if (!instrumentId) {
    throw new Error(
      `Alice Blue order failed: instrumentId (scrip token) is required by the new A3 API ` +
      `but was not resolved for symbol "${symbol}". Check the scrip master.`
    );
  }

  const mappedOrderType = _mapOrderType(orderType);

  const orderBody = [{
    exchange:                exchange.toUpperCase(),
    instrumentId:            String(instrumentId),
    transactionType:         action.toUpperCase(),
    quantity:                Number(quantity),
    product:                 _mapProduct(productType),
    orderComplexity:         'REGULAR',
    orderType:               mappedOrderType,
    validity:                validity.toUpperCase(),
    price:                   mappedOrderType === 'MARKET' ? 0 : Number(price ?? 0),
    slTriggerPrice:          Number(triggerPrice ?? 0),
    targetLegPrice:          0,
    slLegPrice:              0,
    disclosedQuantity:       0,
    marketProtectionPercent: '',
    trailingSlAmount:        '',
    orderTag:                'stockara',
    deviceId:                '',
  }];

  console.log(`[AliceBlue] placeOrder body:`, JSON.stringify(orderBody));

  const res = await withProxyFallback(userId, sess.agent, (ag) =>
    axios.post(
      `${AB_BASE}/orders/placeorder`,
      orderBody,
      {
        headers: {
          'Authorization': `Bearer ${sess.userSession}`,
          'Content-Type':  'application/json',
          'Accept':        'application/json',
        },
        timeout: 15_000,
        validateStatus: () => true,
        ...(ag && { httpsAgent: ag }),
      }
    )
  );

  const d = res.data;
  console.log(`[AliceBlue] placeOrder response:`, JSON.stringify(d));

  // New API: { status: 'Ok', message: 'Success', result: [{ brokerOrderId, requestTime }] }
  const result = Array.isArray(d?.result) ? d.result[0] : null;
  if (res.status >= 400 || d?.status !== 'Ok' || !result?.brokerOrderId) {
    const msg = d?.message ?? d?.emsg ?? JSON.stringify(d).slice(0, 300);
    throw new Error(`Alice Blue order rejected: ${msg}`);
  }

  console.log(`[AliceBlue] ✅ Order placed for user ${userId}: ${action} ${quantity}×${symbol} → brokerOrderId=${result.brokerOrderId}`);
  return { orderId: String(result.brokerOrderId) };
}

// ── getOrderStatus ────────────────────────────────────────────────────────────
async function getOrderStatus(orderId, userId, creds) {
  const sess = await getSessionForUser(userId, creds);

  const res = await withProxyFallback(userId, sess.agent, (ag) =>
    axios.post(
      `${AB_BASE}/orders/history`,
      { brokerOrderId: String(orderId) },
      {
        headers: {
          'Authorization': `Bearer ${sess.userSession}`,
          'Content-Type':  'application/json',
        },
        timeout: 10_000,
        validateStatus: () => true,
        ...(ag && { httpsAgent: ag }),
      }
    )
  );

  const d = res.data;
  const orders = Array.isArray(d?.result) ? d.result : [];
  const o = orders[orders.length - 1]; // last entry = most recent state
  if (!o) return null;

  const raw = (o.orderStatus ?? '').toUpperCase();
  const status = raw.includes('REJECT') ? 'rejected'
    : raw === 'COMPLETE' || raw === 'TRADED' || raw === 'FULLY_EXECUTED' ? 'complete'
    : raw.includes('CANCEL') ? 'cancelled'
    : 'open';

  return {
    status,
    filledQty:       Number(o.filledQuantity ?? 0),
    avgPrice:        Number(o.averageTradedPrice ?? 0),
    rejectionReason: o.rejectionReason ?? null,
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
