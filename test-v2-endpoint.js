/**
 * test-v2-endpoint.js
 * ─────────────────────────────────────────────────────────────────────────────
 * Tests Angel One's beta IPv6-compatible endpoint: apiconnect-v2.angelone.in
 * Uses a specific user's Firestore credentials + their IPv6 proxy.
 *
 * Run: node test-v2-endpoint.js <firebase-uid>
 * e.g: node test-v2-endpoint.js C4uVfNpAUNNBCBkKsZhpYjZfj2x2
 */

require('dotenv').config();
const axios      = require('axios');
const admin      = require('firebase-admin');
const speakeasy  = require('speakeasy');
const { HttpsProxyAgent } = require('https-proxy-agent');
const { SocksProxyAgent } = require('socks-proxy-agent');

const ANGEL_V1 = 'https://apiconnect.angelone.in';
const ANGEL_V2 = 'https://apiconnect-v2.angelone.in';

const userId = process.argv[2];
if (!userId) {
  console.error('Usage: node test-v2-endpoint.js <firebase-uid>');
  process.exit(1);
}

const serviceAccount = require(process.env.FIREBASE_SERVICE_ACCOUNT || './firebase-service-account.json');
admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
const db = admin.firestore();

function sep()  { console.log('─'.repeat(60)); }
function ok(m)  { console.log(`  ✅  ${m}`); }
function err(m) { console.log(`  ❌  ${m}`); }
function info(m){ console.log(`  ℹ️   ${m}`); }

