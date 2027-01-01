/**
 * fyers.js — Fyers API v3 broker adapter
 * ────────────────────────────────────────
 * Auth: OAuth 2.0 (third-party app flow)
 *   1. User opens Fyers login URL in WebView
 *   2. Fyers redirects to redirect_uri with auth_code
 *   3. Server exchanges auth_code → access_token
 *      POST /api/v3/token with { grant_type, appIdHash, code }
 *      appIdHash = sha256(app_id + ":" + app_secret)
 *   Token expires at 06:30 AM IST daily.
 *
 * Order placement: Authorization header = app_id:access_token
 * Firestore fields: app_id, app_secret, access_token, token_expires_at
 */

const axios  = require('axios');
const crypto = require('crypto');
const { getProxyAgent, getEgressIp, withProxyFallback } = require('./ipRouter');

const FYERS_BASE  = 'https://api-t1.fyers.in';
const LOGIN_URL   = 'https://api-t1.fyers.in/api/v3/generate-authcode';
const TOKEN_URL   = 'https://api-t1.fyers.in/api/v3/validate-authcode';
const IST_OFFSET  = 5.5 * 60 * 60 * 1000;

// ── Session cache ─────────────────────────────────────────────────────────────
const _sessionCache = new Map();

const _credsFingerprint = (c) =>
  crypto.createHash('sha256')
    .update(`${c.appId}|${c.accessToken}`)
    .digest('hex').slice(0, 16);

function invalidateSession(userId) {
  _sessionCache.delete(userId);
}

// ── _tokenExpiresAt ───────────────────────────────────────────────────────────
// Token expires at 06:30 AM IST.
function _tokenExpiresAt() {
  const istNow = new Date(Date.now() + IST_OFFSET);
  const target = new Date(istNow);
  target.setUTCHours(1, 0, 0, 0); // 06:30 IST = 01:00 UTC
  if (istNow.getTime() >= target.getTime()) {
    target.setUTCDate(target.getUTCDate() + 1);
  }
  return target.getTime();
}

// ── exchangeToken ─────────────────────────────────────────────────────────────
/**
 * Exchange an auth_code for an access_token.
 * Called by the OAuth callback endpoint in server.js.
 */
async function exchangeToken({ appId, appSecret, authCode }, agent = null) {
  if (!appId || !appSecret || !authCode) {
    throw new Error('Fyers: appId, appSecret and authCode are required');
  }

  const appIdHash = crypto.createHash('sha256')
    .update(`${appId}:${appSecret}`)
    .digest('hex');

  const body = {
    grant_type: 'authorization_code',
    appIdHash,
    code:       authCode,
  };

  const res = await withProxyFallback(null, agent, (ag) =>
    axios.post(TOKEN_URL, body, {
      headers: {
        'Content-Type': 'application/json',
        'Accept':       'application/json',
      },
      timeout: 15_000,
      validateStatus: () => true,
      ...(ag && { httpsAgent: ag }),
    })
  );

  const d = res.data;
  if (res.status >= 400 || d?.s !== 'ok' || !d?.access_token) {
    const msg = d?.message ?? d?.errmsg ?? `HTTP ${res.status}`;
    throw new Error(`Fyers token exchange failed: ${msg}`);
  }

  return { accessToken: d.access_token };
}

// ── buildLoginUrl ─────────────────────────────────────────────────────────────
/**
 * Build the Fyers OAuth login URL the user opens in WebView.
 * state encodes the Firebase UID so the callback knows which user to update.
 *
 * redirect_uri is always http://localhost/oauth/callback/fyers — the WebView
 * intercepts this navigation before any real network request is made.
 * This exact URL must be registered in the Fyers developer portal.
 */
function buildLoginUrl({ appId, uid }) {
  const params = new URLSearchParams({
    client_id:     appId,
    redirect_uri:  'http://localhost/oauth/callback/fyers',
    response_type: 'code',
    state:         uid,
  });
  return `${LOGIN_URL}?${params.toString()}`;
}

