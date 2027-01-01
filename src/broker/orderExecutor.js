/**
 * orderExecutor.js  (per-user credential edition)
 * ─────────────────────────────────────────────────
 * Places, modifies, and cancels orders via Angel One SmartAPI REST.
 * Writes order results to Firestore `orders` collection.
 *
 * Auth strategy (per-user):
 *   Each call that touches Angel One first reads the user's own credentials
 *   from `users/{uid}/broker_connections/angel_one` in Firestore, generates a
 *   fresh TOTP, and logs in to obtain a short-lived JWT.
 *
 *   The JWT is cached in memory keyed by userId so repeated calls within the
 *   same session don't re-login unnecessarily. The cache TTL is 3 hours
 *   (Angel One JWTs expire after ~8 hours, but we refresh conservatively).
 *
 * Why NOT reuse the global angelOne.js session:
 *   The global session belongs to the server's own Angel One account and is
 *   used for the live price feed. Each user trades with their own account, so
 *   they need their own authenticated session.
 */

const axios      = require('axios');
const crypto     = require('crypto');
const speakeasy  = require('speakeasy');
const admin      = require('firebase-admin');
const riskManager    = require('./riskManager');
const { findToken }  = require('./scripMaster');
const upstox         = require('./upstox');
const proxyManager   = require('./proxyManager');
const dhan         = require('./dhan');
const zerodha      = require('./zerodha');
const fyers        = require('./fyers');
const groww        = require('./groww');
const aliceblue    = require('./aliceblue');
const kotakneo     = require('./kotakneo');
const mstock       = require('./mstock');
const shoonya      = require('./shoonya');
const { getProxyAgent, getEgressIp, withProxyFallback, getOutboundIp, withIpFallback } = require('./ipRouter');

// ── Base URL ──────────────────────────────────────────────────────────────────

const ANGEL_BASE_V1 = 'https://apiconnect.angelone.in';
const ANGEL_BASE_V2 = 'https://apiconnect-v2.angelone.in';

/**
 * Pick the correct Angel One base URL for a user.
 * - Users with an IPv6 proxy → v2 endpoint (supports IPv6, beta but confirmed working)
 * - Everyone else → v1 endpoint (IPv4 only)
 */
function _angelBase(egressIp) {
  // IPv6 addresses contain colons
  if (egressIp && egressIp.includes(':')) return ANGEL_BASE_V2;
  return ANGEL_BASE_V1;
}

// ── Per-user session cache ────────────────────────────────────────────────────
// { [userId]: { authToken, apiKey, expiresAt } }
// We cache per user so multiple orders in quick succession don't each login.

const _sessionCache = new Map();
const SESSION_TTL_MS = 3 * 60 * 60 * 1000; // 3 hours

// ── _getActiveBroker ──────────────────────────────────────────────────────────

/**
 * Resolve which broker connection a user trades through.
 *
 * Reads every doc under users/{uid}/broker_connections and picks:
 *   1. A connected 'angel_one' doc      (legacy default — highest priority)
 *   2. Any other connected broker doc   (e.g. 'upstox')
 *   3. The 'angel_one' doc if it exists (preserves the old behaviour of
 *      attempting Angel One even when is_connected was never flipped)
 *   4. Any remaining doc, as a last resort
 *
 * @returns {Promise<{brokerId: string, data: object} | null>}
 */
async function _getActiveBroker(userId) {
  if (userId === '__owner_test__') {
    return { brokerId: 'angel_one', data: {} };
  }

  const db = admin.firestore();

  // Check for an explicit user preference first (written by the Flutter app
  // when the user picks an active broker from the Broker Setup screen).
  // This is the users/{uid}.active_broker_id field.
  const userDoc = await db.collection('users').doc(userId).get();
  const preferredId = userDoc.data()?.active_broker_id;

  const snap = await db
    .collection('users')
    .doc(userId)
    .collection('broker_connections')
    .get();

  const docs = snap.docs
    .map((d) => ({ brokerId: d.id, data: d.data() ?? {} }))
    .filter((b) => b.brokerId && b.brokerId.length >= 4); // skip obviously junk doc IDs

  // ── Diagnostic log — always emitted so we can see what Firestore has ──────
  console.log(
    `[OrderExecutor] _getActiveBroker ${userId}: ` +
    `preferredId=${preferredId ?? 'none'} ` +
    `docs=[${docs.map((b) => `${b.brokerId}(connected=${b.data.is_connected},` +
      `hasPin=${!!b.data.pin},hasTotp=${!!b.data.totp_secret},hasApiKey=${!!b.data.api_key},hasSession=${!!b.data.user_session})`).join(', ')}]`
  );

  // If the user explicitly selected a broker, honour it regardless of
  // is_connected — the flag may be stale (server restarted, token expired).
  // The broker adapter will fail fast with a clear error if creds are bad.
  if (preferredId) {
    const preferred = docs.find((b) => b.brokerId === preferredId);
    if (preferred) {
      console.log(`[OrderExecutor] Using preferred broker: ${preferredId} for ${userId}`);
      return preferred;
    }
    console.warn(`[OrderExecutor] active_broker_id="${preferredId}" doc not found — falling back`);
  }

  // Fallback priority chain:
  //   1. connected angel_one   2. any other connected broker
  //   3. any broker with credentials (is_connected may be stale — try it)
  //   4. angel_one doc (any state)   5. first doc
  const connectedAngel = docs.find((b) => b.brokerId === 'angel_one' && b.data.is_connected === true);
  if (connectedAngel) return connectedAngel;

  const connectedOther = docs.find((b) => b.brokerId !== 'angel_one' && b.data.is_connected === true);
  if (connectedOther) return connectedOther;

  // Neither is marked connected — but credentials may still be valid
  // (is_connected is set by the verify endpoint and can go stale after a
  // server restart or token expiry without re-verify). Pick the best doc
  // that has actual credentials saved so the adapter can attempt a fresh login.
  const docWithCreds = docs.find((b) => {
    if (b.brokerId === 'upstox')     return !!(b.data.api_key && b.data.pin && b.data.totp_secret);
    if (b.brokerId === 'dhan')       return !!(b.data.client_id && b.data.access_token);
    if (b.brokerId === 'alice_blue') return !!(b.data.user_session);
    if (b.brokerId === 'kotak_neo')  return !!(b.data.access_token && b.data.client_id && b.data.mobile && b.data.pin && b.data.totp_secret);
    if (b.brokerId === 'mstock')     return !!(b.data.client_id && b.data.api_key && b.data.password && b.data.totp_secret);
    if (b.brokerId === 'shoonya')    return !!(b.data.app_key && b.data.secret_code && b.data.susertoken && (b.data.token_expires_at ?? 0) > Date.now());
    if (b.brokerId === 'zerodha')    return !!(b.data.api_key && b.data.access_token && (b.data.token_expires_at ?? 0) > Date.now());
    if (b.brokerId === 'fyers')      return !!(b.data.app_id && b.data.access_token && (b.data.token_expires_at ?? 0) > Date.now());
    if (b.brokerId === 'groww')      return !!(b.data.api_key && b.data.api_secret);
    return !!(b.data.client_id && b.data.totp_secret && b.data.pin); // angel_one
  });
  if (docWithCreds) {
    console.log(
      `[OrderExecutor] No connected broker found — attempting ${docWithCreds.brokerId} ` +
      `(has creds, is_connected may be stale) for ${userId}`
    );
    return docWithCreds;
  }

  const angelDoc = docs.find((b) => b.brokerId === 'angel_one');
  if (angelDoc) return angelDoc;

  return docs[0] ?? null;
}

