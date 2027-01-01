/**
 * test-shoonya-order.js — Shoonya order placement diagnostic
 * Run from the price-server directory on the Windows server:
 *   node test-shoonya-order.js
 */

// Force Google DNS — VPS local DNS (127.0.0.1) blocks broker domains
require('dns').setServers(['8.8.8.8', '1.1.1.1']);

require('dotenv').config();
const axios = require('axios');
const admin = require('firebase-admin');

// ── Init Firebase ─────────────────────────────────────────────────────────────
const sa = require('./firebase-service-account.json');
if (!admin.apps.length) admin.initializeApp({ credential: admin.credential.cert(sa) });

const BASE    = 'https://api.shoonya.com/NorenWClientAPI';
const USER_ID = '1b9LSrEg2aMIv9kD5JKRRtuuDHg2'; // Firebase UID

function jbody(obj) { return `jData=${JSON.stringify(obj)}`; }

async function run() {
  console.log('='.repeat(60));
  console.log('Shoonya Order Placement Diagnostic');
  console.log('='.repeat(60));

  // ── Load credentials from Firestore ───────────────────────────
  console.log('\n[1] Loading credentials from Firestore...');
  const snap = await admin.firestore()
    .collection('users').doc(USER_ID)
    .collection('broker_connections').doc('shoonya').get();

  if (!snap.exists) { console.log('❌ No Shoonya connection found'); return; }
  const d = snap.data();

  console.log('  user_id:      ', d.user_id || '❌ MISSING');
  console.log('  susertoken:   ', d.susertoken ? d.susertoken.slice(0,20)+'...' : '❌ MISSING');
  console.log('  token_expires:', d.token_expires_at ? new Date(d.token_expires_at).toISOString() : '❌ MISSING');
  console.log('  token expired?', Date.now() > (d.token_expires_at ?? 0));

  if (!d.susertoken) { console.log('❌ No token — reconnect Shoonya in the app first'); return; }
  if (Date.now() > (d.token_expires_at ?? 0)) { console.log('❌ Token expired — log in again via the app'); return; }

  const uid        = d.user_id;
  const token      = d.susertoken;
  const authHdrs   = { 'Content-Type': 'text/plain', 'Accept': 'application/json', 'Authorization': `Bearer ${token}` };

  // ── Test session with OrderBook ────────────────────────────────
  console.log('\n[2] Testing session with OrderBook...');
  const ob = await axios.post(`${BASE}/OrderBook`,
    jbody({ uid, actid: uid }),
    { headers: authHdrs, timeout: 10000, validateStatus: () => true }
  );
  console.log('  HTTP:', ob.status, '| stat:', ob.data?.stat, '| msg:', ob.data?.emsg ?? (Array.isArray(ob.data) ? ob.data.length + ' orders' : ''));
  if (ob.data?.stat === 'Not_Ok' && ob.data?.emsg?.includes('Invalid Session')) {
    console.log('  ❌ Session invalid —', ob.data?.emsg);
    console.log('  Please reconnect Shoonya in the app.');
    return;
  }
  if (ob.data?.stat === 'Not_Ok') {
    console.log('  ⚠️  OrderBook failed:', ob.data?.emsg, '— continuing with order test anyway...');
  } else {
    console.log('  ✅ Session valid');
  }

  // ── Try different order body formats ──────────────────────────
  console.log('\n[3] Testing order placement (SBIN, 1 qty, MKT, MIS)...');

  const baseOrder = {
    uid,
    actid:       uid,
    exch:        'NSE',
    tsym:        'SBIN-EQ',
    qty:         '1',
    prc:         '800',      // LMT price — use a valid price (SBIN ~800)
    trgprc:      '0',
    dscqty:      '0',
    prd:         'I',
    trantype:    'B',
    prctyp:      'LMT',      // LMT required — MKT not allowed for API orders
    ret:         'DAY',
    remarks:     'test',
    ordersource: 'API',
  };

  // Variant 1: without susertoken in body (new OAuth)
  console.log('\n  Variant 1: Bearer header only (no susertoken in body)');
  const r1 = await axios.post(`${BASE}/PlaceOrder`, jbody(baseOrder),
    { headers: authHdrs, timeout: 15000, validateStatus: () => true }
  );
  console.log('  HTTP:', r1.status, '| stat:', r1.data?.stat, '| msg:', r1.data?.emsg ?? r1.data?.norenordno ?? JSON.stringify(r1.data).slice(0,150));
  if (r1.data?.norenordno) { console.log('  ✅ ORDER PLACED! orderId:', r1.data.norenordno); process.exit(0); }

  // Variant 2: with susertoken in body (old API style)
  console.log('\n  Variant 2: susertoken in body');
  const r2 = await axios.post(`${BASE}/PlaceOrder`, jbody({ ...baseOrder, susertoken: token }),
    { headers: authHdrs, timeout: 15000, validateStatus: () => true }
  );
  console.log('  HTTP:', r2.status, '| stat:', r2.data?.stat, '| msg:', r2.data?.emsg ?? r2.data?.norenordno ?? JSON.stringify(r2.data).slice(0,150));
  if (r2.data?.norenordno) { console.log('  ✅ ORDER PLACED! orderId:', r2.data.norenordno); process.exit(0); }

  // Variant 3: old API base URL NorenWClientTP
  console.log('\n  Variant 3: old base URL NorenWClientTP');
  const r3 = await axios.post('https://api.shoonya.com/NorenWClientTP/PlaceOrder',
    jbody({ ...baseOrder, susertoken: token }),
    { headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Accept': 'application/json' }, timeout: 15000, validateStatus: () => true }
  );
  console.log('  HTTP:', r3.status, '| stat:', r3.data?.stat, '| msg:', r3.data?.emsg ?? r3.data?.norenordno ?? JSON.stringify(r3.data).slice(0,150));
  if (r3.data?.norenordno) { console.log('  ✅ ORDER PLACED! orderId:', r3.data.norenordno); process.exit(0); }

  // Variant 4: old API x-www-form with susertoken
  console.log('\n  Variant 4: NorenWClientTP x-www-form-urlencoded');
  const qs = require('querystring');
  const r4 = await axios.post('https://api.shoonya.com/NorenWClientTP/PlaceOrder',
    qs.stringify({ jData: JSON.stringify({ ...baseOrder, susertoken: token }), jKey: 'NORENAPI' }),
    { headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Accept': 'application/json' }, timeout: 15000, validateStatus: () => true }
  );
  console.log('  HTTP:', r4.status, '| stat:', r4.data?.stat, '| msg:', r4.data?.emsg ?? r4.data?.norenordno ?? JSON.stringify(r4.data).slice(0,150));
  if (r4.data?.norenordno) { console.log('  ✅ ORDER PLACED! orderId:', r4.data.norenordno); process.exit(0); }

  console.log('\n' + '='.repeat(60));
  console.log('No variant succeeded — check output above for clues');
  console.log('='.repeat(60));
  process.exit(0);
}

run().catch(e => { console.error('Fatal:', e.message); process.exit(1); });
