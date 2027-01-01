/**
 * test-dhan-order.js — Direct Dhan order placement through assigned proxy
 * ────────────────────────────────────────────────────────────────────────
 * Reads everything from Firestore for the given user — Dhan credentials
 * AND proxy details — then places a real order through the proxy exactly
 * as the price-server does, bypassing all in-memory session caches.
 *
 * Steps:
 *   1. Load user proxy fields from users/{uid}
 *   2. Load Dhan credentials from users/{uid}/broker_connections/dhan
 *   3. Print what egress IP the proxy reports (ipify dual-stack)
 *   4. Resolve api.dhan.co → AAAA record (so IPv6-only proxy can reach it)
 *   5. Validate token via GET /fundlimit through the proxy
 *   6. Resolve Dhan security ID for the symbol from instrument master
 *   7. POST /orders through the proxy — LIMIT BUY 1 @ ₹1 (never fills)
 *   8. Cancel the order immediately
 *
 * Run:
 *   node test-dhan-order.js
 *   node test-dhan-order.js --uid C4uVfNpAUNNBCBkKsZhpYjZfj2x2
 *   node test-dhan-order.js --uid C4uVfNpAUNNBCBkKsZhpYjZfj2x2 --symbol RELIANCE
 */

require('dns').setServers(['8.8.8.8', '1.1.1.1']);
require('dotenv').config();

const fs    = require('fs');
const path  = require('path');
const dns   = require('dns').promises;
const axios = require('axios');
const admin = require('firebase-admin');
const { HttpsProxyAgent } = require('https-proxy-agent');
const { SocksProxyAgent  } = require('socks-proxy-agent');

// ── Args ──────────────────────────────────────────────────────────────────────
const arg = (flag) => {
  const i = process.argv.indexOf(flag);
  return i !== -1 ? process.argv[i + 1] : null;
};
const USER_ID = arg('--uid') || 'C4uVfNpAUNNBCBkKsZhpYjZfj2x2';
const SYMBOL  = (arg('--symbol') || 'SBIN').toUpperCase();

// ── Firebase init ─────────────────────────────────────────────────────────────
function initFirebase() {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT || './firebase-service-account.json';
  let credential;
  if (raw.trim().startsWith('{')) {
    credential = admin.credential.cert(JSON.parse(raw));
  } else {
    const p = path.resolve(__dirname, raw);
    if (!fs.existsSync(p)) throw new Error(`Service account not found: ${p}`);
    credential = admin.credential.cert(JSON.parse(fs.readFileSync(p, 'utf8')));
  }
  admin.initializeApp({ credential });
}

// ── Helpers ───────────────────────────────────────────────────────────────────
const sep = () => console.log('─'.repeat(64));
const stripBrackets = (s) => String(s ?? '').trim().replace(/^\[/, '').replace(/\]$/, '');
const isIpv6 = (ip) => String(ip ?? '').includes(':');

function buildProxyUrl({ protocol = 'http', username, password, host, port }) {
  const enc  = encodeURIComponent;
  const h    = stripBrackets(host);
  const hostPart = isIpv6(h) ? `[${h}]` : h;
  return `${protocol}://${enc(username)}:${enc(password)}@${hostPart}:${port}`;
}

function makeAgent(proxyUrl, sniHostname = null) {
  const agent = proxyUrl.startsWith('socks')
    ? new SocksProxyAgent(proxyUrl)
    : new HttpsProxyAgent(proxyUrl);
  // Force SNI hostname on every known property path across https-proxy-agent versions.
  // When the URL contains a literal IP the agent has no hostname to derive SNI from,
  // so TLS alert 40 fires. Setting servername here overrides that in all versions.
  if (sniHostname && !(agent instanceof SocksProxyAgent)) {
    if (agent.connectOpts)  agent.connectOpts.servername  = sniHostname;
    if (agent.options)      agent.options.servername      = sniHostname;
    if (agent.proxy)        agent.proxy.servername        = sniHostname;
    agent.servername = sniHostname; // direct property fallback
  }
  return agent;
}

async function resolveAAAA(hostname) {
  try {
    const records = await dns.resolve6(hostname);
    return records?.[0] ?? null;
  } catch {
    return null;
  }
}