// ── _getUserCredentials ───────────────────────────────────────────────────────

/**
 * Fetch the user's Angel One credentials from Firestore.
 * Only called for the Angel One execution path — not used for Upstox.
 * Returns null if not found or incomplete.
 *
 * Special case: userId === '__owner_test__' bypasses Firestore and uses
 * the server's own env-var credentials. Used only by test-order.js.
 *
 * @param {string} userId
 * @returns {Promise<{clientId, apiKey, totpSecret, pin} | null>}
 */
async function _getUserCredentials(userId) {
  // ── Test bypass — uses owner env credentials, never hits Firestore ────────
  if (userId === '__owner_test__') {
    const cfg = require('../config').angel;
    if (!cfg.clientId || !cfg.totpSecret || !cfg.password) {
      console.warn('[OrderExecutor] __owner_test__: missing env credentials');
      return null;
    }
    return {
      clientId:   cfg.clientId,
      apiKey:     cfg.apiKey,
      totpSecret: cfg.totpSecret,
      pin:        cfg.password,
      credSource: 'env',
    };
  }

  const db = admin.firestore();
  const doc = await db
    .collection('users')
    .doc(userId)
    .collection('broker_connections')
    .doc('angel_one')    // Angel One credentials only — Upstox uses its own path
    .get();

  if (!doc.exists) return null;

  const d = doc.data();
  const { client_id, api_key, totp_secret, pin } = d;

  const userApiKey = api_key && String(api_key).trim() ? String(api_key).trim() : null;

  if (!client_id || !totp_secret || !pin) {
    console.warn(`[OrderExecutor] Incomplete Angel One credentials for user ${userId}`);
    return null;
  }

  return {
    clientId:    client_id,
    apiKey:      userApiKey ?? require('../config').angel.apiKey,
    apiKeySource: userApiKey ? 'user_app' : 'platform',
    totpSecret:  totp_secret,
    pin,
    credSource:  'firestore',
  };
}

// ── _loginUser ────────────────────────────────────────────────────────────────

/**
 * Perform a fresh Angel One login for the given user credentials.
 * Returns { authToken, apiKey } or throws.
 *
 * @param {{ clientId, apiKey, totpSecret, pin }} creds
 * @param {object|null} httpsAgent  — proxy agent (null = direct connection)
 * @param {string|null} egressIp   — visible egress IP to put in X-Client* headers
 * @returns {Promise<{ authToken: string, apiKey: string }>}
 */
async function _loginUser({ clientId, apiKey, totpSecret, pin }, httpsAgent = null, egressIp = null) {
  const totp = speakeasy.totp({
    secret:   totpSecret,
    encoding: 'base32',
  });

  const ip = egressIp || '127.0.0.1';

  const res = await axios.post(
    `${_angelBase(egressIp)}/rest/auth/angelbroking/user/v1/loginByPassword`,
    {
      clientcode: clientId,
      password:   pin,
      totp,
    },
    {
      headers: {
        'Content-Type':     'application/json',
        'Accept':           'application/json',
        'X-UserType':       'USER',
        'X-SourceID':       'WEB',
        'X-ClientLocalIP':  ip,
        'X-ClientPublicIP': ip,
        'X-MACAddress':     '00:00:00:00:00:00',
        'X-PrivateKey':     apiKey,
      },
      timeout: 15_000,
      ...(httpsAgent && { httpsAgent }),
    }
  );

  if (res.data?.status !== true) {
    const msg = res.data?.message || 'Login failed';
    throw new Error(`Angel One login failed for ${clientId}: ${msg}`);
  }

  const authToken = res.data.data.jwtToken;
  if (!authToken) throw new Error(`No JWT in Angel One login response for ${clientId}`);

  return { authToken, apiKey };
}

// ── _isAngelOneUser ───────────────────────────────────────────────────────────
//
// Returns true when the user's active broker resolves to angel_one.
// Used to guard syncOrderBook / cancelOrder / modifyOrder which only have an
// Angel One implementation. Upstox equivalents can be added later.

async function _isAngelOneUser(userId) {
  const broker = await _getActiveBroker(userId);
  return (broker?.brokerId ?? 'angel_one') === 'angel_one';
}

// ── _getSessionForUser ────────────────────────────────────────────────────────

/**
 * Returns a valid { authToken, apiKey } for the user, logging in if needed.
 * Uses the in-memory cache with a 3-hour TTL.
 *
 * @param {string} userId
 * @returns {Promise<{ authToken: string, apiKey: string }>}
 */
// Credential fingerprint — detects broker credential swaps (different client
// id, changed MPIN/TOTP, or a newly added per-user API key) so a cached
// session is never reused for credentials the user has since replaced.
const _credsFingerprint = (c, proxyAgent = null) => {
  const proxyKey = proxyAgent ? (proxyAgent.proxy?.href ?? 'proxy') : 'direct';
  return crypto
    .createHash('sha256')
    .update(`${c.clientId}|${c.pin}|${c.totpSecret}|${c.apiKey}|${proxyKey}`)
    .digest('hex')
    .slice(0, 16);
};