// ── getSessionForUser ─────────────────────────────────────────────────────────
async function getSessionForUser(userId, creds) {
  if (!creds.accessToken) {
    throw new Error('Fyers access token not set — user needs to log in via the app first');
  }

  const expiresAt = creds.tokenExpiresAt ?? 0;
  if (Date.now() >= expiresAt) {
    throw new Error('Fyers access token expired — user needs to log in again via the app');
  }

  const fp = _credsFingerprint(creds);
  const cached = _sessionCache.get(userId);
  if (cached && Date.now() < cached.expiresAt && cached.credsHash === fp) {
    return { accessToken: cached.accessToken, appId: cached.appId, agent: cached.agent, egressIp: cached.egressIp };
  }

  const agent    = await getProxyAgent(userId, null);
  const egressIp = await getEgressIp(userId, null);

  _sessionCache.set(userId, {
    accessToken: creds.accessToken,
    appId:       creds.appId,
    credsHash:   fp,
    agent,
    egressIp,
    expiresAt,
  });

  return { accessToken: creds.accessToken, appId: creds.appId, agent, egressIp };
}

// ── _authHeader ───────────────────────────────────────────────────────────────
function _authHeader(appId, accessToken) {
  return `${appId}:${accessToken}`;
}

// ── _mapProduct ───────────────────────────────────────────────────────────────
function _mapProduct(p) {
  const m = { MIS: 'INTRADAY', INTRADAY: 'INTRADAY', CNC: 'CNC', NRML: 'MARGIN' };
  return m[(p ?? 'MIS').toUpperCase()] ?? 'INTRADAY';
}

function _mapOrderType(t) {
  // Fyers: 1=LIMIT, 2=MARKET, 3=SL, 4=SL-M
  const m = { LIMIT: 1, MARKET: 2, SL: 3, 'SL-M': 4 };
  return m[(t ?? 'LIMIT').toUpperCase()] ?? 1;
}

function _mapSide(action) {
  return action.toUpperCase() === 'BUY' ? 1 : -1;
}

// ── _parseRejectionMessage ────────────────────────────────────────────────────
/**
 * Fyers rejection messages are dense internal strings, e.g.:
 *   "RED:RULE:{Check circuit limit including square off order}Current:INR 1.00
 *    LowerCircuit:INR 977.60 UpperCircuit:INR 1,194.80:NSE.SBIN-EQ for C-FAL76720 [FYERS_RISK_CUG]"
 *   "RMS:Rule: Check span+exposure for MIS product across exchange"
 *   "Insufficient funds"
 *
 * This function extracts a clean, user-facing sentence from that string.
 */
function _parseRejectionMessage(raw) {
  if (!raw || typeof raw !== 'string') return String(raw);

  // Extract the rule description from {…} braces
  const braceMatch = raw.match(/\{([^}]+)\}/);
  if (braceMatch) {
    const rule = braceMatch[1].trim();

    // Circuit limit — extract symbol + bounds
    if (/circuit/i.test(rule)) {
      const symbol  = raw.match(/NSE\.(\w+)-EQ/)?.[1] ?? '';
      const lower   = raw.match(/LowerCircuit:INR\s*([\d,]+\.?\d*)/)?.[1] ?? '';
      const upper   = raw.match(/UpperCircuit:INR\s*([\d,]+\.?\d*)/)?.[1] ?? '';
      if (symbol && lower && upper) {
        return `${symbol} is at circuit limit (lower ₹${lower} / upper ₹${upper}). Trading is paused by the exchange.`;
      }
      return `Circuit limit breached — exchange has paused trading on this symbol.`;
    }

    // Margin / span / exposure
    if (/span|exposure|margin/i.test(rule)) {
      return `Insufficient margin. Add funds or reduce order size.`;
    }

    // Generic rule — return the rule text cleaned up
    return rule.replace(/^(Check|Rule:)\s*/i, '').trim();
  }

  // RMS prefix rules without braces
  if (/^RMS:Rule:\s*/i.test(raw)) {
    const cleaned = raw.replace(/^RMS:Rule:\s*/i, '').replace(/\[.*?\]/g, '').trim();
    if (/margin|funds/i.test(cleaned)) return 'Insufficient margin. Add funds or reduce order size.';
    return cleaned;
  }

  // Already a plain message (e.g. "Insufficient funds")
  return raw.replace(/\[.*?\]/g, '').replace(/\s{2,}/g, ' ').trim();
}

