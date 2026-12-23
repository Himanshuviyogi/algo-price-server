/**
 * test-mstock.js — MStock API diagnostic test script
 * Run from the price-server directory on the Windows server:
 *   node test-mstock.js
 */

const axios     = require('axios');
const speakeasy = require('speakeasy');

const BASE       = 'https://api.miraeassetmaps.in';
const clientId   = 'MA9222536';
const password   = 'Zxcvbnm@1';
const apiKey     = 'PMUiAv6/kgHJh43KDLjpP6OG0ppk8z+ZSviaOdWeYH8=';
const totpSecret = 'B3KGRVIOCWFBAQQPEGF5XFE3AKUSFCCF';

const baseHdrs = {
  'X-Mirae-Version': '1',
  'Content-Type':    'application/json',
  'Accept':          'application/json',
  'X-PrivateKey':    apiKey,
};

async function run() {
  console.log('='.repeat(60));
  console.log('MStock API Diagnostic Test');
  console.log('='.repeat(60));

  // 1. Outbound IP
  console.log('\n[1] Outbound IP...');
  const ipRes = await axios.get('https://api.ipify.org?format=json', { timeout: 5000 });
  console.log('    IP:', ipRes.data.ip);

  // 2. Connectivity
  console.log('\n[2] Connectivity to api.miraeassetmaps.in...');
  const ping = await axios.get(BASE + '/openapi/typeb/connect/login', { timeout:8000, validateStatus:()=>true });
  console.log('    HTTP:', ping.status, '(405 = reachable ✅)');

  // 3. Step 1 — Login
  console.log('\n[3] Step 1: Login...');
  const totp1 = speakeasy.totp({ secret: totpSecret, encoding: 'base32' });
  console.log('    TOTP1:', totp1);
  const r1 = await axios.post(BASE + '/openapi/typeb/connect/login',
    { clientcode: clientId, password, totp: totp1, state: '' },
    { headers: baseHdrs, timeout: 15000, validateStatus: () => true }
  );
  console.log('    HTTP:', r1.status, '| status:', r1.data?.status, '| msg:', r1.data?.message);
  if (r1.data?.status !== true) {
    console.log('    ❌ Login FAILED — full response:', JSON.stringify(r1.data));
    return;
  }
  const refreshToken = r1.data?.data?.refreshToken;
  console.log('    ✅ refreshToken received:', refreshToken ? 'yes' : 'NO');

  // 4. Step 2 — verifytotp
  console.log('\n[4] Step 2: verifytotp...');
  const totp2 = speakeasy.totp({ secret: totpSecret, encoding: 'base32' });
  console.log('    TOTP2:', totp2);
  const r2 = await axios.post(BASE + '/openapi/typeb/session/verifytotp',
    { refreshToken, totp: totp2 },
    { headers: baseHdrs, timeout: 15000, validateStatus: () => true }
  );
  console.log('    HTTP:', r2.status, '| status:', r2.data?.status, '| msg:', r2.data?.message);
  if (r2.data?.status !== true) {
    console.log('    ❌ verifytotp FAILED — full response:', JSON.stringify(r2.data));
    return;
  }
  const jwtToken = r2.data?.data?.jwtToken;
  console.log('    ✅ jwtToken received:', jwtToken ? 'yes' : 'NO');

  const authHdrs = { 'X-Mirae-Version':'1','Authorization':`Bearer ${jwtToken}`,'X-PrivateKey':apiKey,'Accept':'application/json' };

  // 5. Order book
  console.log('\n[5] Order book...');
  const r3 = await axios.get(BASE + '/openapi/typeb/orders', { headers: authHdrs, timeout:10000, validateStatus:()=>true });
  console.log('    HTTP:', r3.status, '| status:', r3.data?.status, '| msg:', r3.data?.message ?? '');
  if (r3.status === 200) console.log('    ✅ Order book OK');

  // 6. Fund summary
  console.log('\n[6] Fund summary...');
  const r4 = await axios.get(BASE + '/openapi/typeb/user/fundsummary', { headers: authHdrs, timeout:10000, validateStatus:()=>true });
  console.log('    HTTP:', r4.status, '| status:', r4.data?.status);
  if (r4.status === 200) console.log('    ✅ Fund summary OK');

  console.log('\n' + '='.repeat(60));
  if (r3.status === 200) console.log('✅ ALL GOOD — server can connect to MStock');
  else console.log('⚠️  Auth works but post-login endpoints failing');
  console.log('='.repeat(60));
}

run().catch(console.error);