async function _getSessionForUser(userId, brokerData = null) {
  const creds = await _getUserCredentials(userId);
  if (!creds) {
    throw new Error(
      `No Angel One credentials found for user ${userId}. ` +
      `Please connect your Angel One account in the app.`
    );
  }

  // Resolve proxy FIRST — before fingerprint so IP changes bust the session cache
  const [agent, egressIp] = await Promise.all([
    getProxyAgent(userId, brokerData),
    getEgressIp(userId, brokerData),
  ]);

  // Include proxy in fingerprint — assigning a new IP busts the cached session
  const fp = _credsFingerprint(creds, agent);

  const cached = _sessionCache.get(userId);
  if (cached && Date.now() < cached.expiresAt && cached.credsHash === fp) {
    return {
      authToken:  cached.authToken,
      apiKey:     cached.apiKey,
      credSource: cached.credSource ?? null,
      agent:      cached.agent ?? null,
      egressIp:   cached.egressIp ?? null,
    };
  }

  const session = await withProxyFallback(userId, agent, (ag) =>
    _loginUser(creds, ag, egressIp)
  );

  _sessionCache.set(userId, {
    authToken:  session.authToken,
    apiKey:     creds.apiKey,
    credSource: creds.credSource ?? null,
    credsHash:  fp,
    clientId:   creds.clientId,
    agent,
    egressIp,
    expiresAt:  Date.now() + SESSION_TTL_MS,
  });

  console.log(
    `[OrderExecutor] ✅ Session ${cached ? 'rebuilt' : 'created'} ` +
    `for user ${userId} — client ${creds.clientId} (source: ${creds.credSource ?? '?'})` +
    (egressIp ? ` egressIp=${egressIp}` : ' (direct)')
  );
  return {
    authToken:  session.authToken,
    apiKey:     creds.apiKey,
    credSource: creds.credSource ?? null,
    agent,
    egressIp,
  };
}

// ── _invalidateSession ────────────────────────────────────────────────────────

function _invalidateSession(userId) {
  _sessionCache.delete(userId);
}

// ── _buildHeaders ─────────────────────────────────────────────────────────────

function _buildHeaders(authToken, apiKey, egressIp = null) {
  const ip = egressIp || '127.0.0.1';
  return {
    'Content-Type':     'application/json',
    'Accept':           'application/json',
    'Authorization':    `Bearer ${authToken}`,
    'X-UserType':       'USER',
    'X-SourceID':       'WEB',
    'X-ClientLocalIP':  ip,
    'X-ClientPublicIP': ip,
    'X-MACAddress':     '00:00:00:00:00:00',
    'X-PrivateKey':     apiKey,
  };
}

// ── _requestForUser ───────────────────────────────────────────────────────────

/**
 * Auth-aware request helper scoped to a specific user's session.
 * Automatically refreshes the session on token expiry (AG8001/AG8002/401).
 *
 * @param {string} userId
 * @param {'GET'|'POST'} method
 * @param {string} path
 * @param {object|null} data
 */
async function _requestForUser(userId, method, path, data = null) {
  let session = await _getSessionForUser(userId);

  const _makeOpts = (s) => {
    const opts = {
      method,
      url:     `${_angelBase(s.egressIp)}${path}`,
      headers: _buildHeaders(s.authToken, s.apiKey, s.egressIp),
      timeout: 15_000,
      ...(s.agent && { httpsAgent: s.agent }),
    };
    if (data) opts.data = data;
    return opts;
  };

  const _handleResponse = async (res, isRetry = false) => {
    const failed =
      res.data?.status === false ||
      res.data?.success === false;
    if (failed) {
      const errMsg  = res.data?.message  || 'Angel One API error';
      const errCode = res.data?.errorcode || res.data?.errorCode || '';

      const isExpired =
        errCode === 'AG8001' ||
        errCode === 'AG8002' ||
        /token|session|unauthori[sz]ed/i.test(errMsg);

      if (isExpired && !isRetry) {
        console.warn(`[OrderExecutor] Token expired for user ${userId} — refreshing...`);
        _invalidateSession(userId);
        session = await _getSessionForUser(userId);
        const retryRes = await withProxyFallback(userId, session.agent, (ag) =>
          axios({ ..._makeOpts(session), ...(ag && { httpsAgent: ag }) })
        );
        return _handleResponse(retryRes, true);
      }

      throw new Error(`Angel One error [${errCode}]: ${errMsg}`);
    }
    return res.data;
  };

  try {
    const res = await withProxyFallback(userId, session.agent, (ag) =>
      axios({ ..._makeOpts(session), ...(ag && { httpsAgent: ag }) })
    );
    return _handleResponse(res);
  } catch (err) {
    if (err.response?.status === 401 || err.response?.status === 403) {
      if (err.response?.status === 403) {
        // Try re-login once — if still 403 it's an IP whitelist block, not a stale token
        try {
          _invalidateSession(userId);
          session = await _getSessionForUser(userId);
          const retryRes = await withProxyFallback(userId, session.agent, (ag) =>
            axios({ ..._makeOpts(session), ...(ag && { httpsAgent: ag }) })
          );
          if (retryRes.data?.status === false) {
            throw new Error(`Angel One error after retry: ${retryRes.data?.message}`);
          }
          return retryRes.data;
        } catch (retryErr) {
          if (retryErr.response?.status === 403) {
            const egressIp = session?.egressIp ?? 'unknown';
            throw new Error(
              `Angel One blocked the request: your server IP (${egressIp}) is not whitelisted. ` +
              `Go to Angel One app → My Profile → API → edit your API key → add IP ${egressIp} to the whitelist, then retry.`
            );
          }
          throw retryErr;
        }
      }
      console.warn(`[OrderExecutor] HTTP ${err.response.status} for user ${userId} — refreshing session...`);
      _invalidateSession(userId);
      session = await _getSessionForUser(userId);
      const retryRes = await withProxyFallback(userId, session.agent, (ag) =>
        axios({ ..._makeOpts(session), ...(ag && { httpsAgent: ag }) })
      );
      if (retryRes.data?.status === false) {
        throw new Error(`Angel One error after retry: ${retryRes.data?.message}`);
      }
      return retryRes.data;
    }
    throw err;
  }
}


// ── Paper trading ─────────────────────────────────────────────────────────────
// When app_config/algo_risk.paper_trading === true, all order placement calls
// are short-circuited: no real order reaches Angel One.
// Instead we write a synthetic 'complete' order to Firestore so the entire
// app pipeline (position monitor, P&L tracking, notifications) runs normally.
//
// Cache the flag for 60 seconds so every placeOrder call doesn't hit Firestore.

let _paperTradingCache = { value: false, expiresAt: 0 };

async function _isPaperTrading() {
  if (Date.now() < _paperTradingCache.expiresAt) return _paperTradingCache.value;

  try {
    const snap = await admin.firestore()
      .collection('app_config').doc('algo_risk').get();
    const val = snap.data()?.paper_trading === true;
    _paperTradingCache = { value: val, expiresAt: Date.now() + 60_000 };
    return val;
  } catch {
    return false; // fail open — don't block real trading on a Firestore error
  }
}