// ── Main ──────────────────────────────────────────────────────────────────────
async function main() {
  console.log('═'.repeat(64));
  console.log('  Dhan direct order test through assigned proxy');
  console.log(`  user: ${USER_ID}   symbol: ${SYMBOL}`);
  console.log('═'.repeat(64));

  initFirebase();
  const db = admin.firestore();

  // ── 1. User proxy fields ──────────────────────────────────────────────────
  const userSnap = await db.collection('users').doc(USER_ID).get();
  if (!userSnap.exists) throw new Error(`User ${USER_ID} not found in Firestore`);
  const u = userSnap.data();

  const proxy = {
    protocol: u.proxy_protocol || 'http',
    username: u.proxy_username,
    password: u.proxy_password,
    host:     stripBrackets(u.proxy_host),
    port:     u.proxy_port,
    ip:       stripBrackets(u.proxy_ip || u.assigned_ip),
  };

  console.log(`\n[1] Proxy   : ${proxy.protocol}://${proxy.host}:${proxy.port}`);
  console.log(`    Egress IP: ${proxy.ip || '(not set)'}`);

  if (!proxy.host || !proxy.port) {
    throw new Error('No proxy assigned to this user — set proxy_host and proxy_port on the user doc');
  }

  const proxyUrl = buildProxyUrl(proxy);
  const agent    = makeAgent(proxyUrl, 'api.dhan.co');

  // ── 2. Dhan credentials ───────────────────────────────────────────────────
  const bSnap = await db.collection('users').doc(USER_ID)
    .collection('broker_connections').doc('dhan').get();
  if (!bSnap.exists) throw new Error(`No dhan broker_connection doc for ${USER_ID}`);
  const b = bSnap.data();
  const accessToken = b.access_token;
  const clientId    = b.client_id;

  console.log(`[2] Dhan    : clientId=${clientId}  token=${accessToken ? 'present' : 'MISSING'}`);
  if (!accessToken) throw new Error('No Dhan access token — user must regenerate from Dhan app');

  const dhanHeaders = {
    'access-token': accessToken,
    'Content-Type': 'application/json',
    'Accept':       'application/json',
    'Host':         'api.dhan.co',   // required when URL contains a literal IP — CloudFront routes on Host
  };

  // ── 3. Egress check through the proxy ────────────────────────────────────
  console.log('\n[3] Egress check through proxy...');
  // Use Dhan's own fundlimit before we have a token-check — just check what IP
  // a plain HTTPS call to api.dhan.co reports via ipify, then also what IP
  // an httpbin-style service sees (httpbin reflects the source IP in JSON).
  try {
    const r = await axios.get('http://api.ipify.org?format=json', {
      httpsAgent: agent, timeout: 12_000, validateStatus: () => true,
    });
    console.log(`    ipify (IPv4-only HTTP): ${JSON.stringify(r.data)}`);
  } catch (e) {
    console.log(`    ipify HTTP failed: ${e.message}`);
  }
  try {
    // httpbin reflects the actual source IP of the incoming connection
    const r2 = await axios.get('https://httpbin.org/ip', {
      httpsAgent: agent, timeout: 12_000, validateStatus: () => true,
    });
    console.log(`    httpbin (HTTPS, source IP Dhan would see): ${JSON.stringify(r2.data)}`);
  } catch (e) {
    console.log(`    httpbin HTTPS failed: ${e.message}`);
  }
  try {
    const r3 = await axios.get('http://httpbin.org/ip', {
      httpsAgent: agent, timeout: 12_000, validateStatus: () => true,
    });
    console.log(`    httpbin (HTTP): ${JSON.stringify(r3.data)}`);
  } catch (e) {
    console.log(`    httpbin HTTP failed: ${e.message}`);
  }

  // ── 4. Resolve api.dhan.co to AAAA if proxy is IPv6-only ─────────────────
  let dhanBase = 'https://api.dhan.co/v2';
  if (isIpv6(proxy.ip)) {
    console.log('\n[4] IPv6 proxy — resolving api.dhan.co AAAA...');
    const aaaa = await resolveAAAA('api.dhan.co');
    if (aaaa) {
      dhanBase = `https://[${aaaa}]/v2`;
      console.log(`    Resolved → ${dhanBase}`);
    } else {
      console.log('    No AAAA record — using hostname (may fail on IPv6-only proxy)');
    }
  } else {
    console.log('\n[4] IPv4 proxy — using hostname api.dhan.co');
  }

  // ── 5. Validate token via /fundlimit ──────────────────────────────────────
  console.log('\n[5] Validating token via /fundlimit through proxy...');
  const fl = await axios.get(`${dhanBase}/fundlimit`, {
    headers: dhanHeaders, httpsAgent: agent, timeout: 15_000, validateStatus: () => true,
  });
  console.log(`    HTTP ${fl.status}  ${JSON.stringify(fl.data).slice(0, 200)}`);
  console.log(`    x-amz-cf-pop: ${fl.headers?.['x-amz-cf-pop'] ?? 'none'}`);
  if (fl.status !== 200) {
    throw new Error(`/fundlimit failed HTTP ${fl.status} — ${JSON.stringify(fl.data).slice(0, 200)}`);
  }
  console.log('    ✅ Token valid, proxy accepted by Dhan');

  // ── 5b. What IP does the proxy egress with for HTTPS to CloudFront? ───────
  console.log('\n[5b] Checking egress IP via httpbin HTTPS (with api.dhan.co SNI)...');
  try {
    // Use the same agent (with api.dhan.co SNI) against httpbin to see what IP
    // CloudFront/httpbin receives from this proxy for HTTPS connections
    const agentNoSni = makeAgent(buildProxyUrl(proxy), null);
    const r = await axios.get('https://httpbin.org/get', {
      httpsAgent: agentNoSni, timeout: 12_000, validateStatus: () => true,
    });
    console.log(`    origin IP httpbin sees: ${r.data?.origin ?? JSON.stringify(r.data).slice(0, 100)}`);
    console.log(`    x-forwarded-for: ${r.data?.headers?.['X-Forwarded-For'] ?? 'none'}`);
  } catch (e) {
    console.log(`    httpbin HTTPS failed: ${e.message}`);
  }

  // ── 6. Resolve security ID from Dhan instrument master ───────────────────
  console.log(`\n[6] Resolving securityId for ${SYMBOL}...`);
  const masterRes = await axios.get('https://images.dhan.co/api-data/api-scrip-master.csv', {
    responseType: 'text', timeout: 30_000,
  });
  let securityId = null;
  const lines = masterRes.data.split('\n');
  for (let i = 1; i < lines.length; i++) {
    const cols = lines[i].split(',');
    // CSV columns (0-based):
    //   0=SEM_EXM_EXCH_ID (NSE/BSE), 1=SEM_SEGMENT (E=equity),
    //   2=SEM_SMST_SECURITY_ID, 5=SEM_TRADING_SYMBOL, 14=SEM_SERIES
    const exchange = cols[0]?.trim().toUpperCase();
    const segment  = cols[1]?.trim().toUpperCase();
    const symbol   = cols[5]?.trim().toUpperCase();
    const series   = cols[14]?.trim().toUpperCase();
    if (exchange === 'NSE' && segment === 'E' && symbol === SYMBOL && series === 'EQ') {
      securityId = cols[2]?.trim();
      break;
    }
  }
  if (!securityId) throw new Error(`No securityId found for ${SYMBOL} on NSE_EQ in Dhan master`);
  console.log(`    ${SYMBOL} → securityId=${securityId}`);

  // ── 7. Place order — LIMIT BUY 1 @ ₹1 (safe, never fills) ───────────────
  const orderBody = {
    dhanClientId:      clientId,
    transactionType:   'BUY',
    exchangeSegment:   'NSE_EQ',
    productType:       'INTRADAY',
    orderType:         'LIMIT',
    validity:          'DAY',
    tradingSymbol:     SYMBOL,
    securityId:        String(securityId),
    quantity:          1,
    price:             1,
    triggerPrice:      0,
    disclosedQuantity: 0,
    afterMarketOrder:  false,
  };

  // 7a: First try WITHOUT proxy (direct from server IP) to confirm whitelist status
  console.log('\n[7a] Placing order WITHOUT proxy (direct server IP = 31.172.87.141)...');
  const directRes = await axios.post('https://api.dhan.co/v2/orders', orderBody, {
    headers: {
      'access-token': accessToken,
      'Content-Type': 'application/json',
      'Accept':       'application/json',
    },
    timeout: 15_000,
    validateStatus: () => true,
  });
  console.log(`    HTTP ${directRes.status}  ${JSON.stringify(directRes.data).slice(0, 200)}`);
  console.log(`    (DH-901=IP ok, token expired   DH-905=IP blocked   orderId=placed)`);

  // 7b: Now via proxy
  console.log(`\n[7b] Placing order through proxy → ${dhanBase}/orders`);
  console.log(`    Body: ${JSON.stringify(orderBody)}`);

  const placeRes = await axios.post(`${dhanBase}/orders`, orderBody, {
    headers: dhanHeaders, httpsAgent: agent, timeout: 15_000, validateStatus: () => true,
  });

  console.log(`\n    HTTP ${placeRes.status}`);
  console.log(`    cf-ray: ${placeRes.headers?.['cf-ray'] ?? 'none'}`);
  console.log(`    x-amz-cf-pop: ${placeRes.headers?.['x-amz-cf-pop'] ?? 'none'}`);
  console.log(`    Body: ${JSON.stringify(placeRes.data).slice(0, 400)}`);

  const orderId = placeRes.data?.orderId;
  if (!orderId) {
    console.log('\n❌ Order placement via proxy FAILED — no orderId returned.');
    sep();
    return;
  }
  console.log(`\n✅ Order placed! orderId=${orderId}`);

  // ── 8. Cancel immediately ─────────────────────────────────────────────────
  console.log(`\n[8] Cancelling order ${orderId}...`);
  const cancelRes = await axios.delete(`${dhanBase}/orders/${orderId}`, {
    headers: dhanHeaders, httpsAgent: agent, timeout: 15_000, validateStatus: () => true,
  });
  console.log(`    HTTP ${cancelRes.status}  ${JSON.stringify(cancelRes.data).slice(0, 200)}`);

  sep();
  console.log('RESULT: Dhan order placement through assigned proxy WORKS.');
  sep();
}

main()
  .then(() => process.exit(0))
  .catch((e) => { console.error('\nTEST ERROR:', e.message); process.exit(1); });
