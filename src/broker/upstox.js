/**
 * upstox.js — Upstox broker adapter (per-user credential edition)
 * ────────────────────────────────────────────────────────────────
 * Implements the same per-user execution contract as orderExecutor's
 * Angel One path, but against the Upstox v2 REST API:
 *
 *   • Auth  : POST /v2/totp-login/authorization/token
 *             (app API key header + user's PIN + TOTP secret)
 *   • Orders: POST /v2/order/place   (instrument_token from BOD master)
 *   • Verify: GET /v2/user/profile
 *
 * Credential shape stored in Firestore per user (broker doc id 'upstox'):
 *   { api_key, pin, totp_secret }   [+ runtime: access_token, user_id ]
 *
 * Token lifetime: an Upstox access token is valid until 03:30 AM IST the
 * following day, so the session cache TTL is computed from that wall clock
 * rather than a fixed offset.
 */

const axios     = require('axios');
const crypto    = require('crypto');
const zlib      = require('zlib');
const speakeasy = require('speakeasy');
const { getOutboundIp, withIpFallback } = require('./ipRouter');

const UPSTOX_BASE   = 'https://api.upstox.com';
const MASTER_URL    = 'https://assets.upstox.com/market-quote/instruments/exchange/complete.json.gz';
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

// ── Session cache (per userId) ───────────────────────────────────────────────

const _sessionCache = new Map();

const _credsFingerprint = (c) => crypto
  .createHash('sha256')
  .update(`${c.apiKey}|${c.pin}|${c.totpSecret}`)
  .digest('hex')
  .slice(0, 16);

/** Milliseconds until the next 03:30 AM IST boundary (Upstox token expiry). */
function _msUntilNextTokenExpiry() {
  const istNow = new Date(Date.now() + IST_OFFSET_MS);
  const target = new Date(istNow.getTime());
  target.setUTCHours(3, 30, 0, 0);
  if (istNow.getTime() >= target.getTime()) target.setUTCDate(target.getUTCDate() + 1);
  // Guard: never cache longer than ~6h regardless of clock skew.
  return Math.max(60_000, Math.min(target.getTime() - istNow.getTime(), 6 * 60 * 60 * 1000));
}

// ── Login ─────────────────────────────────────────────────────────────────────

/**
 * Exchange the user's app API key + PIN + TOTP secret for an access token.
 * Returns { accessToken, userId, userName, email } or throws.
 *
 * @param {{ apiKey: string, pin: string, totpSecret: string }} creds
 */
async function loginWithTotp({ apiKey, pin, totpSecret }, localAddress = null) {
  if (!apiKey || !pin || !totpSecret) {
    throw new Error('Upstox credentials incomplete — api_key, pin and totp_secret are required');
  }

  const totp = speakeasy.totp({ secret: totpSecret, encoding: 'base32' });

  let res;
  try {
    res = await axios.post(
      `${UPSTOX_BASE}/v2/totp-login/authorization/token`,
      { totp, pin: String(pin) },
      {
        headers: {
          'Content-Type': 'application/json',
          'Accept':       'application/json',
          'x-api-key':    apiKey,
        },
        timeout: 15_000,
        validateStatus: () => true,
        ...(localAddress && { localAddress }),
      }
    );
  } catch (netErr) {
    throw new Error(`Upstox login network error: ${netErr.message}`);
  }

  const d = res.data;
  if (res.status >= 400 || !d?.access_token) {
    // Extract the most descriptive message Upstox provides
    const msg =
      d?.message ??
      d?.error?.message ??
      d?.errors?.[0]?.message ??
      (d ? JSON.stringify(d).slice(0, 200) : `HTTP ${res.status}`);
    throw new Error(`Upstox login failed: ${msg}`);
  }

  return {
    accessToken: d.access_token,
    userId:      d.user_id   ?? null,
    userName:    d.user_name ?? null,
    email:       d.email     ?? null,
  };
}

/** Verify a token by fetching the profile. Returns { user_id, user_name } or throws. */
async function getProfile(accessToken) {
  const res = await axios.get(`${UPSTOX_BASE}/v2/user/profile`, {
    headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
    timeout: 15_000,
  });
  const d = res.data?.data ?? {};
  return { user_id: d.user_id ?? null, user_name: d.user_name ?? null };
}

// ── Session resolution ────────────────────────────────────────────────────────

function invalidateSession(userId) {
  _sessionCache.delete(userId);
}

/**
 * Returns a valid Upstox access token for the user, logging in if needed.
 * Re-logins whenever the stored credentials change (fingerprint mismatch).
 */