/** Force the paper trading cache to re-read on the next call. */
function invalidatePaperTradingCache() {
  _paperTradingCache.expiresAt = 0;
}

// ── Firestore helper ──────────────────────────────────────────────────────────

function _db() {
  return admin.firestore();
}

/**
 * Place a new order on Angel One using the *user's own* credentials.
 *
 * @param {object} opts
 * @param {string} opts.symbol
 * @param {string} opts.exchange      - "NSE" | "BSE" | "MCX" | "NFO"
 * @param {string} opts.action        - "BUY" | "SELL"
 * @param {string} opts.orderType     - "LIMIT" | "MARKET" | "SL" | "SL-M"
 * @param {number} opts.quantity
 * @param {number} opts.price         - 0 for MARKET orders
 * @param {number} [opts.triggerPrice]
 * @param {string} opts.userId        - Firebase UID (used to look up credentials)
 * @param {string} [opts.strategyId]  - strategy doc ID (new field from Firebase Functions)
 * @param {string} [opts.signalId]    - legacy alias for strategyId (admin-signal path)
 * @param {string} [opts.productType] - "CNC" | "MIS" | "NRML" | "INTRADAY"
 *                                      Angel One accepts both "MIS" and "INTRADAY" for intraday.
 * @param {string} [opts.validity]    - "DAY" | "IOC"
 *
 * @returns {{ success, angelOrderId, firestoreOrderId }}
 */