async function tryLogin(base, agent, creds, apiKey, egressIp, label) {
  const totp = speakeasy.totp({ secret: creds.totp_secret.trim(), encoding: 'base32' });
  console.log(`\n  Testing login → ${label} (${base})`);
  try {
    const res = await axios.post(
      `${base}/rest/auth/angelbroking/user/v1/loginByPassword`,
      { clientcode: creds.client_id, password: creds.pin, totp },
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

    if (res.data?.status === true) {
      ok(`${label} LOGIN SUCCESS`);
      info(`JWT: ${res.data.data?.jwtToken?.slice(0, 20)}...`);
      return res.data.data?.jwtToken;
    } else {
      err(`${label} LOGIN FAILED: ${JSON.stringify(res.data)}`);
      return null;
    }
  } catch (e) {
    err(`${label} ERROR: ${e.message}`);
    if (e.response) {
      info(`HTTP ${e.response.status}`);
      info(`Body: ${JSON.stringify(e.response.data ?? e.response.body ?? '').slice(0, 300)}`);
    }
    return null;
  }
}

async function tryOrder(base, jwt, creds, apiKey, egressIp, agent, label) {
  if (!jwt) { info(`Skipping order test for ${label} — no JWT`); return; }

  // Need a scrip token for SBIN — use known token 3045
  const payload = {
    variety:         'NORMAL',
    tradingsymbol:   'SBIN-EQ',
    symboltoken:     '3045',
    transactiontype: 'BUY',
    exchange:        'NSE',
    ordertype:       'LIMIT',
    producttype:     'INTRADAY',
    duration:        'DAY',
    price:           '1',
    squareoff:       '0',
    stoploss:        '0',
    quantity:        '1',
    triggerprice:    '0',
  };

  console.log(`\n  Testing order placement → ${label}`);
  try {
    const res = await axios.post(
      `${base}/rest/secure/angelbroking/order/v1/placeOrder`,
      payload,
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

    const body = res.data;
    const orderId = body?.data?.orderid ?? body?.data?.data?.orderid ?? null;

    if (body?.status === true && orderId) {
      ok(`${label} ORDER PLACED — orderId: ${orderId}`);

      // Cancel immediately
      try {
        await axios.post(
          `${base}/rest/secure/angelbroking/order/v1/cancelOrder`,
          { variety: 'NORMAL', orderid: orderId },
          {
            headers: {
              'Content-Type':  'application/json',
              'Accept':        'application/json',
              'Authorization': `Bearer ${jwt}`,
              'X-UserType':    'USER',
              'X-SourceID':    'WEB',
              'X-ClientLocalIP':  egressIp,
              'X-ClientPublicIP': egressIp,
              'X-MACAddress':  '00:00:00:00:00:00',
              'X-PrivateKey':  apiKey,
            },
            timeout: 15000,
            ...(agent && { httpsAgent: agent }),
          }
        );
        ok(`${label} ORDER CANCELLED`);
      } catch { info('Cancel failed — cancel manually in Angel One app'); }

    } else {
      err(`${label} ORDER FAILED`);
      info(`Response: ${JSON.stringify(body).slice(0, 400)}`);
    }
  } catch (e) {
    err(`${label} ORDER ERROR: ${e.message}`);
    if (e.response) {
      info(`HTTP ${e.response.status}`);
      info(`Body: ${JSON.stringify(e.response.data ?? '').slice(0, 300)}`);
    }
  }
}

async function main() {
  console.log('\n╔══════════════════════════════════════════════════╗');
  console.log('║   Angel One v2 IPv6 Endpoint Test                ║');
  console.log('╚══════════════════════════════════════════════════╝\n');

  // ── Load user data ────────────────────────────────────────────────────────
  const [userSnap, brokerSnap] = await Promise.all([
    db.collection('users').doc(userId).get(),
    db.collection('users').doc(userId).collection('broker_connections').doc('angel_one').get(),
  ]);

  if (!userSnap.exists)   { err('User not found');   process.exit(1); }
  if (!brokerSnap.exists) { err('No angel_one doc'); process.exit(1); }

  const userData   = userSnap.data();
  const brokerData = brokerSnap.data();

  const proxyHost  = userData.proxy_host;
  const proxyPort  = userData.proxy_port;
  const proxyUser  = userData.proxy_username;
  const proxyPass  = userData.proxy_password;
  const proxyProto = userData.proxy_protocol || 'http';
  const egressIp   = userData.proxy_ip || userData.assigned_ip || '31.172.87.141';
  const apiKey     = brokerData.api_key || process.env.ANGEL_API_KEY;

  sep();
  info(`User    : ${userData.name || userId}`);
  info(`Client  : ${brokerData.client_id}`);
  info(`Proxy   : ${proxyHost}:${proxyPort}`);
  info(`Egress  : ${egressIp}`);
  sep();

  // Build proxy agent
  let agent = null;
  if (proxyHost && proxyPort && proxyUser && proxyPass) {
    const enc = encodeURIComponent;
    const proxyUrl = `${proxyProto}://${enc(proxyUser)}:${enc(proxyPass)}@${proxyHost}:${proxyPort}`;
    agent = proxyUrl.startsWith('socks') ? new SocksProxyAgent(proxyUrl) : new HttpsProxyAgent(proxyUrl);
  }

  // ── Test 1: v1 endpoint WITHOUT proxy (baseline — should fail on IP check) ──
  sep();
  console.log('\n[Test 1] v1 endpoint — direct (no proxy, server IP 31.172.87.141)\n');
  const jwtV1Direct = await tryLogin(ANGEL_V1, null, brokerData, apiKey, '31.172.87.141', 'v1-direct');
  await tryOrder(ANGEL_V1, jwtV1Direct, brokerData, apiKey, '31.172.87.141', null, 'v1-direct');

  // ── Test 2: v1 endpoint WITH IPv6 proxy (current failing path) ───────────
  sep();
  console.log('\n[Test 2] v1 endpoint — via IPv6 proxy\n');
  const jwtV1Proxy = await tryLogin(ANGEL_V1, agent, brokerData, apiKey, egressIp, 'v1-proxy');
  await tryOrder(ANGEL_V1, jwtV1Proxy, brokerData, apiKey, egressIp, agent, 'v1-proxy');

  // ── Test 3: v2 endpoint WITH IPv6 proxy (the new beta endpoint) ──────────
  sep();
  console.log('\n[Test 3] v2 endpoint — via IPv6 proxy (BETA)\n');
  const jwtV2Proxy = await tryLogin(ANGEL_V2, agent, brokerData, apiKey, egressIp, 'v2-proxy');
  await tryOrder(ANGEL_V2, jwtV2Proxy, brokerData, apiKey, egressIp, agent, 'v2-proxy');

  // ── Test 4: v2 endpoint WITHOUT proxy (direct from server) ───────────────
  sep();
  console.log('\n[Test 4] v2 endpoint — direct (no proxy)\n');
  const jwtV2Direct = await tryLogin(ANGEL_V2, null, brokerData, apiKey, '31.172.87.141', 'v2-direct');
  await tryOrder(ANGEL_V2, jwtV2Direct, brokerData, apiKey, '31.172.87.141', null, 'v2-direct');

  sep();
  console.log('\n  📊  Summary:\n');
  console.log(`  v1 direct  (31.172.87.141) : ${jwtV1Direct ? '✅ login OK' : '❌ login failed'}`);
  console.log(`  v1 proxy   (IPv6 proxy)    : ${jwtV1Proxy  ? '✅ login OK' : '❌ login failed'}`);
  console.log(`  v2 proxy   (IPv6 proxy)    : ${jwtV2Proxy  ? '✅ login OK' : '❌ login failed'}`);
  console.log(`  v2 direct  (31.172.87.141) : ${jwtV2Direct ? '✅ login OK' : '❌ login failed'}`);
  console.log('');

  process.exit(0);
}

main().catch(e => {
  console.error('\n❌ Unexpected:', e.message);
  process.exit(1);
});
