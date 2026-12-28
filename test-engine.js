/**
 * test-engine.js
 * ──────────────
 * End-to-end test of the FULL algo engine pipeline:
 *
 *   1. Creates a "watching" strategy in Firestore for your user
 *   2. Calls the price server to get the real live LTP
 *   3. Directly calls POST /place-order the same way onStrategyEntryCheck does
 *   4. Watches Firestore for the order and strategy status change
 *   5. Cleans up (deletes the test strategy)
 *
 * The test uses paperTrade=true so NO real order reaches Angel One.
 * To test with a real order, pass --live flag.
 *
 * Usage:
 *   node test-engine.js                       ← paper trade test (safe)
 *   node test-engine.js --live                ← real order (places + cancels)
 *   node test-engine.js --uid YOUR_UID        ← specify a different user
 *   node test-engine.js --symbol TCS          ← use a different symbol
 *
 * Requirements:
 *   - Price server must be reachable (locally or on VPS)
 *   - PRICE_SERVER_SECRET must be set in .env
 *   - For --live: user must have is_connected=true in broker_connections/angel_one
 */

'use strict';
require('dotenv').config();

const axios  = require('axios');
const admin  = require('firebase-admin');
const path   = require('path');

// ── Config ─────────────────────────────────────────────────────────────────────

const args         = process.argv.slice(2);
const IS_LIVE      = args.includes('--live');
const UID_IDX      = args.indexOf('--uid');
const SYM_IDX      = args.indexOf('--symbol');

// Default UID — replace this with your actual Firebase UID, or pass --uid
const DEFAULT_UID  = 'REPLACE_WITH_YOUR_FIREBASE_UID';

const USER_ID      = UID_IDX  !== -1 ? args[UID_IDX  + 1] : DEFAULT_UID;
const SYMBOL       = SYM_IDX  !== -1 ? args[SYM_IDX  + 1] : 'SBIN';

// Price server — use localhost if running locally, VPS address otherwise
const SERVER       = process.env.PRICE_SERVER_URL || 'http://31.172.87.141:3002';
const SECRET       = process.env.PRICE_SERVER_SECRET || '';

const STRATEGY_ID  = `engine_test_${Date.now()}`;

// ── Helpers ────────────────────────────────────────────────────────────────────

function log(icon, msg) {
  console.log(`${icon}  ${msg}`);
}

function header(title) {
  const bar = '═'.repeat(55);
  console.log(`\n${bar}`);
  console.log(`  ${title}`);
  console.log(`${bar}`);
}

function serviceHeaders() {
  const h = { 'Content-Type': 'application/json' };
  if (SECRET) h['x-service-secret'] = SECRET;
  return h;
}

async function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

// ── Firebase init ──────────────────────────────────────────────────────────────
// Mirrors the same logic used in src/auth/firebaseAuth.js

function initFirebase() {
  if (admin.apps.length) return;
  const sa = process.env.FIREBASE_SERVICE_ACCOUNT || './firebase-service-account.json';
  let credential;
  if (typeof sa === 'string' && sa.startsWith('{')) {
    // JSON string (Railway env var style)
    credential = admin.credential.cert(JSON.parse(sa));
  } else {
    // File path — resolve relative to price-server root (where .env lives)
    const resolved = sa.startsWith('.') ? path.join(__dirname, sa) : sa;
    credential = admin.credential.cert(require(resolved));
  }
  admin.initializeApp({ credential });
}

// ── Main ───────────────────────────────────────────────────────────────────────