async function placeOrder({
  symbol,
  exchange,
  action,
  orderType,
  quantity,
  price,
  triggerPrice = 0,
  userId,
  strategyId  = null,   // new canonical field — from Firebase Functions engine
  signalId    = null,   // legacy alias — admin-signal path
  paperTrade  = false,    // caller can force paper mode per-order
  productType = 'MIS',    // default intraday; callers should always pass this explicitly
  validity    = 'DAY',
}) {
  // Resolve canonical id — strategyId takes precedence over legacy signalId
  const resolvedId = strategyId ?? signalId;

  if (!symbol || !exchange || !action || !orderType || !quantity || !userId) {
    throw new Error('placeOrder: missing required fields');
  }
  if (!['BUY', 'SELL'].includes(action.toUpperCase())) {
    throw new Error(`placeOrder: invalid action "${action}"`);
  }

  // Normalise productType: Flutter/Functions may pass 'MIS', 'CNC', 'NRML'.
  // Angel One accepts 'INTRADAY' as an alias for 'MIS' — we normalise here.
  const normProduct = (() => {
    const p = (productType ?? 'MIS').toUpperCase();
    if (p === 'MIS' || p === 'INTRADAY') return 'INTRADAY';
    if (p === 'CNC')  return 'DELIVERY';
    if (p === 'NRML') return 'CARRYFORWARD';
    return p; // pass through unknown values so Angel One can reject with a clear error
  })();
  const normValidity = (validity ?? 'DAY').toUpperCase();

  // ── Risk check ───────────────────────────────────────────────────────────
  const risk = await riskManager.checkOrderAllowed({ userId, symbol, action, quantity, price });

  if (!risk.allowed) {
    const rejRef = await _db().collection('orders').add({
      user_id:          userId,
      strategy_id:      resolvedId,   // canonical field read by onOrderStatusChanged
      signal_id:        resolvedId,   // backward-compat alias
      symbol:           symbol.toUpperCase(),
      exchange:         exchange.toUpperCase(),
      action:           action.toUpperCase(),
      order_type:       orderType.toUpperCase(),
      quantity:         Number(quantity),
      price:            Number(price ?? 0),
      trigger_price:    Number(triggerPrice ?? 0),
      product:          normProduct,
      validity:         normValidity,
      broker:           brokerId,
      angel_order_id:   null,
      status:           'rejected',
      rejection_reason: risk.reason,
      placed_at:        admin.firestore.Timestamp.fromDate(new Date()),
      updated_at:       admin.firestore.Timestamp.fromDate(new Date()),
    });
    console.warn(`[OrderExecutor] ⛔ Order blocked for user ${userId}: ${risk.reason}`);
    return { success: false, allowed: false, reason: risk.reason, firestoreOrderId: rejRef.id, angelOrderId: null };
  }

  // ── Resolve which broker executes this order (Angel One default) ──────────
  const activeBroker = await _getActiveBroker(userId);
  const brokerId     = activeBroker?.brokerId ?? 'angel_one';
  const brokerData   = activeBroker?.data ?? {};

  // ── Write pending order doc ───────────────────────────────────────────────
  const now = new Date();
  const orderRef = await _db().collection('orders').add({
    user_id:          userId,
    strategy_id:      resolvedId,   // canonical field read by onOrderStatusChanged
    signal_id:        resolvedId,   // backward-compat alias
    symbol:           symbol.toUpperCase(),
    exchange:         exchange.toUpperCase(),
    action:           action.toUpperCase(),
    order_type:       orderType.toUpperCase(),
    quantity:         Number(quantity),
    price:            Number(price ?? 0),
    trigger_price:    Number(triggerPrice ?? 0),
    product:          normProduct,
    validity:         normValidity,
    broker:           brokerId,
    angel_order_id:   null,
    status:           'pending',
    rejection_reason: null,
    placed_at:        admin.firestore.Timestamp.fromDate(now),
    updated_at:       admin.firestore.Timestamp.fromDate(now),
  });
  const firestoreOrderId = orderRef.id;

  // ── Call Angel One with user's own session ────────────────────────────────
  try {
    // ── PAPER TRADING SHORT-CIRCUIT ───────────────────────────────────────
    // When paper_trading is enabled globally OR caller passed paperTrade:true,
    // skip Angel One entirely.
    // Writes a synthetic 'complete' order so the rest of the pipeline
    // (position monitor, P&L, notifications) works exactly as in live mode.
    if (paperTrade || (await _isPaperTrading())) {
      const paperOrderId = `PAPER-${Date.now()}-${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
      await orderRef.update({
        angel_order_id: paperOrderId,
        status:         'complete',
        paper_trade:    true,
        updated_at:     admin.firestore.Timestamp.fromDate(new Date()),
      });
      console.log(
        `[OrderExecutor] 📄 PAPER TRADE for user ${userId}: ` +
        `${action} ${quantity} ${symbol} — paperId=${paperOrderId} firestoreId=${firestoreOrderId}`
      );
      return { success: true, angelOrderId: paperOrderId, firestoreOrderId, paperTrade: true };
    }
    // ─────────────────────────────────────────────────────────────────────

    // ── UPSTOX PATH ────────────────────────────────────────────────────────
    if (brokerId === 'upstox') {
      const creds = {
        apiKey:    (brokerData.api_key ?? '').trim(),
        pin:       (brokerData.pin ?? '').trim(),
        totpSecret: (brokerData.totp_secret ?? '').trim(),
      };
      if (!creds.apiKey || !creds.pin || !creds.totpSecret) {
        throw new Error(
          'Upstox credentials incomplete — api_key, PIN and TOTP secret are required. ' +
          'Reconnect your Upstox account in the app.'
        );
      }

      const result = await upstox.placeOrderForUser({
        userId, creds,
        symbol: symbol.toUpperCase(),
        action: action.toUpperCase(),
        orderType: orderType.toUpperCase(),
        quantity,
        price: Number(price ?? 0),
        triggerPrice: Number(triggerPrice ?? 0),
        productType,
        validity,
      });

      await orderRef.update({
        angel_order_id: result.orderId,
        status:         'open',
        updated_at:     admin.firestore.Timestamp.fromDate(new Date()),
      });

      console.log(`[OrderExecutor] ✅ Upstox order placed for user ${userId}: ${action} ${quantity}×${symbol} — upstoxId=${result.orderId} firestoreId=${firestoreOrderId}`);

      setTimeout(async () => {
        try {
          const finalStatus = await upstox.getOrderStatus(result.orderId, userId, creds);
          if (!finalStatus) return;
          const update = { status: finalStatus.status, updated_at: admin.firestore.Timestamp.fromDate(new Date()) };
          if (finalStatus.filledQty)      update.filled_qty         = finalStatus.filledQty;
          if (finalStatus.avgPrice)       update.avg_price          = finalStatus.avgPrice;
          if (finalStatus.rejectionReason) update.rejection_reason  = finalStatus.rejectionReason;
          await orderRef.update(update);
        } catch (e) {
          console.warn(`[OrderExecutor] Upstox deferred sync failed for ${result.orderId}: ${e.message}`);
        }
      }, 4_000);

      return { success: true, angelOrderId: result.orderId, firestoreOrderId, broker: 'upstox' };
    }
    // ─────────────────────────────────────────────────────────────────────

    // ── THIRD-PARTY BROKER PATHS ──────────────────────────────────────────
    // Dhan, Alice Blue, Kotak Neo, MStock, Shoonya share the same execution
    // contract: placeOrderForUser({ userId, creds, ...orderParams })
    // Returns { orderId }. We store it in angel_order_id for consistency.
    const _thirdPartyBrokers = {
      dhan:       { adapter: dhan,       buildCreds: (d) => ({ clientId: d.client_id, accessToken: d.access_token }) },
      alice_blue: { adapter: aliceblue,  buildCreds: (d) => ({ userSession: d.user_session, clientId: d.client_id ?? d.user_id ?? '' }) },
      kotak_neo:  { adapter: kotakneo,   buildCreds: (d) => ({ accessToken: d.access_token, ucc: d.client_id, mobile: d.mobile, mpin: d.pin, totpSecret: d.totp_secret }) },
      mstock:     { adapter: mstock,     buildCreds: (d) => ({ clientId: d.client_id, apiKey: d.api_key, password: d.password, totpSecret: d.totp_secret ?? null }) },
      shoonya:    { adapter: shoonya,    buildCreds: (d) => ({ appKey: d.app_key, secretCode: d.secret_code, userId: d.user_id, susertoken: d.susertoken, tokenExpiresAt: d.token_expires_at }) },
      zerodha:    { adapter: zerodha,    buildCreds: (d) => ({ apiKey: d.api_key, apiSecret: d.api_secret, accessToken: d.access_token, tokenExpiresAt: d.token_expires_at }) },
      fyers:      { adapter: fyers,      buildCreds: (d) => ({ appId: d.app_id, appSecret: d.app_secret, accessToken: d.access_token, tokenExpiresAt: d.token_expires_at }) },
      groww:      { adapter: groww,      buildCreds: (d) => ({ apiKey: d.api_key, apiSecret: d.api_secret }) },
    };

    if (_thirdPartyBrokers[brokerId]) {
      const { adapter, buildCreds } = _thirdPartyBrokers[brokerId];
      const creds = buildCreds(brokerData);

      // Alice Blue's new A3 API requires instrumentId (numeric scrip token).
      // Resolve it from the scrip master the same way Angel One does.
      let resolvedInstrumentId = null;
      if (brokerId === 'alice_blue') {
        const tokenResult = await findToken(symbol.toUpperCase(), exchange.toUpperCase());
        if (!tokenResult) {
          const tokenErr = `Alice Blue order failed: no instrument token found for ${symbol} on ${exchange}. ` +
            'Ensure the symbol is in the ScripMaster.';
          await orderRef.update({ status: 'rejected', rejection_reason: tokenErr, updated_at: admin.firestore.Timestamp.fromDate(new Date()) });
          throw new Error(tokenErr);
        }
        resolvedInstrumentId = tokenResult.token;
        console.log(`[OrderExecutor] Alice Blue instrumentId resolved: ${symbol} → ${resolvedInstrumentId}`);
      }

      const result = await adapter.placeOrderForUser({
        userId, creds,
        symbol:       symbol.toUpperCase(),
        exchange:     exchange.toUpperCase(),
        action:       action.toUpperCase(),
        orderType:    orderType.toUpperCase(),
        quantity,
        price:        Number(price ?? 0),
        triggerPrice: Number(triggerPrice ?? 0),
        productType,
        validity,
        ...(resolvedInstrumentId !== null && { instrumentId: resolvedInstrumentId }),
      });

      await orderRef.update({
        angel_order_id: result.orderId,
        status:         'open',
        updated_at:     admin.firestore.Timestamp.fromDate(new Date()),
      });

      console.log(`[OrderExecutor] ✅ ${brokerId} order placed for user ${userId}: ${action} ${quantity}×${symbol} — orderId=${result.orderId} firestoreId=${firestoreOrderId}`);

      // Deferred status sync — retries up to 3 times with increasing delays
      // so async rejections (exchange processing) are always captured.
      const _syncWithRetry = async (attempt = 1) => {
        try {
          const finalStatus = await adapter.getOrderStatus(result.orderId, userId, creds);
          if (!finalStatus) {
            // No status yet — retry if attempts remain
            if (attempt < 3) {
              setTimeout(() => _syncWithRetry(attempt + 1), attempt * 5_000);
            } else {
              console.warn(`[OrderExecutor] ${brokerId} deferred sync: no status after ${attempt} attempts for ${result.orderId}`);
            }
            return;
          }
          // Only update if status changed from current
          const current = (await orderRef.get()).data()?.status;
          if (current === finalStatus.status) return;
          const update = { status: finalStatus.status, updated_at: admin.firestore.Timestamp.fromDate(new Date()) };
          if (finalStatus.filledQty)       update.filled_qty        = finalStatus.filledQty;
          if (finalStatus.avgPrice)        update.avg_price         = finalStatus.avgPrice;
          if (finalStatus.rejectionReason) update.rejection_reason  = finalStatus.rejectionReason;
          await orderRef.update(update);
          console.log(`[OrderExecutor] ✅ ${brokerId} deferred status sync (attempt ${attempt}): ${result.orderId} → ${finalStatus.status}`);
        } catch (e) {
          console.warn(`[OrderExecutor] ${brokerId} deferred sync failed (attempt ${attempt}) for ${result.orderId}: ${e.message}`);
          if (attempt < 3) setTimeout(() => _syncWithRetry(attempt + 1), attempt * 5_000);
        }
      };
      setTimeout(() => _syncWithRetry(1), 4_000);

      return { success: true, angelOrderId: result.orderId, firestoreOrderId, broker: brokerId };
    }
    // ─────────────────────────────────────────────────────────────────────

    // ── Resolve instrument token ──────────────────────────────────────────
    // Angel One rejects orders without a valid symboltoken.
    // findToken() looks up the numeric token from the daily ScripMaster file.
    const result = await findToken(symbol.toUpperCase(), exchange.toUpperCase());
    if (!result) {
      const tokenErr = `No instrument token found for ${symbol} on ${exchange}. ` +
        'Ensure the symbol is in the ScripMaster and try again.';
      await orderRef.update({
        status:           'rejected',
        rejection_reason: tokenErr,
        updated_at:       admin.firestore.Timestamp.fromDate(new Date()),
      });
      console.error(`[OrderExecutor] ❌ Token lookup failed for ${symbol}/${exchange} (user ${userId})`);
      throw new Error(tokenErr);
    }

    const symbolToken    = result.token;
    const tradingSymbol  = result.tradingSymbol; // canonical AngelOne symbol e.g. RELIANCE-EQ

    const payload = {
      variety:         'NORMAL',
      tradingsymbol:   tradingSymbol,            // must match the ScripMaster symbol exactly
      symboltoken:     String(symbolToken),
      transactiontype: action.toUpperCase(),
      exchange:        exchange.toUpperCase(),
      ordertype:       orderType.toUpperCase(),
      producttype:     normProduct,
      duration:        normValidity,
      price:           String(price ?? 0),
      squareoff:       '0',
      stoploss:        '0',
      quantity:        String(quantity),
      triggerprice:    String(triggerPrice ?? 0),
    };

    console.log(
      `[OrderExecutor] Placing order: ${action} ${quantity}×${tradingSymbol} ` +
      `(token=${symbolToken}) @ ₹${price} | ${normProduct} ${normValidity} | user=${userId}`
    );

    // ── Place via the user's own session, capturing the FULL broker response ─
    // Raw axios (not _requestForUser) so HTTP status, content-type and the
    // untouched body are available for diagnostics when Angel One returns a
    // success-shaped response without an order id.
    const _placeOnce = (sess) => withProxyFallback(userId, sess.agent, (ag) =>
      axios({
        method:  'POST',
        url:     `${_angelBase(sess.egressIp)}/rest/secure/angelbroking/order/v1/placeOrder`,
        headers: _buildHeaders(sess.authToken, sess.apiKey, sess.egressIp),
        timeout: 15_000,
        data:    payload,
        ...(ag && { httpsAgent: ag }),
      })
    );

    let placeSession = await _getSessionForUser(userId, brokerData);
    let placeRes;
    let attempt = 0;
    // Up to two attempts: the first placement may fail with AG7002 while a
    // stale/concurrent session exists — one forced re-login clears it.
    for (;;) {
      attempt++;
      try {
        placeRes = await _placeOnce(placeSession);
      } catch (err) {
        if ((err.response?.status === 401 || err.response?.status === 403) && attempt < 2) {
          console.warn(`[OrderExecutor] HTTP ${err.response.status} on placement — re-login for ${userId}`);
          _invalidateSession(userId);
          placeSession = await _getSessionForUser(userId, brokerData);
          continue;
        }
        if (err.response?.status === 403) {
          const egressIp = placeSession?.egressIp ?? 'unknown';
          throw new Error(
            `Order blocked by Angel One: your server IP (${egressIp}) is not whitelisted. ` +
            `Go to Angel One app → My Profile → API → edit your API key → add IP ${egressIp} to the whitelist, then retry.`
          );
        }
        throw err;
      }

      const body0 = placeRes?.data;
      const rejected0 =
        body0?.status === false ||
        body0?.success === false;
      const code0 = body0?.errorCode ?? body0?.errorcode ?? '';
      if (rejected0 && code0 === 'AG7002' && attempt < 2) {
        console.warn(`[OrderExecutor] AG7002 on placement for ${userId} — forcing fresh session and retrying once`);
        _invalidateSession(userId);
        placeSession = await _getSessionForUser(userId, brokerData);
        continue;
      }
      break;
    }

    const body            = placeRes?.data;
    const angelHttpStatus = placeRes?.status ?? null;
    const angelContentType = placeRes?.headers?.['content-type'] ?? '';

    // Angel One placement signals failure via EITHER "status":false OR
    // "success":false (errorCode/message/data:"" — e.g. AG7002 IP rejections).
    // Treat both shapes as hard failures so rejections are surfaced, not
    // swallowed into phantom success-without-orderid orders.
    const angelFailed =
      body?.status === false ||
      body?.success === false ||
      (body?.errorCode != null && body?.orderid == null && body?.data?.orderid == null);
    if (angelFailed) {
      const code = body?.errorCode ?? body?.errorcode ?? '';
      const msg  = body?.message || 'Angel One API error';
      throw new Error(`Angel One error [${code}]: ${msg}`);
    }

    // Order-id extraction — probe every known Angel One response shape.
    const angelOrderId =
      body?.data?.orderid ??
      body?.data?.data?.orderid ??
      body?.data?.orderId ??
      body?.orderid ??
      null;

    const angelRaw = body == null
      ? '(empty body)'
      : (typeof body === 'string' ? body : JSON.stringify(body)).slice(0, 600);

    if (!angelOrderId) {
      console.error(
        `[OrderExecutor] ⚠️ Angel One success WITHOUT orderid — user=${userId} ` +
        `credSource=${placeSession.credSource ?? '?'} http=${angelHttpStatus} ` +
        `contentType=${angelContentType} raw=${angelRaw}`
      );
    }

    await orderRef.update({
      angel_order_id: angelOrderId,
      // Status stays 'pending' — Angel One accepted the placement request
      // but the order hasn't executed yet. syncOrderBook will update this
      // to 'open', 'complete', or 'rejected' once Angel One processes it.
      // Setting 'open' here caused false "filled" notifications when Angel One
      // asynchronously rejected the order after returning an order ID.
      status:         'pending',
      symbol_token:   String(symbolToken),
      updated_at:     admin.firestore.Timestamp.fromDate(new Date()),
    });

    // ── Deferred status confirmation ──────────────────────────────────────
    // Angel One processes market orders within ~2s. Schedule a sync 4s out
    // so the Firestore doc is updated with the real status (open/complete/
    // rejected) before the Cloud Function trigger fires its notification.
    // Fire-and-forget — don't await, don't block the placement response.
    setTimeout(async () => {
      try {
        if (angelOrderId) {
          await syncOrderBook(userId);
          console.log(`[OrderExecutor] ✅ Deferred status sync done for order ${angelOrderId} (user ${userId})`);
        }
      } catch (e) {
        console.warn(`[OrderExecutor] Deferred sync failed for ${angelOrderId}: ${e.message}`);
      }
    }, 4_000);

    console.log(
      `[OrderExecutor] ✅ Order placed for user ${userId}: ` +
      `${action} ${quantity}×${symbol} (token=${symbolToken}) @ ₹${price} ` +
      `${normProduct}/${normValidity} — angelId=${angelOrderId} firestoreId=${firestoreOrderId}`
    );

    // ── JWT claim echo (hashed — no secrets) ─────────────────────────────────
    // Angel One binds each session's order permissions to claims embedded in
    // the login JWT (api key / client code / expiry). When one session places
    // orders and an identical-credential session gets AG7002, comparing these
    // claim hashes across sessions isolates whether the tokens differ.
    const _jwtClaims = (() => {
      try {
        const parts = String(placeSession.authToken || '').split('.');
        if (parts.length < 2) return { jwtDecode: 'not-a-jwt' };
        const payload = JSON.parse(Buffer.from(parts[1], 'base64').toString('utf8'));
        const hash = (s) => require('crypto')
          .createHash('sha256').update(String(s ?? '')).digest('hex').slice(0, 12);
        return {
          jwtApiHash:    hash(payload.apikey ?? payload.apiKey ?? payload.appkey),
          jwtClientHash: hash(payload.clientcode ?? payload.clientCode ?? payload.sub ?? payload.user),
          jwtExp:        payload.exp ?? null,
          jwtKeys:       Object.keys(payload).slice(0, 12).join(','),
        };
      } catch (e) {
        return { jwtDecode: 'failed' };
      }
    })();

    return {
      success: true,
      angelOrderId,
      firestoreOrderId,
      // Always-on session fingerprint (hashed claims only) for cross-branch
      // comparison when diagnosing per-session broker rejections.
      ..._jwtClaims,
      // Diagnostics — echoed only when the broker did not return an id, so the
      // failing path is observable straight from the /place-order response
      // (no pm2 access needed).
      ...(!angelOrderId && {
        angelHttpStatus,
        angelContentType,
        angelRaw,
        credSource: placeSession.credSource ?? null,
      }),
    };
  } catch (err) {
    await orderRef.update({
      status:           'rejected',
      rejection_reason: err.message,
      updated_at:       admin.firestore.Timestamp.fromDate(new Date()),
    });
    console.error(`[OrderExecutor] ❌ placeOrder failed for user ${userId} / ${symbol}: ${err.message}`);
    throw err;
  }
}

// ── modifyOrder ───────────────────────────────────────────────────────────────

/**
 * Modify an open order. Requires userId to use the correct Angel One session.
 *
 * @param {object} opts
 * @param {string} opts.angelOrderId
 * @param {string} opts.orderType
 * @param {number} opts.quantity
 * @param {number} opts.price
 * @param {number} [opts.triggerPrice]
 * @param {string} opts.userId
 */
async function modifyOrder({ angelOrderId, orderType, quantity, price, triggerPrice = 0, userId }) {
  if (!angelOrderId || !orderType || !quantity || !userId) {
    throw new Error('modifyOrder: angelOrderId, orderType, quantity, and userId are required');
  }

  // modifyOrder is Angel One-specific. Upstox modify is not yet implemented.
  if (!(await _isAngelOneUser(userId))) {
    throw new Error('Modify order is not yet supported for Upstox. Please modify manually in the Upstox app.');
  }

  const payload = {
    variety:      'NORMAL',
    orderid:      String(angelOrderId),
    ordertype:    orderType.toUpperCase(),
    producttype:  'INTRADAY',
    duration:     'DAY',
    price:        String(price ?? 0),
    quantity:     String(quantity),
    triggerprice: String(triggerPrice ?? 0),
  };

  await _requestForUser(userId, 'POST', '/rest/secure/angelbroking/order/v1/modifyOrder', payload);

  try {
    const snap = await _db()
      .collection('orders')
      .where('angel_order_id', '==', String(angelOrderId))
      .limit(1)
      .get();

    if (!snap.empty) {
      await snap.docs[0].ref.update({
        order_type:    orderType.toUpperCase(),
        quantity:      Number(quantity),
        price:         Number(price ?? 0),
        trigger_price: Number(triggerPrice ?? 0),
        updated_at:    admin.firestore.Timestamp.fromDate(new Date()),
      });
    }
  } catch (fsErr) {
    console.warn(`[OrderExecutor] Firestore sync after modifyOrder failed: ${fsErr.message}`);
  }

  console.log(`[OrderExecutor] ✅ Order modified: ${angelOrderId} (user ${userId})`);
  return { success: true, angelOrderId };
}

// ── cancelOrder ───────────────────────────────────────────────────────────────

/**
 * Cancel an open order. Requires userId to use the correct Angel One session.
 *
 * @param {object} opts
 * @param {string} opts.angelOrderId
 * @param {string} opts.userId
 */
async function cancelOrder({ angelOrderId, userId }) {
  if (!angelOrderId || !userId) {
    throw new Error('cancelOrder: angelOrderId and userId are required');
  }

  const payload = {
    variety: 'NORMAL',
    orderid: String(angelOrderId),
  };

  // Paper trading: skip Angel One, just update Firestore status
  if (await _isPaperTrading()) {
    try {
      const snap = await _db().collection('orders')
        .where('angel_order_id', '==', String(angelOrderId)).limit(1).get();
      if (!snap.empty) {
        await snap.docs[0].ref.update({
          status:     'cancelled',
          updated_at: admin.firestore.Timestamp.fromDate(new Date()),
        });
      }
    } catch { /* ignore */ }
    console.log(`[OrderExecutor] 📄 PAPER cancel: ${angelOrderId} (user ${userId})`);
    return { success: true, angelOrderId };
  }

  // cancelOrder is Angel One-specific. Upstox cancel is not yet implemented.
  if (!(await _isAngelOneUser(userId))) {
    console.warn(`[OrderExecutor] cancelOrder: not supported for non-Angel-One user ${userId} — Upstox cancel TBD`);
    throw new Error('Cancel order is not yet supported for Upstox. Please cancel manually in the Upstox app.');
  }

  await _requestForUser(userId, 'POST', '/rest/secure/angelbroking/order/v1/cancelOrder', payload);

  try {
    const snap = await _db()
      .collection('orders')
      .where('angel_order_id', '==', String(angelOrderId))
      .limit(1)
      .get();

    if (!snap.empty) {
      await snap.docs[0].ref.update({
        status:     'cancelled',
        updated_at: admin.firestore.Timestamp.fromDate(new Date()),
      });
    }
  } catch (fsErr) {
    console.warn(`[OrderExecutor] Firestore sync after cancelOrder failed: ${fsErr.message}`);
  }

  console.log(`[OrderExecutor] ✅ Order cancelled: ${angelOrderId} (user ${userId})`);
  return { success: true, angelOrderId };
}

// ── getOrderStatus ────────────────────────────────────────────────────────────

/**
 * Fetch a single order's status from the user's Angel One order book.
 *
 * @param {string} angelOrderId
 * @param {string} userId
 * @returns {Promise<object|null>}
 */
async function getOrderStatus(angelOrderId, userId) {
  if (!angelOrderId || !userId) throw new Error('getOrderStatus: angelOrderId and userId are required');

  const res = await _requestForUser(userId, 'GET', '/rest/secure/angelbroking/order/v1/getOrderBook');
  const orders = res?.data || [];
  return orders.find(o => String(o.orderid) === String(angelOrderId)) || null;
}

// ── syncOrderBook ─────────────────────────────────────────────────────────────

/**
 * Fetch the user's full order book from Angel One and upsert into Firestore.
 *
 * @param {string} userId
 * @returns {Promise<{ synced: number }>}
 */
async function syncOrderBook(userId) {
  if (!userId) throw new Error('syncOrderBook: userId is required');

  // syncOrderBook is Angel One-specific. Skip gracefully for other brokers
  // (e.g. Upstox) so the order-book screen doesn't crash.
  if (!(await _isAngelOneUser(userId))) {
    console.log(`[OrderExecutor] syncOrderBook: skipping non-Angel-One user ${userId}`);
    return { synced: 0 };
  }

  const res = await _requestForUser(userId, 'GET', '/rest/secure/angelbroking/order/v1/getOrderBook');
  const orders = res?.data || [];

  if (!Array.isArray(orders) || orders.length === 0) {
    console.log(`[OrderExecutor] syncOrderBook: no orders for user ${userId}`);
    return { synced: 0 };
  }

  const db  = _db();
  const now = admin.firestore.Timestamp.fromDate(new Date());

  const _normalizeStatus = (s = '') =>
    ({ complete: 'complete', open: 'open', cancelled: 'cancelled', rejected: 'rejected', pending: 'pending' })[s.toLowerCase()] || s.toLowerCase();

  let synced = 0;

  for (const o of orders) {
    if (!o.orderid) continue;

    const angelOrderId   = String(o.orderid);
    const normalStatus   = _normalizeStatus(o.status);
    const filledQty      = Number(o.filledshares || 0);
    const avgPrice       = Number(o.averageprice || 0);
    const rejectionText  = o.text || null;

    // Look up the Firestore doc that placeOrder() created for this angel order id.
    // placeOrder uses an auto-generated doc id and stores angel_order_id as a field,
    // so we query by field to find it and update in place — this is the same doc
    // that onOrderStatusChanged watches, so the Cloud Function will fire correctly.
    const snap = await db.collection('orders')
      .where('user_id',        '==', userId)
      .where('angel_order_id', '==', angelOrderId)
      .limit(1)
      .get();

    if (!snap.empty) {
      // Update the existing doc — preserves the doc ID and all fields placeOrder set.
      await snap.docs[0].ref.update({
        status:           normalStatus,
        filled_qty:       filledQty,
        avg_price:        avgPrice,
        rejection_reason: rejectionText,
        updated_at:       now,
      });
    } else {
      // No matching doc from placeOrder (e.g. order placed directly in Angel One app,
      // or doc predates this version). Create a new doc keyed by userId_angelOrderId
      // so it's visible in the order book screen.
      const docId = `${userId}_${angelOrderId}`;
      await db.collection('orders').doc(docId).set({
        user_id:          userId,
        angel_order_id:   angelOrderId,
        symbol:           o.tradingsymbol   || '',
        exchange:         o.exchange        || '',
        action:           o.transactiontype || '',
        order_type:       o.ordertype       || '',
        quantity:         Number(o.quantity    || 0),
        price:            Number(o.price       || 0),
        trigger_price:    Number(o.triggerprice || 0),
        filled_qty:       filledQty,
        avg_price:        avgPrice,
        status:           normalStatus,
        rejection_reason: rejectionText,
        product:          o.producttype || 'INTRADAY',
        variety:          o.variety     || 'NORMAL',
        placed_at:        o.ordertime
          ? admin.firestore.Timestamp.fromDate(new Date(o.ordertime))
          : now,
        updated_at:       now,
      }, { merge: true });
    }

    synced++;
  }

  console.log(`[OrderExecutor] syncOrderBook: synced ${synced} order(s) for user ${userId}`);
  return { synced };
}

// ── exports ───────────────────────────────────────────────────────────────────

module.exports = {
  placeOrder,
  modifyOrder,
  cancelOrder,
  getOrderStatus,
  syncOrderBook,
  invalidatePaperTradingCache,
  invalidateSession: _invalidateSession,
};