// ── placeOrderForUser ─────────────────────────────────────────────────────────
async function placeOrderForUser({
  userId, creds, symbol, action, orderType, quantity,
  price = 0, triggerPrice = 0, productType = 'MIS', validity = 'DAY',
}) {
  const sess = await getSessionForUser(userId, creds);

  const body = {
    symbol:         `NSE:${symbol.toUpperCase()}-EQ`,
    qty:            Number(quantity),
    type:           _mapOrderType(orderType),
    side:           _mapSide(action),
    productType:    _mapProduct(productType),
    limitPrice:     Number(price ?? 0),
    stopPrice:      Number(triggerPrice ?? 0),
    validity:       validity.toUpperCase(),
    disclosedQty:   0,
    offlineOrder:   false,
    orderTag:       'stockara',
  };

  const res = await withProxyFallback(userId, sess.agent, (ag) =>
    axios.post(`${FYERS_BASE}/api/v3/orders/sync`, body, {
      headers: {
        'Authorization': _authHeader(sess.appId, sess.accessToken),
        'Content-Type':  'application/json',
        'Accept':        'application/json',
      },
      timeout: 15_000,
      validateStatus: () => true,
      ...(ag && { httpsAgent: ag }),
    })
  );

  const d = res.data;
  if (res.status >= 400 || d?.s !== 'ok' || !d?.id) {
    // Token expired
    if (d?.code === -8 || d?.code === -15 || d?.code === -16 || d?.code === -17 || res.status === 401) {
      invalidateSession(userId);
      throw new Error('Fyers session expired — please log in again from the app');
    }
    // Fyers returns: { s, code, message } on errors.
    // message can be a raw internal string like:
    //   "RED:RULE:{Check circuit limit...}Current:INR 1.00 LowerCircuit:INR 977.60..."
    //   "Insufficient funds"
    //   "RMS:Rule: Check circuit limit..."
    // Parse it into a clean, human-readable message.
    const rawMsg =
      d?.message ??
      d?.errmsg ??
      (d ? JSON.stringify(d).slice(0, 300) : `HTTP ${res.status}`);
    throw new Error(`Fyers order rejected: ${_parseRejectionMessage(rawMsg)}`);
  }

  const orderId = String(d.id);
  console.log(`[Fyers] ✅ Order placed for user ${userId}: ${action} ${quantity}×${symbol} → orderId=${orderId}`);
  return { orderId };
}

// ── getOrderStatus ────────────────────────────────────────────────────────────
async function getOrderStatus(orderId, userId, creds) {
  const sess = await getSessionForUser(userId, creds);

  const res = await withProxyFallback(userId, sess.agent, (ag) =>
    axios.get(`${FYERS_BASE}/api/v3/orders`, {
      params: { id: orderId },
      headers: {
        'Authorization': _authHeader(sess.appId, sess.accessToken),
        'Accept':        'application/json',
      },
      timeout: 10_000,
      validateStatus: () => true,
      ...(ag && { httpsAgent: ag }),
    })
  );

  const orders = res.data?.orderBook ?? [];
  const o = Array.isArray(orders)
    ? orders.find(x => String(x.id) === String(orderId))
    : null;
  if (!o) return null;

  // Fyers status: 1=cancelled, 2=traded, 4=transit, 5=rejected, 6=pending
  const statusMap = { 1: 'cancelled', 2: 'complete', 4: 'open', 5: 'rejected', 6: 'pending' };
  const status = statusMap[o.status] ?? 'open';

  return {
    status,
    filledQty:       o.filledQty        ?? 0,
    avgPrice:        o.tradedPrice       ?? 0,
    rejectionReason: o.message          ?? null,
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
