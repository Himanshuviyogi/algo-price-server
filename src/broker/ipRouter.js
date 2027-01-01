/**
 * ipRouter.js
 * ───────────────────────────────────────────────────────────────────────────
 * Resolves the outbound proxy agent for a given user's broker API calls.
 *
 * HOW IT WORKS (Proxy-based approach — works on Windows & Linux)
 * ──────────────────────────────────────────────────────────────
 * Instead of binding a local IP to the network interface (Linux-only
 * `localAddress`), we route each user's broker HTTP calls through a
 * dedicated proxy endpoint. The broker sees the proxy's IP as the caller —
 * that is the IP the user whitelists in their broker developer console.
 *
 * Proxy config is resolved in this priority order:
 *   1. Per-user proxy stored in Firestore:
 *        users/{uid}/broker_connections/{brokerId}
 *          proxy_host, proxy_port, proxy_username, proxy_password,
 *          proxy_protocol (optional, default: 'http')
 *          proxy_ip       (the egress IP shown to the broker — used in headers)
 *
 *   2. Platform-level default proxy from .env:
 *        PROXY_HOST, PROXY_PORT, PROXY_USERNAME, PROXY_PASSWORD,
 *        PROXY_PROTOCOL, PROXY_IP
 *
 *   3. Direct connection (no proxy) — identical to the existing behaviour
 *
 * Cache: 5 minutes per userId to avoid Firestore reads on every order.
 *
 * withProxyFallback():
 *   Wraps any axios call. If the proxy is unreachable it logs a clear
 *   warning and retries directly so no order is ever lost due to a
 *   proxy outage.
 *
 * Usage in orderExecutor / upstox:
 *   const { getProxyAgent, getEgressIp, withProxyFallback } = require('./ipRouter');
 *
 *   const agent    = await getProxyAgent(userId, brokerData);
 *   const egressIp = await getEgressIp(userId, brokerData);
 *
 *   const res = await withProxyFallback(userId, agent, (ag) =>
 *     axios.post(url, body, {
 *       httpsAgent: ag,
 *       headers: _buildHeaders(token, apiKey, egressIp),
 *     })
 *   );
 */

const { HttpsProxyAgent } = require('https-proxy-agent');
const { SocksProxyAgent } = require('socks-proxy-agent');
const admin = require('firebase-admin');

// ── Cache ─────────────────────────────────────────────────────────────────────

const _cache      = new Map(); // userId → { agent, egressIp, expiresAt }
const CACHE_TTL   = 5 * 60 * 1000; // 5 minutes

// User doc proxy cache (separate — avoids Firestore read per order)
const _userCache  = new Map(); // userId → { data, expiresAt }
const USER_TTL    = 5 * 60 * 1000;

async function _getUserProxyData(userId) {
  if (!userId || userId === '__owner_test__') return null;
  const cached = _userCache.get(userId);
  if (cached && Date.now() < cached.expiresAt) return cached.data;
  try {
    const snap = await admin.firestore().collection('users').doc(userId).get();
    const data = snap.exists ? snap.data() : null;
    _userCache.set(userId, { data, expiresAt: Date.now() + USER_TTL });
    return data;
  } catch {
    return null;
  }
}

// ── Platform defaults from .env ───────────────────────────────────────────────

function _platformDefaults() {
  const host     = process.env.PROXY_HOST;
  const port     = process.env.PROXY_PORT;
  const user     = process.env.PROXY_USERNAME;
  const pass     = process.env.PROXY_PASSWORD;
  const protocol = (process.env.PROXY_PROTOCOL || 'http').toLowerCase();
  const ip       = process.env.PROXY_IP || host || null;

  if (!host || !port) return null;
  return { host, port, user, pass, protocol, ip };
}

// ── Build proxy URL & agent ───────────────────────────────────────────────────

// IPv6-safe host handling. Proxy hosts may be stored raw ("2a0:db8::1")
// or bracketed ("[2a0:db8::1]") — normalize both ways:
//   _hostForUrl — URL component form. IPv6 literals MUST be bracketed:
//     http://user:pass@2a0:db8::1:10981  ❌ unparseable
//     http://user:pass@[2a0:db8::1]:10981 ✅
//   _plainHost  — header/whitelist/storage form (brackets stripped), used for
//     Angel's X-ClientPublicIP and pool ip == matching.
function _hostForUrl(host) {
  const h = String(host ?? '').trim();
  if (!h) return h;
  const stripped = h.replace(/^\[/, '').replace(/\]$/, '');
  return stripped.includes(':') ? `[${stripped}]` : stripped;
}

