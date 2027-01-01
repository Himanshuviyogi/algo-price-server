/**
 * test-mstock-order.js — Find correct symbol format
 * node test-mstock-order.js
 */

// Force Google DNS — VPS local DNS (127.0.0.1) blocks broker domains
require('dns').setServers(['8.8.8.8', '1.1.1.1']);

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
  const refreshToken = r1.data?.data?.refreshToken;
  const totp2 = speakeasy.totp({ secret: totpSecret, encoding: 'base32' });
  const r2 = await axios.post(BASE + '/openapi/typeb/session/verifytotp',
    { refreshToken, totp: totp2 },
    { headers: { 'X-Mirae-Version':'1','Content-Type':'application/json','X-PrivateKey':apiKey }, timeout:15000, validateStatus:()=>true }
  );
  return r2.data?.data?.jwtToken;
}

async function run() {
  console.log('='.repeat(60));
  const jwt = await getSession();
  const hdrs = {
    'X-Mirae-Version': '1',
    'Authorization':   `Bearer ${jwt}`,
    'X-PrivateKey':    apiKey,
    'Content-Type':    'application/json',
    'Accept':          'application/json',
  };

  // ── 1. Check NSEScripMaster full content ─────────────────────
  console.log('[1] NSEScripMaster.txt full content:');
  const csv = await axios.get('https://www.mstock.trade/files/NSEScripMaster.txt',
    { timeout:10000, validateStatus:()=>true, responseType:'text' }
  );
  console.log('  Size:', csv.data?.length, 'bytes');
  console.log('  Content:', JSON.stringify(csv.data));

  // Also try different CSV URLs
  const csvUrls = [
    'https://www.mstock.trade/NSEScripMaster.txt',
    'https://www.mstock.trade/NSEScripMaster.csv',
    'https://trade.mstock.com/files/NSEScripMaster.txt',
    'https://api.miraeassetmaps.in/NSEScripMaster.txt',
    'https://api.miraeassetmaps.in/files/NSEScripMaster.txt',
  ];
  for (const url of csvUrls) {
    const r = await axios.get(url, { timeout:8000, validateStatus:()=>true, responseType:'text' });
    if (r.status === 200 && r.data?.length > 200) {
      console.log(`\n  Found at: ${url} (${r.data.length} bytes)`);
      const lines = r.data.split('\n').filter(l => l.toUpperCase().includes('SBIN'));
      console.log('  SBIN lines:', lines.slice(0,2));
      break;
    } else {
      console.log(`  ${url} -> ${r.status} (${r.data?.length ?? 0} bytes)`);
    }
  }

  // ── 2. Check positions/holdings for real symbol format ────────
  console.log('\n[2] Checking positions for real symbol format...');
  const pos = await axios.get(BASE + '/openapi/typeb/portfolio/positions',
    { headers: hdrs, timeout:10000, validateStatus:()=>true }
  );
  console.log('  Positions HTTP:', pos.status);
  if (pos.data?.data?.net?.length > 0) {
    console.log('  First position:', JSON.stringify(pos.data.data.net[0]).slice(0,200));
  } else if (pos.data?.data?.length > 0) {
    console.log('  First position:', JSON.stringify(pos.data.data[0]).slice(0,200));
  } else {
    console.log('  No positions found');
  }

  // ── 3. Try different tradingsymbol formats for SBIN ───────────
  console.log('\n[3] Trying different tradingsymbol formats...');
  const symbols = [
    'SBIN',
    'SBIN-EQ',
    'SBIN EQ',
    'State Bank of India',
    'SBIN.EQ',
    'NSE:SBIN',
  ];

  for (const sym of symbols) {
    const body = {
      variety: 'NORMAL',
      tradingsymbol: sym,
      symboltoken: '3045',
      exchange: 'NSE',
      transactiontype: 'BUY',
      ordertype: 'MARKET',
      producttype: 'INTRADAY',
      duration: 'DAY',
      price: '0',
      triggerprice: '0',
      quantity: '1',
      squareoff: '0',
      stoploss: '0',
    };
    const r = await axios.post(BASE + '/openapi/typeb/orders/regular', body,
      { headers: hdrs, timeout:10000, validateStatus:()=>true }
    );
    const msg = r.data?.[0]?.message ?? r.data?.message ?? '';
    const orderId = r.data?.[0]?.data?.orderid ?? r.data?.data?.orderid;
    console.log(`  "${sym}" -> ${r.status} | ${msg} | orderId:${orderId ?? 'none'}`);
    if (orderId) { console.log('  ✅ ORDER PLACED!'); break; }
  }

  // ── 4. Check if there's a scripmaster on Angel One format ─────
  // MStock is built on Angel One infrastructure — try Angel One token for SBIN
  console.log('\n[4] Trying Angel One token 3045 with SBIN-EQ...');
  const r = await axios.post(BASE + '/openapi/typeb/orders/regular',
    { variety:'NORMAL', tradingsymbol:'SBIN-EQ', symboltoken:'3045',
      exchange:'NSE', transactiontype:'BUY', ordertype:'MARKET',
      producttype:'INTRADAY', duration:'DAY', price:'0',
      triggerprice:'0', quantity:'1', squareoff:'0', stoploss:'0' },
    { headers: hdrs, timeout:10000, validateStatus:()=>true }
  );
  console.log('  SBIN-EQ token 3045 ->', r.status, r.data?.[0]?.message ?? r.data?.message ?? JSON.stringify(r.data).slice(0,100));

  console.log('\n' + '='.repeat(60));
}

run().catch(console.error);
