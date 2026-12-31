/**
 * test-user-order.js
 * ─────────────────────────────────────────────────────────────────────────────
 * End-to-end order test for a specific Firebase user through the price server.
 * Uses the user's real Firestore credentials + their assigned proxy.
 * The price server handles all proxy + endpoint routing internally.
 *
 * Steps:
 *   1. Read user proxy config from Firestore
 *   2. Read broker credentials from Firestore
 *   3. Direct login test via proxy + correct endpoint (v1/v2 auto-selected)
 *   4. Place order via price server /place-order (full production path)
 *   5. Cancel the order
 *
 * Run:  node test-user-order.js <firebase-uid>
 * e.g.: node test-user-order.js C4uVfNpAUNNBCBkKsZhpYjZfj2x2
 */

require('dotenv').config();
const axios      = require('axios');
const admin      = require('firebase-admin');
const speakeasy  = require('speakeasy');
const { HttpsProxyAgent } = require('https-proxy-agent');
const { SocksProxyAgent } = require('socks-proxy-agent');

const SERVER = process.env.PRICE_SERVER_URL || 'http://31.172.87.141:3002';
const SECRET = process.env.PRICE_SERVER_SECRET || '';

// Auto-select v1 or v2 based on egress IP — mirrors orderExecutor._angelBase()
const ANGEL_V1 = 'https://apiconnect.angelone.in';
const ANGEL_V2 = 'https://apiconnect-v2.angelone.in';
function angelBase(egressIp) {
  return (egressIp && egressIp.includes(':')) ? ANGEL_V2 : ANGEL_V1;
}

const userId = process.argv[2];
if (!userId) {
  console.error('Usage: node test-user-order.js <firebase-uid>');
  process.exit(1);
}

const serviceAccount = require(process.env.FIREBASE_SERVICE_ACCOUNT || './firebase-service-account.json');
admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
const db = admin.firestore();

function sep()  { console.log('─'.repeat(60)); }
function ok(m)  { console.log(`  ✅  ${m}`); }
function fail(m){ console.log(`  ❌  ${m}`); }
function info(m){ console.log(`  ℹ️   ${m}`); }