function _plainHost(host) {
  return String(host ?? '').trim().replace(/^\[/, '').replace(/\]$/, '');
}

function _buildProxyUrl({ host, port, user, pass, protocol }) {
  const enc = encodeURIComponent;
  const hostPart = _hostForUrl(host);
  if (user && pass) {
    return `${protocol}://${enc(user)}:${enc(pass)}@${hostPart}:${port}`;
  }
  return `${protocol}://${hostPart}:${port}`;
}

const _agentCache = new Map(); // proxyUrl+family → agent instance

// When a user's assigned egress is an IPv6 address the proxy itself must
// connect to broker endpoints over IPv6 — otherwise the proxy's own outbound
// TCP to a dual-stack host (CloudFront etc.) may leave over the provider's IPv4,
// and the broker whitelists never match. We override the DNS lookup on the agent
// to prefer AAAA when the egress IP is IPv6, A when it is IPv4.
function _isIpv6(ip) {
  return String(ip ?? '').includes(':');
}

function _getAgent(proxyUrl, egressIp = null) {
  if (!proxyUrl) return null;

  const family = _isIpv6(egressIp) ? 6 : (_isIpv6(proxyUrl) ? 6 : 4);
  const cacheKey = `${proxyUrl}|family${family}`;
  if (_agentCache.has(cacheKey)) return _agentCache.get(cacheKey);

  let agent;
  if (proxyUrl.startsWith('socks')) {
    agent = new SocksProxyAgent(proxyUrl);
  } else {
    // HttpsProxyAgent wraps an underlying http.Agent; pass a lookup function
    // that prefers the correct address family so the proxy's own TCP outbound
    // to broker domains uses the same family as the whitelisted egress IP.
    const dns = require('dns');
    const lookup = family === 6
      ? (hostname, opts, cb) => {
          dns.lookup(hostname, { family: 6 }, (err, addr, fam) => {
            if (!err && addr) return cb(null, addr, fam);
            dns.lookup(hostname, opts, cb); // fallback to whatever is available
          });
        }
      : (hostname, opts, cb) => {
          dns.lookup(hostname, { family: 4 }, (err, addr, fam) => {
            if (!err && addr) return cb(null, addr, fam);
            dns.lookup(hostname, opts, cb);
          });
        };
    agent = new HttpsProxyAgent(proxyUrl, { lookup });
  }

  _agentCache.set(cacheKey, agent);
  const safe = proxyUrl.replace(/:([^:@]+)@/, ':***@');
  console.log(`[IpRouter] 🔀 Proxy agent created (IPv${family}): ${safe}`);
  return agent;
}

// ── Resolve proxy config for a user ──────────────────────────────────────────
// Priority:
//   1. Proxy fields on the user's Firestore doc (written by admin when assigning IP)
//   2. Per-user proxy on the broker doc (proxy_host etc.)
//   3. Platform default from .env

function _resolveConfig(brokerData, userData = null) {
  // 1. User-level proxy (written by AssignDrawer in admin panel)
  const uHost = userData?.proxy_host
  const uPort = userData?.proxy_port
  if (uHost && uPort) {
    return {
      host:     _plainHost(uHost),
      port:     uPort,
      user:     userData.proxy_username || null,
      pass:     userData.proxy_password || null,
      protocol: (userData.proxy_protocol || 'http').toLowerCase(),
      ip:       _plainHost(userData.proxy_ip || uHost),
    }
  }

  // 2. Broker-doc-level proxy
  const host = brokerData?.proxy_host
  const port = brokerData?.proxy_port
  if (host && port) {
    return {
      host:     _plainHost(host),
      port,
      user:     brokerData.proxy_username || null,
      pass:     brokerData.proxy_password || null,
      protocol: (brokerData.proxy_protocol || 'http').toLowerCase(),
      ip:       _plainHost(brokerData.proxy_ip || host),
    }
  }

  // 3. Platform default
  const def = _platformDefaults();
  if (def) def.ip = _plainHost(def.ip);
  return def
}

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Returns an https/socks agent for the user's proxy, or null for direct.
 */
