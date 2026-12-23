/**
 * test-mstock-order.js — Find correct symboltoken and place order
 * node test-mstock-order.js
 */

const axios     = require('axios');
const speakeasy = require('speakeasy');
const https     = require('https');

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

  // ── 1. Try MStock's public instrument CSV files ───────────────
  console.log('[1] Fetching MStock instrument master CSV...');
  const csvUrls = [
    'https://api.miraeassetmaps.in/openapi/typeb/instruments/scriptmaster',
    'https://www.mstock.trade/files/NSEScripMaster.txt',
    'https://www.mstock.trade/files/NSEScripMaster.csv',
    'https://api.miraeassetmaps.in/NSEScripMaster.txt',
  ];

  let sbinToken = null;

  for (const url of csvUrls) {
    try {
      const r = await axios.get(url, {
        headers: url.includes('openapi') ? hdrs : { 'Accept': '*/*' },
        timeout: 20000,
        validateStatus: () => true,
        responseType: 'text',
      });
      console.log(`  ${url} -> HTTP ${r.status} | size: ${String(r.data).length} bytes`);
      if (r.status === 200 && r.data && String(r.data).length > 100) {
        const lines = String(r.data).split('\n').filter(l =>
          l.toUpperCase().includes('SBIN') && l.toUpperCase().includes('NSE')
        );
        console.log(`  SBIN matches: ${lines.length}`);
        lines.slice(0,3).forEach(l => console.log('   ', l.slice(0,120)));
        if (lines.length > 0) {
          // CSV format varies — log all fields
          const parts = lines[0].split(',');
          console.log('  Fields:', parts.map((v,i) => `[${i}]${v.trim()}`).join(' | '));
        }
        break;
      }
    } catch(e) {
      console.log(`  ${url} -> ERROR: ${e.message}`);
    }
  }

  // ── 2. Try the MAPS quote API to look up SBIN token ──────────
  console.log('\n[2] Trying quote API for SBIN token...');
  const quoteEndpoints = [
    { method:'GET',  url: BASE+'/openapi/typeb/instruments/quote/ltp', params:{ i:'NSE:SBIN' } },
    { method:'GET',  url: BASE+'/openapi/typeb/quote',                 params:{ exchange:'NSE', tradingsymbol:'SBIN' } },
    { method:'POST', url: BASE+'/openapi/typeb/instruments/search',    body:{ searchscrip:'SBIN', exchange:'NSE' } },
    { method:'POST', url: BASE+'/openapi/typeb/search',                body:{ searchscrip:'SBIN', exchange:'NSE' } },
    { method:'GET',  url: BASE+'/openapi/typeb/instruments/quote/ltp', params:{ exchange:'NSE', tradingsymbol:'SBIN' } },
  ];

  for (const ep of quoteEndpoints) {
    const r = ep.method === 'GET'
      ? await axios.get(ep.url, { headers: hdrs, params: ep.params, timeout:8000, validateStatus:()=>true })
      : await axios.post(ep.url, ep.body, { headers: hdrs, timeout:8000, validateStatus:()=>true });
    if (r.status !== 404) {
      console.log(`  ${ep.method} ${ep.url.replace(BASE,'')} -> ${r.status} ${JSON.stringify(r.data).slice(0,150)}`);
      if (r.status === 200) {
        const d = r.data?.data;
        const token = (Array.isArray(d) ? d[0] : d)?.symboltoken ?? (Array.isArray(d) ? d[0] : d)?.token;
        if (token) { sbinToken = token; console.log('  ✅ Token found:', token); }
      }
    }
  }

  // ── 3. Try known tokens for SBIN ─────────────────────────────
  console.log('\n[3] Trying known SBIN symboltoken values...');
  const knownTokens = ['3045', '11536', '3406', '20', 'SBIN', ''];

  for (const token of knownTokens) {
    const body = {
      variety: 'NORMAL',
      tradingsymbol: 'SBIN',
      symboltoken: token,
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
    if (token === '') delete body.symboltoken;

    const r = await axios.post(BASE + '/openapi/typeb/orders/regular', body,
      { headers: hdrs, timeout:10000, validateStatus:()=>true }
    );
    const msg = r.data?.[0]?.message ?? r.data?.message ?? r.data?.data?.message ?? '';
    const orderId = r.data?.[0]?.data?.orderid ?? r.data?.data?.orderid;
    console.log(`  token="${token}" -> HTTP ${r.status} | msg: ${msg} | orderId: ${orderId ?? 'none'}`);
    if (orderId) { console.log('  ✅ ORDER PLACED! orderId:', orderId); break; }
    if (!msg.includes('Invalid trading symbol') && r.status !== 400) break;
  }

  console.log('\n' + '='.repeat(60));
}

run().catch(console.error);
