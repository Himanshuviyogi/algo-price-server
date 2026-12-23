/**
 * test-mstock-order.js — MStock order endpoint discovery
 * node test-mstock-order.js
 */

const axios     = require('axios');
const speakeasy = require('speakeasy');

const BASE       = 'https://api.miraeassetmaps.in';
const clientId   = 'MA9222536';
const password   = 'Zxcvbnm@1';
const apiKey     = 'PMUiAv6/kgHJh43KDLjpP6OG0ppk8z+ZSviaOdWeYH8=';
const totpSecret = 'B3KGRVIOCWFBAQQPEGF5XFE3AKUSFCCF';

async function getSession() {
  const totp1 = speakeasy.totp({ secret: totpSecret, encoding: 'base32' });
  const r1 = await axios.post(BASE + '/openapi/typeb/connect/login',
    { clientcode: clientId, password, totp: totp1, state: '' },
    { headers: { 'X-Mirae-Version':'1','Content-Type':'application/json','X-PrivateKey':apiKey }, timeout:15000, validateStatus:()=>true }
  );
  if (r1.data?.status !== true) throw new Error('Login failed: ' + r1.data?.message);
  const refreshToken = r1.data?.data?.refreshToken;
  const totp2 = speakeasy.totp({ secret: totpSecret, encoding: 'base32' });
  const r2 = await axios.post(BASE + '/openapi/typeb/session/verifytotp',
    { refreshToken, totp: totp2 },
    { headers: { 'X-Mirae-Version':'1','Content-Type':'application/json','X-PrivateKey':apiKey }, timeout:15000, validateStatus:()=>true }
  );
  if (r2.data?.status !== true) throw new Error('verifytotp failed: ' + r2.data?.message);
  return r2.data?.data?.jwtToken;
}

async function run() {
  console.log('='.repeat(60));
  const jwt = await getSession();
  console.log('✅ Session OK\n');

  const hdrs = {
    'X-Mirae-Version': '1',
    'Authorization':   `Bearer ${jwt}`,
    'X-PrivateKey':    apiKey,
    'Content-Type':    'application/json',
    'Accept':          'application/json',
  };

  // ── 1. Discover order endpoints ───────────────────────────────
  console.log('[1] Probing order endpoints...');
  const orderEndpoints = [
    '/openapi/typeb/orders/regular',
    '/openapi/typeb/orders',
    '/openapi/typeb/order',
    '/openapi/typeb/orders/placeorder',
    '/openapi/typeb/orders/place',
  ];

  const body = {
    variety: 'NORMAL', tradingsymbol: 'SBIN', symboltoken: '3045',
    exchange: 'NSE', transactiontype: 'BUY', ordertype: 'MARKET',
    producttype: 'INTRADAY', duration: 'DAY', price: '0',
    triggerprice: '0', quantity: '1', squareoff: '0', stoploss: '0',
  };

  for (const ep of orderEndpoints) {
    const r = await axios.post(BASE + ep, body, { headers: hdrs, timeout:10000, validateStatus:()=>true });
    console.log(`  POST ${ep} -> HTTP ${r.status} | body: ${JSON.stringify(r.data).slice(0,120)}`);
  }

  // ── 2. Check what order book returns (to see field names) ─────
  console.log('\n[2] Order book raw response (field names):');
  const ob = await axios.get(BASE + '/openapi/typeb/orders', { headers: hdrs, timeout:10000, validateStatus:()=>true });
  console.log('  HTTP:', ob.status);
  if (ob.data?.data && Array.isArray(ob.data.data) && ob.data.data.length > 0) {
    console.log('  First order keys:', Object.keys(ob.data.data[0]));
    console.log('  First order:', JSON.stringify(ob.data.data[0]).slice(0,300));
  } else {
    console.log('  Response:', JSON.stringify(ob.data).slice(0,200));
  }

  // ── 3. Try the MAPS npm package endpoints ─────────────────────
  console.log('\n[3] Trying MAPS SDK endpoint patterns...');
  // From the official SDK: placeOrder uses /openapi/typeb/orders with POST
  const r2 = await axios.post(BASE + '/openapi/typeb/orders',
    body, { headers: hdrs, timeout:10000, validateStatus:()=>true }
  );
  console.log('  POST /openapi/typeb/orders ->', r2.status, JSON.stringify(r2.data).slice(0,200));

  // ── 4. Try with variety in URL path ──────────────────────────
  console.log('\n[4] Trying variety in URL path...');
  const r3 = await axios.post(BASE + '/openapi/typeb/orders/NORMAL',
    body, { headers: hdrs, timeout:10000, validateStatus:()=>true }
  );
  console.log('  POST /openapi/typeb/orders/NORMAL ->', r3.status, JSON.stringify(r3.data).slice(0,200));

  // ── 5. Check raw 400 response body ───────────────────────────
  console.log('\n[5] Raw 400 response from /orders/regular:');
  const r4 = await axios.post(BASE + '/openapi/typeb/orders/regular',
    body, { headers: { ...hdrs, 'Accept': '*/*' }, timeout:10000, validateStatus:()=>true }
  );
  console.log('  Status:', r4.status);
  console.log('  Headers:', JSON.stringify(r4.headers));
  console.log('  Body:', JSON.stringify(r4.data));

  console.log('\n' + '='.repeat(60));
}

run().catch(console.error);
