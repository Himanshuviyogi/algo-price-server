/**
 * ipRouter.js
 * ───────────
 * Shared helper that resolves the outbound IP address to use for a given
 * user's broker API calls.
 *
 * Returns the IP string stored in users/{uid}.assigned_ip, or null when:
 *   - the user has no assigned IP yet
 *   - the Firestore read fails for any reason
 *
 * Callers pass the returned value as axios `localAddress`. When it is null
 * or undefined, axios does not set localAddress at all and the OS picks the
 * default outbound interface — identical to the existing behaviour.
 *
 * Cache: 5 minutes per userId so repeated order placements in the same
 * session don't each hit Firestore. The cache is invalidated automatically
 * when the TTL expires, or manually via invalidateIpCache(userId).
 *
 * EADDRNOTAVAIL handling:
 *   withIpFallback(userId, fn) wraps any axios call. If the OS rejects the
 *   bind because the IP isn't configured on the interface yet, it logs a
 *   clear warning, marks the IP as unavailable for 1 minute, and retries
 *   the call without localAddress so the order still goes through on the
 *   server's default IP. No order is ever lost because of a missing VPS
 *   interface.
 */

const admin = require('firebase-admin');

// ── In-memory cache ───────────────────────────────────────────────────────────
// { [userId]: { ip: string | null, expiresAt: number } }

const _cache = new Map();
const CACHE_TTL_MS       = 5 * 60 * 1000;  // 5 minutes — normal TTL
const UNAVAIL_TTL_MS     = 1 * 60 * 1000;  // 1 minute  — after EADDRNOTAVAIL

// ── getOutboundIp ─────────────────────────────────────────────────────────────

/**
 * Resolve the outbound IP for a user.
 *
 * @param {string} userId  — Firebase UID
 * @returns {Promise<string|null>}  IP string like "1.2.3.5", or null
 */
async function getOutboundIp(userId) {
  if (!userId || userId === '__owner_test__') return null;

  const cached = _cache.get(userId);
  if (cached && Date.now() < cached.expiresAt) {
    return cached.ip;
  }

  try {
    const snap = await admin.firestore()
      .collection('users')
      .doc(userId)
      .get();

    const ip = snap.data()?.assigned_ip ?? null;

    _cache.set(userId, { ip, expiresAt: Date.now() + CACHE_TTL_MS });

    if (ip) {
      console.log(`[IpRouter] User ${userId} → outbound IP: ${ip}`);
    }

    return ip;
  } catch (err) {
    // Non-fatal — fall back to server default IP silently
    console.warn(`[IpRouter] Could not read assigned_ip for ${userId}: ${err.message} — using server default`);
    return null;
  }
}

// ── withIpFallback ────────────────────────────────────────────────────────────

/**
 * Execute an axios call that may use a specific outbound IP, with automatic
 * fallback to the server's default IP if the OS rejects the bind.
 *
 * Usage:
 *   const res = await withIpFallback(userId, assignedIp, (localAddr) =>
 *     axios.post(url, body, { ...opts, ...(localAddr && { localAddress: localAddr }) })
 *   );
 *
 * @param {string}          userId      — Firebase UID (for logging)
 * @param {string|null}     assignedIp  — IP from getOutboundIp(), or null
 * @param {Function}        fn          — async (localAddress: string|null) => axiosResponse
 * @returns {Promise<*>}    The axios response from fn
 */
async function withIpFallback(userId, assignedIp, fn) {
  try {
    return await fn(assignedIp);
  } catch (err) {
    // EADDRNOTAVAIL  — IP not configured on the network interface
    // EADDRNOTAVAIL is the Node.js / POSIX code; some systems emit EINVAL
    const isBindErr = err.code === 'EADDRNOTAVAIL' || err.code === 'EINVAL';

    if (assignedIp && isBindErr) {
      console.error(
        `[IpRouter] ⚠️  EADDRNOTAVAIL for ${assignedIp} (user ${userId}) — ` +
        `IP not configured on this VPS interface. ` +
        `Falling back to server default IP for this call. ` +
        `Add the IP with: ip addr add ${assignedIp}/24 dev eth0`
      );

      // Short-circuit the cache for this user so we don't keep retrying the
      // broken IP on every order. After 1 minute we re-check Firestore in
      // case the interface was brought up in the meantime.
      _cache.set(userId, { ip: null, expiresAt: Date.now() + UNAVAIL_TTL_MS });

      // Retry without localAddress — uses the server's default outbound IP
      return await fn(null);
    }

    // Any other error — rethrow unchanged so caller's existing handling applies
    throw err;
  }
}

// ── invalidateIpCache ─────────────────────────────────────────────────────────

/**
 * Force the next getOutboundIp call to re-read Firestore.
 * Call this after admin assigns or revokes a user's IP.
 *
 * @param {string} userId
 */
function invalidateIpCache(userId) {
  _cache.delete(userId);
}

module.exports = { getOutboundIp, withIpFallback, invalidateIpCache };