async function getSessionForUser(userId, creds) {
  const fp = _credsFingerprint(creds);
  const cached = _sessionCache.get(userId);
  if (cached && Date.now() < cached.expiresAt && cached.credsHash === fp) {
    return cached.accessToken;
  }

  // Resolve outbound IP once per session — cached 5 min by ipRouter
  const localAddress = await getOutboundIp(userId);

  const session = await withIpFallback(userId, localAddress, (addr) =>
    loginWithTotp(creds, addr)
  );

  // After withIpFallback, the cache may have been updated to null if
  // EADDRNOTAVAIL was hit — re-read so we store the effective address.
  const effectiveAddr = await getOutboundIp(userId); // cache hit — no Firestore read

  _sessionCache.set(userId, {
    accessToken:  session.accessToken,
    credsHash:    fp,
    localAddress: effectiveAddr,
    expiresAt:    Date.now() + _msUntilNextTokenExpiry(),
  });

  console.log(
    `[Upstox] ✅ Session ${cached ? 'rebuilt (credentials changed)' : 'created'} ` +
    `for user ${userId}${session.userId ? ` — client ${session.userId}` : ''}` +
    (effectiveAddr ? ` outboundIp=${effectiveAddr}` : '')
  );
  return session.accessToken;
}

// ── Instrument master ─────────────────────────────────────────────────────────
// The place-order API needs an instrument_token of the form
// "NSE_EQ|<ISIN>". We index the daily BOD master file by trading symbol.

let _master = { expiresAt: 0, bySymbol: new Map() };

async function _loadMaster(force = false) {
  if (!force && Date.now() < _master.expiresAt) return _master.bySymbol;

  const res = await axios.get(MASTER_URL, {
    responseType: 'arraybuffer',
    timeout: 60_000,
  });

  const json = JSON.parse(zlib.gunzipSync(Buffer.from(res.data)).toString('utf8'));

  const bySymbol = new Map();
  for (const row of json) {
    const key     = row.instrument_key ?? row.instrument_token;
    const seg     = row.segment ?? '';
    const symbol  = (row.trading_symbol ?? row.tradingsymbol ?? '').toUpperCase();
    if (!key || !symbol) continue;
    // Only equity cash segments, preferring NSE when both exchanges list a symbol.
    if (seg !== 'NSE_EQ' && seg !== 'BSE_EQ') continue;
    if (!bySymbol.has(symbol) || seg === 'NSE_EQ') bySymbol.set(symbol, key);
  }

  _master = { expiresAt: Date.now() + 12 * 60 * 60 * 1000, bySymbol };
  console.log(`[Upstox] 📦 Loaded instrument master (${bySymbol.size} equity symbols)`);
  return bySymbol;
}

/**
 * Resolve an Upstox instrument_token for a symbol like "RELIANCE" or
 * "RELIANCE-EQ" (NSE). Returns the token string or null.
 */
async function findInstrumentToken(symbol) {
  const raw = String(symbol ?? '').toUpperCase();
  const candidates = [raw, raw.replace(/-EQ$/, '')];
  try {
    const map = await _loadMaster();
    for (const c of candidates) if (map.has(c)) return map.get(c);
  } catch (err) {
    console.error('[Upstox] instrument master load failed:', err.message);
    return null;
  }
  return null;
}

// ── Order placement ────────────────────────────────────────────────────────────

/** True when NSE cash market is open (9:15 AM – 3:30 PM IST, Mon–Fri). */
function _isMarketOpen() {
  const IST = new Date(Date.now() + 5.5 * 60 * 60 * 1000);
  const day = IST.getUTCDay();
  if (day === 0 || day === 6) return false; // weekend
  const totalMin = IST.getUTCHours() * 60 + IST.getUTCMinutes();
  return totalMin >= 555 && totalMin < 930; // 9:15 AM – 3:30 PM
}

/** Map our internal product codes to Upstox product codes (I / D / MTF). */
function _mapProduct(productType = 'MIS') {
  const p = String(productType).toUpperCase();
  if (p === 'CNC' || p === 'DELIVERY' || p === 'NRML' || p === 'CARRYFORWARD') return 'D';
  if (p === 'MTF') return 'MTF';
  return 'I'; // MIS / INTRADAY / anything else → intraday
}

/**
 * Place an order as the given Upstox-connected user.
 *
 * @param {object} opts
 * @param {string} opts.userId         Firebase uid (session cache key)
 * @param {{ apiKey, pin, totpSecret }} opts.creds
 * @param {string} opts.symbol         e.g. RELIANCE (NSE equity)
 * @param {string} opts.action         BUY | SELL
 * @param {string} opts.orderType     MARKET | LIMIT | SL | SL-M
 * @param {number} opts.quantity
 * @param {number} [opts.price]
 * @param {number} [opts.triggerPrice]
 * @param {string} [opts.productType]  CNC | MIS | NRML
 * @param {string} [opts.validity]     DAY | IOC
 * @returns {Promise<{ orderId: string }>}
 */
