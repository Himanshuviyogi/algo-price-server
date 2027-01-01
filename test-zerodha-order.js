/**
 * test-zerodha-order.js — Direct Zerodha placement test for a real user
 * ──────────────────────────────────────────────────────────────────
 * Purpose: isolate the network leg. Bypasses placeOrder, session caches,
 * proxies and ipRouter entirely — straight axios → api.kite.trade with a
 * family-pinned agent so we can see exactly what IPv4 (default) vs IPv6
 * (--v6) egress does for order placement.
 *
 * Reads the user's Zerodha credentials from Firestore:
 *   users/{uid}/broker_connections/zerodha
 *     api_key, access_token, token_expires_at
 *
 * Safety: places LIMIT BUY 1 @ ₹1 (never fills), then cancels it.
 *
 * Run (on the VPS, from the price-server dir):
 *   node test-zerodha-order.js          # IPv4 direct (default egress)
 *   node test-zerodha-order.js --v6      # IPv6 direct, for comparison
 *
 * Requires FIREBASE_SERVICE_ACCOUNT (path or inline JSON) in .env —
 * same var the price server itself uses.
 */

// Force public DNS — the VPS local resolver (127.0.0.1) blocks broker domains.
require('dns').setServers(['8.8.8.8', '1.1.1.1']);

require('dotenv').config();
const fs     = require('fs');
const https  = require('https');
const path   = require('path');
const axios  = require('axios');
const admin  = require('firebase-admin');

const KITE_BASE = 'https://api.kite.trade';
const USER_ID   = process.env.TEST_UID || '1b9LSrEg2aMIv9kD5JKRRtuuDHg2';
const SYMBOL    = process.env.TEST_SYMBOL || 'SBIN';
const FAMILY    = process.argv.includes('--v6') ? 6 : 4;

// ── Firebase init (same credential resolution as the server) ────────────────
function initFirebase() {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT || './firebase-service-account.json';
  let credential;
  if (raw.trim().startsWith('{')) {
    credential = admin.credential.cert(JSON.parse(raw));
  } else {
    const p = path.resolve(__dirname, raw);
    if (!fs.existsSync(p)) {
      throw new Error(`Service account file not found: ${p}`);
    }
    credential = admin.credential.cert(JSON.parse(fs.readFileSync(p, 'utf8')));
  }
  admin.initializeApp({ credential });
}

// ── Family-pinned agents: no proxy, no v6-first logic, pure direct egress ───
const agent = new https.Agent({ family: FAMILY, keepAlive: false });

const _opts = (extra = {}) => ({
  timeout: 15_000,
  validateStatus: () => true,
  httpsAgent: agent,
  ...extra,
});

const _kiteHeaders = (creds) => ({
  'X-Kite-Version': '3',
  'Authorization':  `token ${creds.apiKey}:${creds.accessToken}`,
  'Content-Type':   'application/x-www-form-urlencoded',
  'Accept':         'application/json',
});

async function probeEgress(family) {
  const url = family === 6 ? 'https://ipv6.icanhazip.com' : 'https://ipv4.icanhazip.com';
  try {
    const r = await axios.get(url, _opts({ httpsAgent: new https.Agent({ family }) }));
    return String(r.data).trim();
  } catch (e) {
    return `unreachable (${e.code ?? e.message})`;
  }
}

async function main() {
  console.log('═'.repeat(64));
  console.log(`  Zerodha DIRECT placement test — family: IPv${FAMILY}`);
  console.log(`  user: ${USER_ID}   symbol: ${SYMBOL}`);
  console.log('═'.repeat(64));

  initFirebase();

  // ── 1. Credentials from Firestore ────────────────────────────────────────
  const doc = await admin.firestore()
    .collection('users').doc(USER_ID)
    .collection('broker_connections').doc('zerodha')
    .get();

  if (!doc.exists) {
    throw new Error(`No zerodha broker_connection doc for ${USER_ID}`);
  }
  const d = doc.data();
  const creds = {
    apiKey:       d.api_key,
    accessToken:  d.access_token,
    tokenExpires: d.token_expires_at ?? 0,
  };
  console.log(`[1] Firestore creds: apiKey=${creds.apiKey ? 'present' : 'MISSING'} ` +
    `accessToken=${creds.accessToken ? 'present' : 'MISSING'} ` +
    `expires_in=${Math.round((creds.tokenExpires - Date.now()) / 60000)}min`);

  if (!creds.apiKey || !creds.accessToken) {
    throw new Error('Zerodha credentials incomplete — user must log in via the app first');
  }
  if (Date.now() >= creds.tokenExpires) {
    throw new Error('Zerodha access token is EXPIRED — user must log in again (this is not an IP issue)');
  }

  // ── 2. Egress addresses for both families (context) ─────────────────────
  console.log(`[2] Egress IPv4: ${await probeEgress(4)}`);
  console.log(`    Egress IPv6: ${await probeEgress(6)}`);

  // ── 3. Kite reachability over THIS family ───────────────────────────────
  const root = await axios.get(`${KITE_BASE}/`, _opts());
  console.log(`[3] GET api.kite.trade/ over IPv${FAMILY} → HTTP ${root.status} ` +
    `(cf-ray=${root.headers?.['cf-ray'] ?? 'none'}, content-type=${root.headers?.['content-type'] ?? '?'})`);
  if (root.status === 403) {
    console.log('    ⚠️  403 on plain GET = Cloudflare is blocking this egress IP for ALL Kite calls.');
    console.log('        Order placement cannot work over this family regardless of token validity.');
  }

  // ── 4. Direct order placement (LIMIT ₹1 — never fills) ──────────────────
  const params = new URLSearchParams({
    tradingsymbol:  SYMBOL,
    exchange:       'NSE',
    transaction_type: 'BUY',
    order_type:     'LIMIT',
    product:        'MIS',
    quantity:       '1',
    price:          '1',
    validity:       'DAY',
  });

  console.log(`[4] POST /orders/regular over IPv${FAMILY} — ${SYMBOL} BUY 1 LIMIT ₹1 ...`);
  const place = await axios.post(`${KITE_BASE}/orders/regular`, params.toString(),
    _opts({ headers: _kiteHeaders(creds) }));

  const body = typeof place.data === 'string' ? place.data.slice(0, 300) : JSON.stringify(place.data).slice(0, 300);
  console.log(`    HTTP ${place.status} | cf-ray=${place.headers?.['cf-ray'] ?? 'none'}`);
  console.log(`    Body: ${body}`);

  const orderId = place.data?.data?.order_id;
  if (!orderId) {
    console.log('\n❌ No order_id returned — placement failed over this family.');
    return;
  }
  console.log(`\n✅ Order placed over IPv${FAMILY}: orderId=${orderId}`);

  // ── 5. Cancel immediately (leave nothing open) ───────────────────────────
  const cancel = await axios.delete(`${KITE_BASE}/orders/regular/${orderId}`,
    _opts({ headers: _kiteHeaders(creds) }));
  console.log(`[5] Cancel ${orderId} → HTTP ${cancel.status} ` +
    `${typeof cancel.data === 'string' ? cancel.data.slice(0, 120) : JSON.stringify(cancel.data).slice(0, 120)}`);

  console.log('═'.repeat(64));
  console.log(`RESULT: IPv${FAMILY} direct placement ${place.data?.status === 'success' ? 'WORKS' : 'FAILS'}.`);
  console.log('Run the same script with --v6 on the same box and compare.');
  console.log('═'.repeat(64));
}

main()
  .then(() => process.exit(0))
  .catch((e) => { console.error('\nTEST ERROR:', e.message); process.exit(1); });
