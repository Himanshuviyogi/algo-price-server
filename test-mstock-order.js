/**
 * test-mstock-order.js — MStock order placement diagnostic
 * Run from the price-server directory on the Windows server:
 *   node test-mstock-order.js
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
  console.log('MStock Order Placement Diagnostic');
  console.log('='.repeat(60));

  const jwt = await getSession();
  console.log('✅ Session obtained\n');

  const hdrs = {
    'X-Mirae-Version': '1',
    'Authorization':   `Bearer ${jwt}`,
    'X-PrivateKey':    apiKey,
    'Content-Type':    'application/json',
    'Accept':          'application/json',
  };

  // ── 1. Fetch instrument master to find SBIN token ──────────────
  console.log('[1] Fetching instrument master for SBIN token...');
  const masterEndpoints = [
    '/openapi/typeb/instruments/scriptmaster',
    '/openapi/typeb/instruments/master',
    '/openapi/typeb/market/scriptmaster',
  ];

  let sbinToken = null;
  for (const ep of masterEndpoints) {
    const r = await axios.get(BASE + ep, { headers: hdrs, timeout:30000, validateStatus:()=>true });
    console.log('  ', ep, '->', r.status);
    if (r.status === 200) {
      const text = typeof r.data === 'string' ? r.data : JSON.stringify(r.data);
      const lines = text.split('\n').filter(l => l.includes('SBIN') && l.includes('NSE'));
      if (lines.length > 0) {
        console.log('  SBIN lines:', lines.slice(0,2));
        // Try to extract token — usually second field in CSV
        const parts = lines[0].split(',');
        sbinToken = parts[1] || parts[0];
        console.log('  Extracted token:', sbinToken);
      }
      break;
    }
  }

  // ── 2. Try LTP/quote endpoint to get token ────────────────────
  console.log('\n[2] Trying LTP endpoint for SBIN...');
  const ltpEndpoints = [
    { url: BASE + '/openapi/typeb/instruments/quote/ltp', params: { i: 'NSE:SBIN' } },
    { url: BASE + '/openapi/typeb/quote/ltp', params: { i: 'NSE:SBIN' } },
  ];
  for (const { url, params } of ltpEndpoints) {
    const r = await axios.get(url, { headers: hdrs, params, timeout:10000, validateStatus:()=>true });
    console.log('  ', url.replace(BASE,''), '->', r.status, JSON.stringify(r.data).slice(0,150));
    if (r.status === 200 && r.data?.data) {
      const d = r.data.data?.fetched?.[0] ?? r.data.data;
      sbinToken = d?.symboltoken ?? d?.token ?? sbinToken;
      console.log('  Token from LTP:', sbinToken);
    }
  }

  // ── 3. Try orders with different symboltoken values ───────────
  console.log('\n[3] Testing order placement...');

  const tokenTests = [
    { label: 'token=3045 (standard SBIN)',  symboltoken: '3045' },
    { label: 'token=SBIN (symbol as token)', symboltoken: 'SBIN' },
    { label: 'no symboltoken field',         symboltoken: null },
  ];
  if (sbinToken && sbinToken !== '3045' && sbinToken !== 'SBIN') {
    tokenTests.unshift({ label: `token=${sbinToken} (from master)`, symboltoken: sbinToken });
  }

  for (const { label, symboltoken } of tokenTests) {
    const body = {
      variety:         'NORMAL',
      tradingsymbol:   'SBIN',
      exchange:        'NSE',
      transactiontype: 'BUY',
      ordertype:       'MARKET',
      producttype:     'INTRADAY',
      duration:        'DAY',
      price:           '0',
      triggerprice:    '0',
      quantity:        '1',
      squareoff:       '0',
      stoploss:        '0',
    };
    if (symboltoken !== null) body.symboltoken = symboltoken;

    const r = await axios.post(BASE + '/openapi/typeb/orders/regular', body,
      { headers: hdrs, timeout:15000, validateStatus:()=>true }
    );
    const msg = r.data?.message ?? '';
    const status = r.data?.status;
    const orderId = r.data?.data?.orderid ?? r.data?.data?.order_id;
    console.log(`  ${label}:`);
    console.log(`    HTTP ${r.status} | status=${status} | msg=${msg} | orderId=${orderId ?? 'none'}`);
    if (orderId) {
      console.log(`  ✅ ORDER PLACED! orderId=${orderId}`);
      break;
    }
  }

  console.log('\n' + '='.repeat(60));
  console.log('Done');
  console.log('='.repeat(60));
}

run().catch(console.error);