async function main() {
  console.log('\n╔══════════════════════════════════════════════════╗');
  console.log('║        User Order Test — Algo Trading            ║');
  console.log('╚══════════════════════════════════════════════════╝\n');
  info(`User  : ${userId}`);
  info(`Server: ${SERVER}`);

  // ── 1. Read proxy config ──────────────────────────────────────────────────
  sep();
  console.log('\n[1/5] Reading proxy config from Firestore...\n');

  const userSnap = await db.collection('users').doc(userId).get();
  if (!userSnap.exists) { fail('User not found in Firestore'); process.exit(1); }

  const userData   = userSnap.data();
  const proxyHost  = userData.proxy_host;
  const proxyPort  = userData.proxy_port;
  const proxyUser  = userData.proxy_username;
  const proxyPass  = userData.proxy_password;
  const proxyProto = userData.proxy_protocol || 'http';
  const egressIp   = userData.proxy_ip || userData.assigned_ip || null;

  if (proxyHost && proxyPort) {
    ok(`Proxy   : ${proxyHost}:${proxyPort} (${proxyProto})`);
    ok(`Egress  : ${egressIp}`);
    ok(`Endpoint: ${angelBase(egressIp)} (${egressIp?.includes(':') ? 'v2 IPv6' : 'v1 IPv4'})`);
  } else {
    info('No proxy assigned — direct connection from server IP');
    ok(`Endpoint: ${ANGEL_V1} (v1 direct)`);
  }

  // ── 2. Read broker credentials ────────────────────────────────────────────
  sep();
  console.log('\n[2/5] Reading broker credentials from Firestore...\n');

  const brokerSnap = await db.collection('users').doc(userId)
    .collection('broker_connections').doc('angel_one').get();

  if (!brokerSnap.exists) { fail('No angel_one broker connection found'); process.exit(1); }

  const broker = brokerSnap.data();
  if (!broker.client_id || !broker.totp_secret || !broker.pin) {
    fail('Incomplete credentials — need client_id, totp_secret, pin');
    process.exit(1);
  }

  const apiKey   = broker.api_key || process.env.ANGEL_API_KEY;
  const BASE     = angelBase(egressIp);
  const displayIp = egressIp || '31.172.87.141';

  ok(`Client ID: ${broker.client_id}`);
  ok(`API Key  : ${apiKey ? apiKey.slice(0, 4) + '****' : 'missing'}`);
  info(`Connected: ${broker.is_connected}`);

  // ── Build proxy agent ─────────────────────────────────────────────────────
  let agent = null;
  if (proxyHost && proxyPort && proxyUser && proxyPass) {
    const enc = encodeURIComponent;
    const proxyUrl = `${proxyProto}://${enc(proxyUser)}:${enc(proxyPass)}@${proxyHost}:${proxyPort}`;
    agent = proxyUrl.startsWith('socks')
      ? new SocksProxyAgent(proxyUrl)
      : new HttpsProxyAgent(proxyUrl);
  }

  // ── 3. Direct login test via correct endpoint ─────────────────────────────
  sep();
  console.log(`\n[3/5] Direct login test → ${BASE}\n`);

  const totp = speakeasy.totp({ secret: broker.totp_secret.trim(), encoding: 'base32' });
  let jwt = null;

  try {
    const loginRes = await axios.post(
      `${BASE}/rest/auth/angelbroking/user/v1/loginByPassword`,
      { clientcode: broker.client_id, password: broker.pin, totp },
      {
        headers: {
          'Content-Type':     'application/json',
          'Accept':           'application/json',
          'X-UserType':       'USER',
          'X-SourceID':       'WEB',
          'X-ClientLocalIP':  displayIp,
          'X-ClientPublicIP': displayIp,
          'X-MACAddress':     '00:00:00:00:00:00',
          'X-PrivateKey':     apiKey,
        },
        timeout: 15000,
        ...(agent && { httpsAgent: agent }),
      }
    );

    if (loginRes.data?.status !== true) {
      fail(`Login failed: ${JSON.stringify(loginRes.data)}`);
      process.exit(1);
    }

    jwt = loginRes.data.data.jwtToken;
    ok(`Login successful — JWT obtained`);
    info(`Egress confirmed via ${agent ? 'proxy' : 'direct'}`);
  } catch (e) {
    fail(`Login failed: ${e.message}`);
    if (e.response) {
      info(`HTTP ${e.response.status}`);
      info(`Body: ${JSON.stringify(e.response.data ?? '').slice(0, 300)}`);
    }
    process.exit(1);
  }

  // ── 4. Place order via price server (full production path) ────────────────
  sep();
  console.log('\n[4/5] Placing order via price server /place-order...\n');
  info('Symbol: SBIN  Action: BUY  Qty: 1  Price: ₹1 LIMIT MIS — safe, will never fill');

  let result;
  try {
    const res = await axios.post(`${SERVER}/place-order`, {
      userId,
      symbol:      'SBIN',
      exchange:    'NSE',
      action:      'BUY',
      orderType:   'LIMIT',
      quantity:    1,
      price:       1,
      productType: 'MIS',
      validity:    'DAY',
      paperTrade:  false,
    }, {
      headers: { 'x-service-secret': SECRET },
      timeout: 25000,
    });
    result = res.data;
  } catch (e) {
    fail(`/place-order request failed: ${e.message}`);
    if (e.response) {
      info(`HTTP ${e.response.status}`);
      info(`Body: ${JSON.stringify(e.response.data ?? '').slice(0, 400)}`);
    }
    process.exit(1);
  }

  console.log('\n  📦 Response:');
  console.log(JSON.stringify(result, null, 2).split('\n').map(l => '  ' + l).join('\n'));

  if (!result.success) {
    fail(`Order failed: ${result.reason || result.error || 'unknown'}`);
    process.exit(1);
  }

  ok(`Order placed!`);
  ok(`AngelOne ID  : ${result.angelOrderId}`);
  ok(`Firestore ID : ${result.firestoreOrderId}`);

  // ── 5. Cancel ─────────────────────────────────────────────────────────────
  sep();
  console.log('\n[5/5] Cancelling test order...\n');

  try {
    const cancelRes = await axios.post(
      `${BASE}/rest/secure/angelbroking/order/v1/cancelOrder`,
      { variety: 'NORMAL', orderid: result.angelOrderId },
      {
        headers: {
          'Content-Type':     'application/json',
          'Accept':           'application/json',
          'Authorization':    `Bearer ${jwt}`,
          'X-UserType':       'USER',
          'X-SourceID':       'WEB',
          'X-ClientLocalIP':  displayIp,
          'X-ClientPublicIP': displayIp,
          'X-MACAddress':     '00:00:00:00:00:00',
          'X-PrivateKey':     apiKey,
        },
        timeout: 15000,
        ...(agent && { httpsAgent: agent }),
      }
    );

    if (cancelRes.data?.status === true) {
      ok('Order cancelled successfully');
    } else {
      info(`Cancel response: ${JSON.stringify(cancelRes.data)}`);
    }
  } catch (e) {
    info(`Cancel failed: ${e.message} — cancel manually in Angel One app`);
  }

  sep();
  console.log('\n  ✅  END-TO-END TEST PASSED\n');
  process.exit(0);
}

main().catch(e => {
  console.error('\n❌ Unexpected error:', e.message);
  process.exit(1);
});