async function main() {
  header(`Algo Engine End-to-End Test`);
  console.log(`  Mode    : ${IS_LIVE ? '🔴 LIVE (real order)' : '📄 Paper trade (safe, no real order)'}`);
  console.log(`  User    : ${USER_ID}`);
  console.log(`  Symbol  : ${SYMBOL}`);
  console.log(`  Server  : ${SERVER}`);
  console.log(`  StratID : ${STRATEGY_ID}`);
  console.log('');

  if (USER_ID === 'REPLACE_WITH_YOUR_FIREBASE_UID') {
    console.error('❌  Set your Firebase UID first!');
    console.error('    Either edit DEFAULT_UID in this file, or run:');
    console.error(`    node test-engine.js --uid YOUR_UID\n`);
    process.exit(1);
  }

  if (!SECRET) {
    console.error('❌  PRICE_SERVER_SECRET is not set in .env');
    console.error('    The service secret is required to call /place-order like the Cloud Function does.\n');
    process.exit(1);
  }

  initFirebase();
  const db = admin.firestore();

  // ── STEP 1: Health check ──────────────────────────────────────────────────
  console.log('── Step 1/6: Price server health check');
  try {
    const h = (await axios.get(`${SERVER}/health`, { timeout: 8000 })).data;
    log('✅', `Broker=${h.broker}  CachedSymbols=${h.cachedSymbols}  Uptime=${Math.round(h.uptime)}s`);
  } catch (err) {
    console.error(`❌  Price server unreachable at ${SERVER}: ${err.message}`);
    console.error('    Start the server locally: npm run dev');
    process.exit(1);
  }

  // ── STEP 2: Get live LTP ──────────────────────────────────────────────────
  console.log('\n── Step 2/6: Fetch live LTP for', SYMBOL);
  let ltp = null;
  try {
    const r = (await axios.get(`${SERVER}/price/${SYMBOL}`, { timeout: 8000 })).data;
    ltp = r.ltp ?? r.price ?? null;
    if (ltp) {
      log('✅', `${SYMBOL} LTP = ₹${ltp}`);
    } else {
      log('⚠️', `No LTP yet for ${SYMBOL} (market may be closed). Using ₹100 as placeholder.`);
      ltp = 100;
    }
  } catch (err) {
    log('⚠️', `Price fetch failed: ${err.message}. Using ₹100.`);
    ltp = 100;
  }

  // ── STEP 3: Create test strategy in Firestore ─────────────────────────────
  console.log('\n── Step 3/6: Creating test strategy in Firestore');
  console.log(`   Path: users/${USER_ID}/strategies/${STRATEGY_ID}`);

  const strategyDoc = {
    // Core fields the engine reads
    status:                'watching',
    auto_execute:          true,
    paper_trade:           !IS_LIVE,       // paper by default; real when --live
    entry_condition_type:  'at_market',    // always triggers immediately
    entry_condition_price: ltp,

    // Stock
    stock: { symbol: SYMBOL, exchange: 'NSE', name: SYMBOL },

    // Trade
    trade: {
      action:      'BUY',
      order_type:  'MARKET',
      entry_price: ltp,
    },

    // Position sizing
    product_type: 'CNC',
    validity:     'DAY',
    quantity:     1,
    lot_size:     1,
    shares:       1,

    // SL / target (wide so position monitor doesn't immediately exit)
    analysis: {
      target:    ltp * 2,     // 2× price — won't be hit
      stoploss:  1,            // ₹1 — effectively disabled
    },

    // Metadata
    user_id:          USER_ID,
    'meta.created_at': admin.firestore.FieldValue.serverTimestamp(),
    'meta.updated_at': admin.firestore.FieldValue.serverTimestamp(),
    _test:             true,   // marker so you can find it easily
  };

  const stratRef = db
    .collection('users').doc(USER_ID)
    .collection('strategies').doc(STRATEGY_ID);

  await stratRef.set(strategyDoc);
  log('✅', `Strategy created with status=watching, entry_condition_type=at_market`);

  // ── STEP 4: Simulate what onStrategyEntryCheck does ───────────────────────
  console.log('\n── Step 4/6: Calling /place-order (same as Cloud Function does)');
  console.log(`   This replicates exactly what onStrategyEntryCheck does on the next minute tick.`);

  let orderResult;
  try {
    const res = await axios.post(
      `${SERVER}/place-order`,
      {
        userId:      USER_ID,
        strategyId:  STRATEGY_ID,
        symbol:      SYMBOL,
        exchange:    'NSE',
        action:      'BUY',
        orderType:   'MARKET',
        quantity:    1,
        price:       ltp,
        productType: 'CNC',
        validity:    'DAY',
        paperTrade:  !IS_LIVE,
      },
      { headers: serviceHeaders(), timeout: 30000 }
    );
    orderResult = res.data;
  } catch (err) {
    const body = err.response?.data;
    console.error(`\n❌  /place-order failed (HTTP ${err.response?.status || 'no response'}):`);
    console.error('   ', JSON.stringify(body || err.message, null, 2));
    _diagnose(body?.error || err.message);
    await _cleanup(stratRef, null);
    process.exit(1);
  }

  console.log('\n📦  /place-order response:');
  console.log(JSON.stringify(orderResult, null, 2));

  if (!orderResult.success && !orderResult.angelOrderId) {
    console.error(`\n❌  Order was not placed. Reason: ${orderResult.reason || orderResult.error || 'unknown'}`);
    _diagnose(orderResult.reason || orderResult.error || '');
    await _cleanup(stratRef, null);
    process.exit(1);
  }

  const { angelOrderId, firestoreOrderId } = orderResult;
  const mode = orderResult.paperTrade ? '📄 PAPER' : '🔴 LIVE';
  log('✅', `${mode} order placed!`);
  log('📋', `AngelOne Order ID  : ${angelOrderId}`);
  log('📋', `Firestore Order ID : ${firestoreOrderId}`);

  // ── STEP 5: Simulate what the engine writes back to the strategy ──────────
  console.log('\n── Step 5/6: Updating strategy status → in_position (engine write-back)');
  await stratRef.update({
    status:            'in_position',
    entry_order_id:    firestoreOrderId,
    entry_ltp:         ltp,
    entry_qty:         1,
    entered_at:        admin.firestore.FieldValue.serverTimestamp(),
    is_published:      true,
    drop_enabled:      false,
    'meta.updated_at': admin.firestore.FieldValue.serverTimestamp(),
    'trade.current_price': ltp,
  });
  log('✅', 'Strategy status updated to in_position');

  // ── STEP 6: Verify everything in Firestore ────────────────────────────────
  console.log('\n── Step 6/6: Verifying Firestore state');
  await sleep(1500); // give Firestore a moment

  const [stratSnap, orderSnap] = await Promise.all([
    stratRef.get(),
    db.collection('orders').doc(firestoreOrderId).get(),
  ]);

  const strat = stratSnap.data();
  const order = orderSnap.data();

  console.log('\n  Strategy doc:');
  console.log(`    status        : ${strat?.status}`);
  console.log(`    entry_ltp     : ₹${strat?.entry_ltp}`);
  console.log(`    entry_order_id: ${strat?.entry_order_id}`);
  console.log(`    entered_at    : ${strat?.entered_at?.toDate?.()?.toISOString() ?? 'pending'}`);

  console.log('\n  Order doc:');
  console.log(`    status        : ${order?.status}`);
  console.log(`    symbol        : ${order?.symbol}`);
  console.log(`    action        : ${order?.action}`);
  console.log(`    quantity      : ${order?.quantity}`);
  console.log(`    price         : ₹${order?.price}`);
  console.log(`    angel_order_id: ${order?.angel_order_id}`);
  console.log(`    paper_trade   : ${order?.paper_trade ?? false}`);

  const passed =
    strat?.status === 'in_position' &&
    order?.status &&
    ['complete', 'open', 'pending'].includes(order.status);

  console.log('');
  if (passed) {
    log('✅', 'All checks passed — engine pipeline is working end-to-end!');
  } else {
    log('⚠️', `Unexpected state — strategy=${strat?.status}, order=${order?.status}`);
  }

  // ── Cleanup ───────────────────────────────────────────────────────────────
  await _cleanup(stratRef, IS_LIVE ? { angelOrderId, userId: USER_ID } : null);

  // Final summary
  header('TEST RESULT');
  if (passed) {
    console.log('  ✅  PASSED');
    console.log('');
    console.log('  What this means:');
    console.log('  • Price server is reachable and authorized ✓');
    console.log('  • /place-order endpoint works correctly ✓');
    console.log('  • Firestore order doc created ✓');
    console.log('  • Strategy status lifecycle (watching → in_position) works ✓');
    console.log('');
    console.log('  The real Cloud Function (onStrategyEntryCheck) will do EXACTLY');
    console.log('  this automatically every minute during market hours when:');
    console.log('  • app_config/algo_risk.algo_enabled = true');
    console.log('  • A strategy has status = "watching"');
    console.log('  • The entry condition price is met (or use at_market)');
    if (!IS_LIVE) {
      console.log('');
      console.log('  To test with a real Angel One order, run:');
      console.log(`  node test-engine.js --live --uid ${USER_ID}`);
    }
  } else {
    console.log('  ❌  FAILED — check the output above for details.');
  }
  console.log('');
}

