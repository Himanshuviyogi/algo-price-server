/**
 * test-user-order.js
 * ──────────────────────────────────────────────────────────────────────────
 * Tests the full order flow for a specific Firebase user via the price server.
 * Unlike test-order.js (which uses __owner_test__), this uses the user's real
 * Firestore credentials and their assigned proxy.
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
const ANGEL_BASE = 'https://apiconnect.angelone.in';

const userId = process.argv[2];
if (!userId) {
  console.error('Usage: node test-user-order.js <firebase-uid>');
  process.exit(1);
}

// ── Firebase init ─────────────────────────────────────────────────────────────
const serviceAccount = require(process.env.FIREBASE_SERVICE_ACCOUNT || './firebase-service-account.json');
admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
const db = admin.firestore();

function sep()  { console.log('─'.repeat(60)); }
function ok(m)  { console.log(`  ✅  ${m}`); }
function err(m) { console.log(`  ❌  ${m}`); }
function info(m){ console.log(`  ℹ️   ${m}`); }

async function main() {
  console.log('\n╔══════════════════════════════════════════════════╗');
  console.log('║        User Order Test — Algo Trading            ║');
  console.log('╚══════════════════════════════════════════════════╝\n');
  info(`User: ${userId}`);
  info(`Server: ${SERVER}`);

  // ── 1. Read user proxy config ─────────────────────────────────────────────
  sep();
  console.log('\n[1/5] Reading user proxy config from Firestore...\n');
  const userSnap = await db.collection('users').doc(userId).get();
  if (!userSnap.exists) { err('User not found in Firestore'); process.exit(1); }

  const userData = userSnap.data();
  const proxyHost = userData.proxy_host;
  const proxyPort = userData.proxy_port;
  const proxyUser = userData.proxy_username;
  const proxyPass = userData.proxy_password;
  const proxyProto = userData.proxy_protocol || 'http';
  const proxyIp   = userData.proxy_ip || userData.assigned_ip;

  if (proxyHost && proxyPort) {
    ok(`Proxy: ${proxyHost}:${proxyPort} (${proxyProto})`);
    ok(`Egress IP: ${proxyIp || 'unknown'}`);
  } else {
    info('No proxy assigned — will use server direct IP');
  }

  // ── 2. Read broker credentials ────────────────────────────────────────────
  sep();
  console.log('\n[2/5] Reading broker credentials from Firestore...\n');
  const brokerSnap = await db.collection('users').doc(userId)
    .collection('broker_connections').doc('angel_one').get();

  if (!brokerSnap.exists) { err('No angel_one broker connection found'); process.exit(1); }

  const broker = brokerSnap.data();
  if (!broker.client_id || !broker.totp_secret || !broker.pin) {
    err('Incomplete broker credentials (need client_id, totp_secret, pin)');
    process.exit(1);
  }
  ok(`Client ID: ${broker.client_id}`);
  ok(`API Key: ${broker.api_key ? broker.api_key.slice(0,4) + '****' : '(using platform key)'}`);
  info(`Connected: ${broker.is_connected}`);

  // ── 3. Test direct Angel One login via proxy ──────────────────────────────
  sep();
  console.log('\n[3/5] Testing Angel One login directly via proxy...\n');

  let agent = null;
  if (proxyHost && proxyPort && proxyUser && proxyPass) {
    const enc = encodeURIComponent;
    const proxyUrl = `${proxyProto}://${enc(proxyUser)}:${enc(proxyPass)}@${proxyHost}:${proxyPort}`;
    agent = proxyUrl.startsWith('socks')
      ? new SocksProxyAgent(proxyUrl)
      : new HttpsProxyAgent(proxyUrl);
    info(`Using proxy agent for login`);
  } else {
    info('No proxy — using direct connection');
  }

  const apiKey = broker.api_key || process.env.ANGEL_API_KEY;
  const totp = speakeasy.totp({ secret: broker.totp_secret.trim(), encoding: 'base32' });
  const egressIp = proxyIp || '31.172.87.141';

  let jwt = null;
  try {
    const loginRes = await axios.post(
      `${ANGEL_BASE}/rest/auth/angelbroking/user/v1/loginByPassword`,
      { clientcode: broker.client_id, password: broker.pin, totp },
      {
        headers: {
          'Content-Type':     'application/json',
          'Accept':           'application/json',
          'X-UserType':       'USER',
          'X-SourceID':       'WEB',
          'X-ClientLocalIP':  egressIp,
          'X-ClientPublicIP': egressIp,
          'X-MACAddress':     '00:00:00:00:00:00',
          'X-PrivateKey':     apiKey,
        },
        timeout: 15000,
        ...(agent && { httpsAgent: agent }),
      }
    );

    if (loginRes.data?.status !== true) {
      err(`Login failed: ${JSON.stringify(loginRes.data)}`);
      process.exit(1);
    }
    jwt = loginRes.data.data.jwtToken;
    ok(`Angel One login successful — JWT obtained`);
    info(`Feed token: ${loginRes.data.data.feedToken?.slice(0, 10)}...`);
  } catch (e) {
    err(`Login request failed: ${e.message}`);
    if (e.response) {
      info(`HTTP status: ${e.response.status}`);
      info(`Response: ${JSON.stringify(e.response.data).slice(0, 300)}`);
    }
    process.exit(1);
  }

  // ── 4. Place a safe test order via price server ───────────────────────────
  sep();
  console.log('\n[4/5] Placing test order via price server (SBIN BUY 1 @ ₹1 LIMIT)...\n');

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
    err(`/place-order request failed: ${e.message}`);
    if (e.response) {
      info(`HTTP status: ${e.response.status}`);
      info(`Body: ${JSON.stringify(e.response.data).slice(0, 400)}`);
    }
    process.exit(1);
  }

  console.log('\n  📦 /place-order response:');
  console.log(JSON.stringify(result, null, 4).split('\n').map(l => '  ' + l).join('\n'));

  if (!result.success) {
    err(`Order failed: ${result.reason || result.error || 'unknown'}`);
    process.exit(1);
  }

  ok(`Order placed! AngelOne ID: ${result.angelOrderId}`);
  ok(`Firestore Order ID: ${result.firestoreOrderId}`);

  // ── 5. Cancel the order ───────────────────────────────────────────────────
  sep();
  console.log('\n[5/5] Cancelling test order...\n');
  try {
    const cancelRes = await axios.post(
      `${ANGEL_BASE}/rest/secure/angelbroking/order/v1/cancelOrder`,
      { variety: 'NORMAL', orderid: result.angelOrderId },
      {
        headers: {
          'Content-Type':     'application/json',
          'Accept':           'application/json',
          'Authorization':    `Bearer ${jwt}`,
          'X-UserType':       'USER',
          'X-SourceID':       'WEB',
          'X-ClientLocalIP':  egressIp,
          'X-ClientPublicIP': egressIp,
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
    info(`Cancel failed (order may have already filled/expired): ${e.message}`);
  }

  sep();
  console.log('\n  ✅  TEST COMPLETE\n');
  process.exit(0);
}

main().catch(e => {
  console.error('\n❌ Unexpected error:', e.message);
  process.exit(1);
});
