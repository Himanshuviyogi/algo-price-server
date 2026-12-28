/**
 * test-connection.js
 * ──────────────────
 * Tests your AngelOne owner credentials by attempting a login.
 * Run from price-server/ directory:
 *
 *   node test-connection.js
 *
 * It reads from .env automatically (same as the main server).
 * If .env doesn't exist locally, set the vars inline:
 *
 *   ANGEL_API_KEY=xxx ANGEL_CLIENT_ID=xxx ANGEL_PASSWORD=xxx ANGEL_TOTP_SECRET=xxx node test-connection.js
 */

require('dotenv').config();
const axios    = require('axios');
const speakeasy = require('speakeasy');

const API_KEY     = process.env.ANGEL_API_KEY;
const CLIENT_ID   = process.env.ANGEL_CLIENT_ID;
const PASSWORD    = process.env.ANGEL_PASSWORD;
const TOTP_SECRET = process.env.ANGEL_TOTP_SECRET;

// ── Validation ────────────────────────────────────────────────────────────────

const missing = [];
if (!API_KEY)     missing.push('ANGEL_API_KEY');
if (!CLIENT_ID)   missing.push('ANGEL_CLIENT_ID');
if (!PASSWORD)    missing.push('ANGEL_PASSWORD');
if (!TOTP_SECRET) missing.push('ANGEL_TOTP_SECRET');

if (missing.length > 0) {
  console.error('\n❌  Missing environment variables:', missing.join(', '));
  console.error('\nSet them in .env or inline:');
  console.error('  ANGEL_API_KEY=xxx ANGEL_CLIENT_ID=xxx ANGEL_PASSWORD=xxx ANGEL_TOTP_SECRET=xxx node test-connection.js\n');
  process.exit(1);
}

console.log('\n────────────────────────────────────────');
console.log('  AngelOne Connection Test');
console.log('────────────────────────────────────────');
console.log(`  Client ID   : ${CLIENT_ID}`);
console.log(`  API Key     : ${API_KEY.slice(0, 6)}${'*'.repeat(Math.max(0, API_KEY.length - 6))}`);
console.log(`  TOTP Secret : ${'*'.repeat(TOTP_SECRET.length)} (${TOTP_SECRET.length} chars)`);
console.log('────────────────────────────────────────\n');

// ── Test login ────────────────────────────────────────────────────────────────

