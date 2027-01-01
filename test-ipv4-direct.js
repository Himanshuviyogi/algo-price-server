/**
 * test-ipv4-direct.js
 * ─────────────────────────────────────────────────────────────────────────────
 * Tests whether the VPS can reach Angel One v1 endpoint directly over IPv4
 * with NO proxy, NO ipRouter — pure original approach.
 *
 * This tells us definitively: can 31.172.87.141 reach Angel One at all?
 *
 * Run: node test-ipv4-direct.js
 */

require('dotenv').config();
const axios     = require('axios');
const speakeasy = require('speakeasy');
const https     = require('https');
const dns       = require('dns').promises;

const ANGEL_V1 = 'https://apiconnect.angelone.in';
const ANGEL_V2 = 'https://apiconnect-v2.angelone.in';

const API_KEY     = process.env.ANGEL_API_KEY;
const CLIENT_ID   = process.env.ANGEL_CLIENT_ID;
const PASSWORD    = process.env.ANGEL_PASSWORD;
const TOTP_SECRET = process.env.ANGEL_TOTP_SECRET;

function sep()  { console.log('─'.repeat(60)); }
function ok(m)  { console.log(`  ✅  ${m}`); }
function fail(m){ console.log(`  ❌  ${m}`); }
function info(m){ console.log(`  ℹ️   ${m}`); }

async function main() {
  console.log('\n╔══════════════════════════════════════════════════╗');
  console.log('║     IPv4 Direct Connectivity Test                ║');
  console.log('╚══════════════════════════════════════════════════╝\n');

  // ── 1. DNS resolution ─────────────────────────────────────────────────────
  sep();
  console.log('\n[1] DNS resolution\n');

  for (const host of ['apiconnect.angelone.in', 'apiconnect-v2.angelone.in']) {
    try {
      const v4 = await dns.resolve4(host).catch(() => []);
      const v6 = await dns.resolve6(host).catch(() => []);
      info(`${host}`);
      info(`  IPv4 (A)   : ${v4.length ? v4.join(', ') : 'none'}`);
      info(`  IPv6 (AAAA): ${v6.length ? v6.join(', ') : 'none'}`);
    } catch (e) {
      fail(`DNS failed for ${host}: ${e.message}`);
    }
  }

  // ── 2. TCP connectivity test ──────────────────────────────────────────────
  sep();
  console.log('\n[2] TCP connectivity (raw socket to port 443)\n');

  for (const { host, ip } of [
    { host: 'apiconnect.angelone.in',    ip: '103.82.178.77' },
    { host: 'apiconnect-v2.angelone.in', ip: null },
  ]) {
    await new Promise(resolve => {
      const net = require('net');
      const target = ip || host;
      const socket = new net.Socket();
      const timer = setTimeout(() => {
        socket.destroy();
        fail(`TCP to ${target}:443 — TIMEOUT (connection blocked)`);
        resolve();
      }, 5000);

      socket.connect(443, target, () => {
        clearTimeout(timer);
        ok(`TCP to ${target}:443 — CONNECTED`);
        socket.destroy();
        resolve();
      });

      socket.on('error', (e) => {
        clearTimeout(timer);
        fail(`TCP to ${target}:443 — ${e.message}`);
        resolve();
      });
    });
  }

  // ── 3. HTTPS GET test ─────────────────────────────────────────────────────
  sep();
  console.log('\n[3] HTTPS GET test (no auth)\n');

  for (const base of [ANGEL_V1, ANGEL_V2]) {
    try {
      const res = await axios.get(base, { timeout: 8000, validateStatus: () => true });
      ok(`${base} — HTTP ${res.status}`);
    } catch (e) {
      fail(`${base} — ${e.message}`);
    }
  }

  // ── 4. Angel One login — v1 direct ───────────────────────────────────────
  sep();
  console.log('\n[4] Angel One login — v1 direct (apiconnect.angelone.in)\n');

  const totp1 = speakeasy.totp({ secret: TOTP_SECRET.trim(), encoding: 'base32' });
  try {
    const res = await axios.post(
      `${ANGEL_V1}/rest/auth/angelbroking/user/v1/loginByPassword`,
      { clientcode: CLIENT_ID, password: PASSWORD, totp: totp1 },
      {
        headers: {
          'Content-Type':     'application/json',
          'Accept':           'application/json',
          'X-UserType':       'USER',
          'X-SourceID':       'WEB',
          'X-ClientLocalIP':  '31.172.87.141',
          'X-ClientPublicIP': '31.172.87.141',
          'X-MACAddress':     '00:00:00:00:00:00',
          'X-PrivateKey':     API_KEY,
        },
        timeout: 15000,
      }
    );
    if (res.data?.status === true) {
      ok(`v1 login SUCCESS — client ${CLIENT_ID}`);
      info(`JWT: ${res.data.data?.jwtToken?.slice(0, 20)}...`);
    } else {
      fail(`v1 login FAILED: ${JSON.stringify(res.data)}`);
    }
  } catch (e) {
    fail(`v1 login ERROR: ${e.message}`);
    if (e.response) info(`HTTP ${e.response.status}: ${JSON.stringify(e.response.data).slice(0, 200)}`);
  }

  // ── 5. Angel One login — v2 direct ───────────────────────────────────────
  sep();
  console.log('\n[5] Angel One login — v2 direct (apiconnect-v2.angelone.in)\n');

  const totp2 = speakeasy.totp({ secret: TOTP_SECRET.trim(), encoding: 'base32' });
  try {
    const res = await axios.post(
      `${ANGEL_V2}/rest/auth/angelbroking/user/v1/loginByPassword`,
      { clientcode: CLIENT_ID, password: PASSWORD, totp: totp2 },
      {
        headers: {
          'Content-Type':     'application/json',
          'Accept':           'application/json',
          'X-UserType':       'USER',
          'X-SourceID':       'WEB',
          'X-ClientLocalIP':  '31.172.87.141',
          'X-ClientPublicIP': '31.172.87.141',
          'X-MACAddress':     '00:00:00:00:00:00',
          'X-PrivateKey':     API_KEY,
        },
        timeout: 15000,
      }
    );
    if (res.data?.status === true) {
      ok(`v2 login SUCCESS — client ${CLIENT_ID}`);
      info(`JWT: ${res.data.data?.jwtToken?.slice(0, 20)}...`);
    } else {
      fail(`v2 login FAILED: ${JSON.stringify(res.data)}`);
    }
  } catch (e) {
    fail(`v2 login ERROR: ${e.message}`);
    if (e.response) info(`HTTP ${e.response.status}: ${JSON.stringify(e.response.data).slice(0, 200)}`);
  }

  sep();
  console.log('\n  📊 Summary:\n');
  console.log('  If TCP test shows TIMEOUT → VPS is blocked from reaching Angel One IPv4');
  console.log('  If login succeeds on v1 → original IPv4 direct approach works fine');
  console.log('  If login succeeds on v2 → v2 endpoint reachable without proxy\n');

  process.exit(0);
}

main().catch(e => {
  console.error('\n❌ Unexpected:', e.message);
  process.exit(1);
});