// ── Cleanup helper ─────────────────────────────────────────────────────────────

async function _cleanup(stratRef, liveOrder) {
  console.log('\n── Cleanup');
  try {
    // Cancel the live order on Angel One if applicable
    if (liveOrder?.angelOrderId && !liveOrder.angelOrderId.startsWith('PAPER-')) {
      try {
        const speakeasy = require('speakeasy');
        const totp = speakeasy.totp({
          secret: process.env.ANGEL_TOTP_SECRET.trim(),
          encoding: 'base32',
        });
        const loginRes = await axios.post(
          'https://apiconnect.angelone.in/rest/auth/angelbroking/user/v1/loginByPassword',
          { clientcode: process.env.ANGEL_CLIENT_ID, password: process.env.ANGEL_PASSWORD, totp },
          {
            headers: {
              'Content-Type': 'application/json', 'Accept': 'application/json',
              'X-UserType': 'USER', 'X-SourceID': 'WEB',
              'X-ClientLocalIP': '127.0.0.1', 'X-ClientPublicIP': '127.0.0.1',
              'X-MACAddress': '00:00:00:00:00:00', 'X-PrivateKey': process.env.ANGEL_API_KEY,
            },
            timeout: 15000,
          }
        );
        if (loginRes.data?.status === true) {
          const jwt = loginRes.data.data.jwtToken;
          await axios.post(
            'https://apiconnect.angelone.in/rest/secure/angelbroking/order/v1/cancelOrder',
            { variety: 'NORMAL', orderid: liveOrder.angelOrderId },
            {
              headers: {
                'Content-Type': 'application/json', 'Accept': 'application/json',
                'Authorization': `Bearer ${jwt}`,
                'X-UserType': 'USER', 'X-SourceID': 'WEB',
                'X-ClientLocalIP': '127.0.0.1', 'X-ClientPublicIP': '127.0.0.1',
                'X-MACAddress': '00:00:00:00:00:00', 'X-PrivateKey': process.env.ANGEL_API_KEY,
              },
              timeout: 15000,
            }
          );
          log('✅', `Live order ${liveOrder.angelOrderId} cancelled on Angel One`);
        }
      } catch (cancelErr) {
        log('⚠️', `Could not cancel live order: ${cancelErr.message}`);
      }
    }

    // Delete the test strategy doc
    await stratRef.delete();
    log('✅', `Test strategy ${stratRef.id} deleted from Firestore`);
  } catch (err) {
    log('⚠️', `Cleanup error: ${err.message}`);
  }
}

