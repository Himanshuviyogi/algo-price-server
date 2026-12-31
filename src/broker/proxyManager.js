/**
 * proxyManager.js
 * ───────────────────────────────────────────────────────────────────────────
 * Manages per-user proxy agents for broker API calls.
 *
 * Each user can have a dedicated egress IP via a proxy endpoint stored in
 * Firestore at:
 *   users/{uid}/broker_connections/{brokerId}
 *     proxy_host     : '79.182.54.71'
 *     proxy_port     : 10981
 *     proxy_username : 'u981_1e425c1c'
 *     proxy_password : '6BmUhgW3r...CI'
 *
 * OR a platform-level default proxy stored in .env:
 *   PROXY_HOST, PROXY_PORT, PROXY_USERNAME, PROXY_PASSWORD
 *
 * The proxy is assumed to be HTTP CONNECT (standard for broker API HTTPS
 * tunnelling). SOCKS5 is also supported — set proxy_protocol: 'socks5'
 * in the Firestore doc or PROXY_PROTOCOL=socks5 in .env.
 *
 * Usage:
 *   const { getAgentForUser } = require('./proxyManager');
 *   const agent = await getAgentForUser(userId, brokerDoc);
 *   // agent is null when no proxy is configured → axios uses direct connection
 *   axios.post(url, body, { httpsAgent: agent });
 */

const { HttpsProxyAgent } = require('https-proxy-agent');
const { SocksProxyAgent } = require('socks-proxy-agent');
const admin = require('firebase-admin');

// ── Agent cache ───────────────────────────────────────────────────────────────
// Keyed by proxy URL string. Agents are reusable (they manage a connection pool
// internally), so we cache them to avoid re-creating on every order.

const _agentCache = new Map(); // proxyUrl → agent

// ── Platform default proxy (from .env) ───────────────────────────────────────

function _platformProxyUrl() {
  const host     = process.env.PROXY_HOST;
  const port     = process.env.PROXY_PORT;
  const user     = process.env.PROXY_USERNAME;
  const pass     = process.env.PROXY_PASSWORD;
  const protocol = (process.env.PROXY_PROTOCOL || 'http').toLowerCase();

  if (!host || !port) return null;

  if (user && pass) {
    const enc = encodeURIComponent; // handles special chars in password
    return `${protocol}://${enc(user)}:${enc(pass)}@${host}:${port}`;
  }
  return `${protocol}://${host}:${port}`;
}

// ── Build or retrieve a cached agent ─────────────────────────────────────────

function _getAgent(proxyUrl) {
  if (!proxyUrl) return null;

  if (_agentCache.has(proxyUrl)) return _agentCache.get(proxyUrl);

  let agent;
  if (proxyUrl.startsWith('socks')) {
    agent = new SocksProxyAgent(proxyUrl);
  } else {
    agent = new HttpsProxyAgent(proxyUrl);
  }

  _agentCache.set(proxyUrl, agent);
  console.log(`[ProxyManager] 🔀 Agent created for proxy ${proxyUrl.replace(/:([^@]+)@/, ':***@')}`);
  return agent;
}

// ── Build proxy URL from a Firestore broker doc ───────────────────────────────

function _docToProxyUrl(brokerData) {
  const host     = brokerData?.proxy_host;
  const port     = brokerData?.proxy_port;
  const user     = brokerData?.proxy_username;
  const pass     = brokerData?.proxy_password;
  const protocol = (brokerData?.proxy_protocol || 'http').toLowerCase();

  if (!host || !port) return null;

  if (user && pass) {
    const enc = encodeURIComponent;
    return `${protocol}://${enc(user)}:${enc(pass)}@${host}:${port}`;
  }
  return `${protocol}://${host}:${port}`;
}

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Returns an https agent that routes traffic through the user's assigned proxy,
 * or null if no proxy is configured (direct connection).
 *
 * @param {string} userId       Firebase UID
 * @param {object} brokerData   The broker Firestore doc data (already loaded by caller)
 * @returns {import('https-proxy-agent').HttpsProxyAgent | import('socks-proxy-agent').SocksProxyAgent | null}
 */
function getAgentForUser(userId, brokerData) {
  // 1. Per-user proxy from the broker Firestore doc
  const userProxyUrl = _docToProxyUrl(brokerData);
  if (userProxyUrl) {
    return _getAgent(userProxyUrl);
  }

  // 2. Platform-level default proxy from .env
  const platformUrl = _platformProxyUrl();
  if (platformUrl) {
    return _getAgent(platformUrl);
  }

  // 3. No proxy — direct connection
  return null;
}

/**
 * Returns an agent built directly from explicit proxy params.
 * Used by upstox.js which receives creds separately from the broker doc.
 *
 * @param {{ host, port, username, password, protocol }} proxy
 * @returns agent | null
 */
function getAgentFromParams({ host, port, username, password, protocol = 'http' } = {}) {
  if (!host || !port) return null;
  const enc = encodeURIComponent;
  const url = (username && password)
    ? `${protocol}://${enc(username)}:${enc(password)}@${host}:${port}`
    : `${protocol}://${host}:${port}`;
  return _getAgent(url);
}

/**
 * Clear the agent cache (useful in tests or when proxy config changes at runtime).
 */
function clearCache() {
  _agentCache.clear();
}

module.exports = { getAgentForUser, getAgentFromParams, clearCache };
