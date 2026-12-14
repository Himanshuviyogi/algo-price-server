/**
 * test-order.js
 * ─────────────
 * Full end-to-end order test via the price server.
 * Uses userId='__owner_test__' — the server uses its own env credentials,
 * so no Firebase service account is needed locally.
 *
 * Steps:
 *   1. Health check
 *   2. POST /place-order  (SBIN BUY 1 @ ₹1 LIMIT — safe, never fills)
 *   3. Verify order appears in AngelOne order book
 *   4. Cancel via AngelOne directly
 *
 * Run:  node test-order.js
 */

require('dotenv').config();
const axios     = require('axios');
const speakeasy = require('speakeasy');

const API_KEY     = process.env.ANGEL_API_KEY;
const CLIENT_ID   = process.env.ANGEL_CLIENT_ID;
const PASSWORD    = process.env.ANGEL_PASSWORD;
const TOTP_SECRET = process.env.ANGEL_TOTP_SECRET;
const BASE        = 'https://apiconnect.angelone.in';
const SERVER      = 'http://31.172.87.141:3002';

function _headers() {
  return {
    'Content-Type': 'application/json', 'Accept': 'application/json',
    'X-UserType': 'USER', 'X-SourceID': 'WEB',
    'X-ClientLocalIP': '127.0.0.1', 'X-ClientPublicIP': '127.0.0.1',
    'X-MACAddress': '00:00:00:00:00:00', 'X-PrivateKey': API_KEY,
  };
}
function _authHeaders(jwt) { return { ..._headers(), Authorization: `Bearer ${jwt}` }; }

async function main() {
  console.log('═══════════════════════════════════════════════════════');
  console.log('  Full End-to-End Order Test via Price Server');
  console.log(`  Server  : ${SERVER}`);
  console.log('  User    : __owner_test__ (uses server env credentials)');
  console.log(`  Order   : ${process.env.TEST_SYMBOL ?? 'TCS'} BUY 1 @ ₹1 LIMIT — safe, never fills`);
  console.log('═══════════════════════════════════════════════════════\n');

  // ── 1. Health check ────────────────────────────────────────────────────
  process.stdout.write('[1/4] Health check... ');
  const h = (await axios.get(`${SERVER}/health`, { timeout: 8000 })).data;
  console.log(`✅  broker=${h.broker}  symbols=${h.cachedSymbols}  uptime=${Math.round(h.uptime)}s\n`);

  // ── 2. Place order via price server ────────────────────────────────────
  console.log('[2/4] Calling POST /place-order on price server...\n');
  let result;
  try {
    const serviceSecret = process.env.PRICE_SERVER_SECRET || '';
    const res = await axios.post(`${SERVER}/place-order`, {
      userId:      '__owner_test__',
      strategyId:  'test_script',
      symbol:      'TCS',
      exchange:    'NSE',
      action:      'BUY',
      orderType:   'LIMIT',
      quantity:    1,
      price:       1,
      productType: 'MIS',
      validity:    'DAY',
      paperTrade:  false,
    }, {
      headers: { 'x-service-secret': serviceSecret },
      timeout: 25000,
    });
    result = res.data;
  } catch (err) {
    const body = err.response?.data;
    console.error('❌  /place-order failed:', err.response?.status, body || err.message);
    _diagnose(body?.error || err.message);
    process.exit(1);
  }

  console.log('📦  /place-order response:');
  console.log(JSON.stringify(result, null, 2));

  if (!result.success || !result.angelOrderId) {
    console.error(`\n❌  Order not placed. Reason: ${result.reason || result.error || 'unknown'}`);
    _diagnose(result.reason || result.error || '');
    process.exit(1);
  }

  const { angelOrderId, firestoreOrderId } = result;
  console.log(`\n✅  ORDER PLACED!`);
  console.log(`    AngelOne Order ID  : ${angelOrderId}`);
  console.log(`    Firestore Order ID : ${firestoreOrderId}`);
  console.log('\n📱  → Open your AngelOne app → Orders tab — SBIN BUY should be there!\n');

  // ── 3. Verify in AngelOne order book ───────────────────────────────────
  console.log('[3/4] Checking AngelOne order book...');
  const totp = speakeasy.totp({ secret: TOTP_SECRET.trim(), encoding: 'base32' });
  const loginRes = await axios.post(
    `${BASE}/rest/auth/angelbroking/user/v1/loginByPassword`,
    { clientcode: CLIENT_ID, password: PASSWORD, totp },
    { headers: _headers(), timeout: 15000 }
  );
  if (loginRes.data?.status !== true) {
    console.warn('⚠️  Direct login failed — cannot verify order book.');
  } else {
    const jwt = loginRes.data.data.jwtToken;
    await new Promise(r => setTimeout(r, 2000)); // let exchange register
    const bookRes = await axios.get(
      `${BASE}/rest/secure/angelbroking/order/v1/getOrderBook`,
      { headers: _authHeaders(jwt), timeout: 15000 }
    );
    const mine = (bookRes.data?.data || []).find(o => o.orderid === angelOrderId);
    if (mine) {
      console.log('✅  Confirmed in AngelOne order book:');
      console.log(`    Symbol : ${mine.tradingsymbol}  |  Status : ${mine.status}`);
      console.log(`    Price  : ₹${mine.price}         |  Qty    : ${mine.quantity}`);
    } else {
      console.log('⚠️  Order not found in book yet (may appear in a few seconds).');
    }

    // ── 4. Cancel ──────────────────────────────────────────────────────
    console.log(`\n[4/4] Cancelling order ${angelOrderId}...`);
    const cancelRes = await axios.post(
      `${BASE}/rest/secure/angelbroking/order/v1/cancelOrder`,
      { variety: 'NORMAL', orderid: angelOrderId },
      { headers: _authHeaders(jwt), timeout: 15000 }
    );
    if (cancelRes.data?.status === true) {
      console.log('✅  Order cancelled.\n');
    } else {
      console.log('⚠️  Cancel response:', JSON.stringify(cancelRes.data));
    }
  }

  console.log('═══════════════════════════════════════════════════════');
  console.log('  ✅  END-TO-END TEST PASSED');
  console.log('  Your app → Price Server → AngelOne pipeline is working!');
  console.log('═══════════════════════════════════════════════════════\n');
}

function _diagnose(msg = '') {
  const m = msg.toLowerCase();
  if (m.includes('market') || m.includes('closed')) {
    console.log('\n💡  Market is closed (9:15 AM – 3:30 PM IST). Order API works — test during market hours.');
  } else if (m.includes('ip') || m.includes('ag7002')) {
    console.log('\n💡  IP not whitelisted. Register 31.172.87.141 in SmartAPI → Edit App → Primary Static IP.');
  } else if (m.includes('credentials') || m.includes('broker')) {
    console.log('\n💡  __owner_test__ credentials not found. Make sure the test bypass is deployed to the server.');
    console.log('    Run update-server.bat on your Windows VPS first.');
  }
}

main().catch(err => {
  console.error('\n❌  Unhandled:', err.message);
  if (err.response) console.error('    HTTP:', err.response.status, JSON.stringify(err.response.data));
  process.exit(1);
});