async function testLogin() {
  // 1. Generate TOTP
  let totp;
  try {
    totp = speakeasy.totp({
      secret:   TOTP_SECRET.trim().replace(/\s/g, ''),
      encoding: 'base32',
    });
    console.log(`✅  TOTP generated: ${totp}  (valid for the next ${30 - (Math.floor(Date.now() / 1000) % 30)}s)`);
  } catch (e) {
    console.error('❌  TOTP generation failed:', e.message);
    console.error('    → Your TOTP secret is likely not valid base-32.');
    console.error('    → It should look like: JBSWY3DPEHPK3PXP (letters A-Z and digits 2-7)\n');
    process.exit(1);
  }

  // 2. Call AngelOne login API
  console.log('\n⏳  Calling AngelOne loginByPassword API...\n');
  let res;
  try {
    res = await axios.post(
      'https://apiconnect.angelone.in/rest/auth/angelbroking/user/v1/loginByPassword',
      {
        clientcode: CLIENT_ID.trim(),
        password:   PASSWORD.trim(),
        totp,
      },
      {
        headers: {
          'Content-Type':     'application/json',
          'Accept':           'application/json',
          'X-UserType':       'USER',
          'X-SourceID':       'WEB',
          'X-ClientLocalIP':  '127.0.0.1',
          'X-ClientPublicIP': '127.0.0.1',
          'X-MACAddress':     '00:00:00:00:00:00',
          'X-PrivateKey':     API_KEY.trim(),
        },
        timeout: 15_000,
      }
    );
  } catch (err) {
    if (err.code === 'ECONNREFUSED' || err.code === 'ENOTFOUND' || err.code === 'ECONNRESET') {
      console.error('❌  Network error — could not reach AngelOne API');
      console.error(`    Error: ${err.message}`);
    } else if (err.response) {
      console.error('❌  HTTP error from AngelOne:');
      console.error(`    Status : ${err.response.status}`);
      console.error(`    Body   : ${JSON.stringify(err.response.data, null, 2)}`);
    } else {
      console.error('❌  Unexpected error:', err.message);
    }
    process.exit(1);
  }

  // 3. Parse response
  const data = res.data;

  console.log('📦  Raw AngelOne response:');
  console.log(JSON.stringify({
    status:  data.status,
    message: data.message,
    errorcode: data.errorcode,
    data: data.data ? {
      jwtToken:  data.data.jwtToken  ? `${data.data.jwtToken.slice(0, 20)}...` : null,
      feedToken: data.data.feedToken ? `${data.data.feedToken.slice(0, 10)}...` : null,
      refreshToken: data.data.refreshToken ? '(present)' : null,
      name: data.data.name,
      email: data.data.email,
      mobileno: data.data.mobileno,
    } : null,
  }, null, 2));

  console.log('\n────────────────────────────────────────');

  if (data.status !== true) {
    const reason = data.message || data.errorcode || 'Unknown error';
    console.error(`\n❌  Login FAILED: ${reason}`);
    diagnose(data.errorcode, data.message);
    process.exit(1);
  }

  const jwt       = data.data?.jwtToken;
  const feedToken = data.data?.feedToken;

  if (!jwt) {
    console.error('\n❌  Login returned status=true but no JWT token. Unusual — contact AngelOne support.');
    process.exit(1);
  }

  console.log('\n✅  LOGIN SUCCESSFUL');
  console.log(`    Name       : ${data.data?.name || 'N/A'}`);
  console.log(`    Email      : ${data.data?.email || 'N/A'}`);
  console.log(`    JWT Token  : ${jwt.slice(0, 30)}...`);
  console.log(`    Feed Token : ${feedToken ? feedToken.slice(0, 15) + '...' : 'N/A'}`);
  console.log('\n✅  Your owner credentials are working correctly.');
  console.log('    The price server will be able to connect at market open.\n');
}

// ── Error diagnosis ───────────────────────────────────────────────────────────

function diagnose(errorcode, message) {
  const msg = (message || '').toLowerCase();
  const code = (errorcode || '').toLowerCase();

  if (code === 'ab1050' || msg.includes('invalid totp') || msg.includes('wrong totp')) {
    console.error('\n💡  TOTP is wrong. Two possible causes:');
    console.error('    1. Your TOTP_SECRET is incorrect (not the 6-digit OTP — it\'s the base-32 key)');
    console.error('    2. Your server clock is out of sync (TOTP is time-based, needs accurate time)');
    console.error('       Fix: sudo ntpdate -u time.apple.com   (on Mac/Linux)\n');
  } else if (msg.includes('invalid api key') || msg.includes('api key') || code === 'ab1004') {
    console.error('\n💡  Your API key is wrong or expired.');
    console.error('    → Log in to https://smartapi.angelone.in → check your API key\n');
  } else if (msg.includes('invalid password') || msg.includes('password') || code === 'ab1003') {
    console.error('\n💡  Wrong password / MPIN.');
    console.error('    → Your ANGEL_PASSWORD should be your 4-digit login MPIN, not your trading password\n');
  } else if (msg.includes('blocked') || msg.includes('suspended')) {
    console.error('\n💡  Account blocked. Log into the AngelOne app to unlock it,');
    console.error('    or contact AngelOne support.\n');
  } else if (msg.includes('ip') || code === 'ab1051') {
    console.error('\n💡  IP not whitelisted. Your server\'s IP is not registered with this API key.');
    console.error('    → Log in to https://smartapi.angelone.in → Edit App → add your server\'s IP\n');
  } else {
    console.error('\n💡  Check AngelOne SmartAPI forum for error code:', errorcode);
    console.error('    https://smartapi.angelone.in/smartapi/forum/categories\n');
  }
}

testLogin().catch(err => {
  console.error('\n❌  Unhandled error:', err.message);
  process.exit(1);
});
