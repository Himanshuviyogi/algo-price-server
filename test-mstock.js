/**
 * test-mstock.js — MStock API diagnostic test script
 * Run from the price-server directory on the Windows server:
 *   node test-mstock.js
 */

const axios    = require('axios');
const speakeasy = require('speakeasy');
const https    = require('https');

const BASE       = 'https://api.miraeassetmaps.in';
const clientId   = 'MA9222536';
const password   = 'Zxcvbnm@1';
const apiKey     = 'PMUiAv6/kgHJh43KDLjpP6OG0ppk8z+ZSviaOdWeYH8=';
const totpSecret = 'B3KGRVIOCWFBAQQPEGF5XFE3AKUSFCCF';

async function run() {
  console.log('='.repeat(60));
  console.log('MStock API Diagnostic Test');
  console.log('='.repeat(60));

  // ── 1. Check outbound IP ───────────────────────────────────────
  console.log('\n[1] Checking outbound IP...');
  try {
    const r = await axios.get('https://api.ipify.org?format=json', { timeout: 5000 });
    console.log('    Outbound IP:', r.data.ip);
  } catch (e) {
    console.log('    ERROR:', e.message);
  }

  // ── 2. Check connectivity to MStock ───────────────────────────
  console.log('\n[2] Checking connectivity to api.miraeassetmaps.in...');
  try {
    const r = await axios.get(BASE + '/openapi/typeb/connect/login', {
      timeout: 8000, validateStatus: () => true
    });
    console.log('    HTTP status:', r.status, '(405 = endpoint exists, good)');
  } catch (e) {
    console.log('    ERROR connecting:', e.message);
  }

  // ── 3. Also check old base URL ─────────────────────────────────
  console.log('\n[3] Checking old base URL api.mstock.trade...');
  try {
    const r = await axios.post('https://api.mstock.trade/openapi/typeb/connect/login',
      { clientcode: 'test', password: 'test', totp: '000000', state: '' },
      { headers: { 'X-Mirae-Version':'1','Content-Type':'application/json' }, timeout:8000, validateStatus:()=>true }
    );
    console.log('    HTTP status:', r.status, r.data?.message ?? '');
  } catch (e) {
    console.log('    ERROR:', e.message);
  }

  // ── 4. Step 1: Login ───────────────────────────────────────────
  console.log('\n[4] Step 1: Login on api.miraeassetmaps.in...');
  const totp = speakeasy.totp({ secret: totpSecret, encoding: 'base32' });
  console.log('    TOTP:', totp);

  let jwtToken = null;
  try {
    const r = await axios.post(BASE + '/openapi/typeb/connect/login',
      { clientcode: clientId, password, totp, state: '' },
      { headers: { 'X-Mirae-Version':'1','Content-Type':'application/json','X-PrivateKey':apiKey }, timeout:15000, validateStatus:()=>true }
    );
    console.log('    HTTP:', r.status, '| status:', r.data?.status, '| msg:', r.data?.message);
    if (r.data?.status === true) {
      jwtToken = r.data?.data?.jwtToken;
      console.log('    ✅ Login SUCCESS — jwtToken received:', jwtToken ? 'yes' : 'NO');
    } else {
      console.log('    ❌ Login FAILED');
      console.log('    Full response:', JSON.stringify(r.data));
    }
  } catch (e) {
    console.log('    ERROR:', e.message);
  }

  if (!jwtToken) {
    console.log('\n⛔ Cannot continue without jwtToken');
    return;
  }

  // ── 5. Test order book with jwtToken ──────────────────────────
  console.log('\n[5] Testing order book endpoint...');
  try {
    const r = await axios.get(BASE + '/openapi/typeb/orders',
      { headers: { 'X-Mirae-Version':'1','Authorization':`Bearer ${jwtToken}`,'Accept':'application/json' }, timeout:10000, validateStatus:()=>true }
    );
    console.log('    HTTP:', r.status, '| status:', r.data?.status, '| msg:', r.data?.message ?? '');
    if (r.status === 200) console.log('    ✅ Order book OK');
  } catch (e) {
    console.log('    ERROR:', e.message);
  }

  // ── 6. Test fund summary ───────────────────────────────────────
  console.log('\n[6] Testing fund summary...');
  try {
    const r = await axios.get(BASE + '/openapi/typeb/user/fundsummary',
      { headers: { 'X-Mirae-Version':'1','Authorization':`Bearer ${jwtToken}`,'Accept':'application/json' }, timeout:10000, validateStatus:()=>true }
    );
    console.log('    HTTP:', r.status, '| status:', r.data?.status);
    if (r.status === 200) console.log('    ✅ Fund summary OK');
  } catch (e) {
    console.log('    ERROR:', e.message);
  }

  console.log('\n' + '='.repeat(60));
  console.log('Test complete');
  console.log('='.repeat(60));
}

run().catch(console.error);