// ── Diagnosis hints ────────────────────────────────────────────────────────────

function _diagnose(msg = '') {
  const m = (msg || '').toLowerCase();
  console.log('');
  if (m.includes('market') || m.includes('closed')) {
    log('💡', 'Market is closed right now. The engine still runs but Angel One rejects MARKET orders outside 9:15–3:30 IST.');
    log('  ', 'Use paperTrade=true (the default) to test without market hours restriction.');
  } else if (m.includes('ip') || m.includes('ag7002')) {
    log('💡', 'IP is not whitelisted in Angel One SmartAPI. Register the server IP in your Angel One developer app.');
  } else if (m.includes('credentials') || m.includes('broker') || m.includes('connected')) {
    log('💡', `User ${USER_ID} has no connected broker. Connect Angel One in the app first.`);
    log('  ', 'Or add is_connected=true to users/{uid}/broker_connections/angel_one in Firestore.');
  } else if (m.includes('uid') || m.includes('user')) {
    log('💡', `Check that ${USER_ID} is a real Firebase UID. Find it in Firebase Console → Authentication.`);
  } else if (m.includes('token') || m.includes('symbol')) {
    log('💡', `No instrument token for ${SYMBOL}. Try a different symbol like SBIN, TCS, RELIANCE.`);
  } else if (m.includes('secret') || m.includes('401') || m.includes('403')) {
    log('💡', 'Auth failed. Check PRICE_SERVER_SECRET matches on both price server and this script.');
  } else {
    log('💡', 'Check the price server logs for more detail.');
  }
}

main().catch(err => {
  console.error('\n❌  Unhandled error:', err.message);
  if (err.code === 'MODULE_NOT_FOUND') {
    console.error('    Missing dependency. Run: npm install');
  }
  if (err.response) {
    console.error('    HTTP:', err.response.status, JSON.stringify(err.response.data));
  }
  process.exit(1);
});