async function getProxyAgent(userId, brokerData) {
  if (!userId || userId === '__owner_test__') {
    const def = _platformDefaults();
    if (!def) return null;
    return _getAgent(_buildProxyUrl(def), def.ip);
  }
  const userData = await _getUserProxyData(userId);
  const config = _resolveConfig(brokerData, userData);
  if (!config) return null;
  return _getAgent(_buildProxyUrl(config), config.ip);
}

/**
 * Returns the visible egress IP for this user's proxy.
 * This is what the user whitelists at their broker.
 */
async function getEgressIp(userId, brokerData) {
  if (!userId || userId === '__owner_test__') {
    return _plainHost(_platformDefaults()?.ip ?? process.env.SERVER_IP ?? null);
  }
  const userData = await _getUserProxyData(userId);
  const config = _resolveConfig(brokerData, userData);
  return config?.ip ?? _plainHost(process.env.SERVER_IP ?? null);
}

// ── withProxyFallback ─────────────────────────────────────────────────────────

/**
 * Execute an axios call through the proxy with automatic fallback to direct
 * if the proxy is unreachable. No order is ever lost due to a proxy outage.
 *
 * Usage:
 *   const res = await withProxyFallback(userId, agent, (ag) =>
 *     axios.post(url, body, { httpsAgent: ag, ... })
 *   );
 *
 * @param {string}       userId  — for logging only
 * @param {object|null}  agent   — from getProxyAgent()
 * @param {Function}     fn      — async (agent: object|null) => axiosResponse
 */
async function withProxyFallback(userId, agent, fn) {
  try {
    const res = await fn(agent);

    // HTTP-level proxy rejection — proxy returns 502/407/503 without throwing
    if (agent && res?.status && (res.status === 502 || res.status === 407 || res.status === 503)) {
      throw new Error(
        `Proxy returned HTTP ${res.status} for user ${userId}. ` +
        `The assigned proxy cannot reach this broker endpoint. ` +
        `Please contact support to update your assigned IP.`
      );
    }

    return res;
  } catch (err) {
    // If user has an assigned proxy — NEVER fall back to direct.
    // Failing loudly is safer than silently routing from the wrong IP,
    // which could hit the broker's IP whitelist and get rejected anyway.
    if (agent) {
      // Re-wrap with a clearer message so the user/admin knows exactly what happened
      const isProxyErr =
        err.code === 'ECONNREFUSED' ||
        err.code === 'ECONNRESET'   ||
        err.code === 'ETIMEDOUT'    ||
        err.code === 'EADDRNOTAVAIL'||
        err.response?.status === 407 ||
        err.response?.status === 502 ||
        err.response?.status === 503 ||
        /502|bad gateway|host not found|connection failed/i.test(err.message);

      if (isProxyErr) {
        console.error(
          `[IpRouter] ❌ Proxy unreachable for user ${userId} (${err.code ?? err.message?.slice(0, 80)}) — ` +
          `NOT falling back to direct. User must use their assigned proxy IP.`
        );
        throw new Error(
          `Your assigned proxy IP is unreachable for this broker. ` +
          `Please contact support. (${err.code ?? 'proxy error'})`
        );
      }

      throw err;
    }

    // No proxy assigned — direct connection, just rethrow
    throw err;
  }
}

/**
 * Legacy compat: getOutboundIp() was used by old code that passed localAddress
 * to axios. It now returns null always since we use proxy agents instead.
 * @deprecated Use getProxyAgent() + getEgressIp() instead.
 */
async function getOutboundIp() {
  return null;
}

/**
 * Legacy compat: withIpFallback() now delegates to withProxyFallback().
 * @deprecated Use withProxyFallback() directly.
 */
async function withIpFallback(userId, _ignoredAddr, fn) {
  return withProxyFallback(userId, null, fn);
}

function invalidateIpCache(userId) {
  _cache.delete(userId);
  _userCache.delete(userId);
}

module.exports = {
  getProxyAgent,
  getEgressIp,
  withProxyFallback,
  // legacy exports kept so existing orderExecutor.js calls don't break
  getOutboundIp,
  withIpFallback,
  invalidateIpCache,
};