async function placeOrderForUser({
  userId, creds, symbol, action, orderType, quantity,
  price = 0, triggerPrice = 0, productType = 'MIS', validity = 'DAY',
}) {
  const instrumentToken = await findInstrumentToken(symbol);
  if (!instrumentToken) {
    throw new Error(`Upstox: no instrument token found for ${symbol}`);
  }

  const isMarket = String(orderType).toUpperCase() === 'MARKET';
  const isSL     = String(orderType).toUpperCase() === 'SL' ||
                   String(orderType).toUpperCase() === 'SL-M';
  const isAmo    = !_isMarketOpen();

  if (isAmo) {
    console.log(`[Upstox] Market closed — placing as AMO for ${userId}`);
  }

  const body = {
    quantity:           Number(quantity),
    product:            _mapProduct(productType),
    validity:           'DAY',
    price:              isMarket ? 0 : Number(price ?? 0),
    instrument_token:   instrumentToken,
    order_type:         String(orderType).toUpperCase(),
    transaction_type:   String(action).toUpperCase(),
    disclosed_quantity: 0,
    trigger_price:      isSL ? Number(triggerPrice ?? 0) : 0,
    is_amo:             isAmo,
  };

  const _placeOnce = (token) => withIpFallback(userId, _sessionCache.get(userId)?.localAddress ?? null, (addr) =>
    axios.post(
      `${UPSTOX_BASE}/v2/order/place`,
      body,
      {
        headers: {
          'Content-Type':  'application/json',
          'Accept':        'application/json',
          'Authorization': `Bearer ${token}`,
        },
        timeout: 15_000,
        validateStatus: () => true,
        ...(addr && { localAddress: addr }),
      }
    )
  );

  // Up to two attempts — an expired token surfaces as HTTP 401/403.
  let accessToken = await getSessionForUser(userId, creds);
  let res;
  for (let attempt = 1; ; attempt++) {
    try {
      res = await _placeOnce(accessToken);
    } catch (netErr) {
      // True network failure (timeout, DNS)
      throw new Error(`Upstox network error on order placement: ${netErr.message}`);
    }

    // Retry on token expiry
    if ((res.status === 401 || res.status === 403) && attempt < 2) {
      console.warn(`[Upstox] HTTP ${res.status} on placement — re-login for ${userId}`);
      invalidateSession(userId);
      accessToken = await getSessionForUser(userId, creds);
      continue;
    }
    break;
  }

  const d = res.data;

  // HTTP 4xx/5xx or Upstox-level rejection — extract the real reason
  if (res.status >= 400 || d?.status !== 'success' || !d?.data?.order_id) {
    const msg =
      d?.message ??
      d?.errors?.[0]?.message ??
      d?.error?.message ??
      (d ? JSON.stringify(d).slice(0, 300) : `HTTP ${res.status}`);
    throw new Error(`Upstox order rejected: ${msg}`);
  }

  console.log(
    `[Upstox] ✅ Order placed for user ${userId}: ` +
    `${action} ${quantity}×${symbol} (${instrumentToken}) @ ₹${price} → orderId=${d.data.order_id}`
  );
  return { orderId: String(d.data.order_id) };
}

// ── getOrderStatus ────────────────────────────────────────────────────────────

/**
 * Fetch the final status of a single order from Upstox.
 * Returns { status, rejectionReason } or null if not found.
 *
 * Upstox statuses: open, complete, cancelled, rejected, trigger pending,
 * modify pending, cancel pending, etc.
 */
async function getOrderStatus(orderId, userId, creds) {
  const accessToken  = await getSessionForUser(userId, creds);
  const localAddress = _sessionCache.get(userId)?.localAddress ?? null;
  try {
    const res = await withIpFallback(userId, localAddress, (addr) =>
      axios.get(
        `${UPSTOX_BASE}/v2/order/details`,
        {
          params:  { order_id: String(orderId) },
          headers: {
            Authorization: `Bearer ${accessToken}`,
            Accept:        'application/json',
          },
          timeout: 10_000,
          ...(addr && { localAddress: addr }),
        }
      )
    );
    const o = res.data?.data;
    if (!o) return null;

    const raw    = (o.status ?? '').toLowerCase();
    const status = raw.includes('reject') ? 'rejected'
                 : raw.includes('complet') || raw.includes('traded') ? 'complete'
                 : raw.includes('cancel') ? 'cancelled'
                 : raw.includes('open') || raw.includes('trigger') ? 'open'
                 : raw;

    return {
      status,
      avgPrice:        o.average_price ?? o.price ?? 0,
      filledQty:       o.filled_quantity ?? 0,
      rejectionReason: o.status_message ?? o.rejection_reason ?? null,
    };
  } catch (err) {
    console.warn(`[Upstox] getOrderStatus failed for ${orderId}: ${err.message}`);
    return null;
  }
}

module.exports = {
  loginWithTotp,
  getProfile,
  getSessionForUser,
  invalidateSession,
  findInstrumentToken,
  placeOrderForUser,
  getOrderStatus,
};
