/**
 * manage-ip-pool.js
 * ─────────────────────────────────────────────────────────────────────────────
 * CLI tool to manage the IP pool directly from the server.
 * No admin panel needed — run this on your Windows VPS.
 *
 * Commands:
 *   node manage-ip-pool.js list              — show all IPs in pool
 *   node manage-ip-pool.js check             — verify server's outbound IP
 *   node manage-ip-pool.js test-proxy        — test the proxy works
 *   node manage-ip-pool.js add               — add a new IP (interactive)
 *   node manage-ip-pool.js assign <ip> <uid> — assign IP to a user
 *   node manage-ip-pool.js revoke <ip>       — free an assigned IP
 *   node manage-ip-pool.js user <uid>        — show proxy assigned to a user
 */

require('dotenv').config();
const admin     = require('firebase-admin');
const axios     = require('axios');
const readline  = require('readline');
const { HttpsProxyAgent } = require('https-proxy-agent');
const { SocksProxyAgent } = require('socks-proxy-agent');

// ── IPv6-safe host helpers (mirror src/broker/ipRouter.js) ───────────────────
// Proxy hosts may be stored raw ("2a0:db8::1") or bracketed ("[2a0:db8::1]").
// URL components need brackets; headers/storage/whitelist strings must NOT have them.
const _hostForUrl = (h) => {
  const s = String(h ?? '').trim().replace(/^\[/, '').replace(/\]$/, '');
  return s.includes(':') ? `[${s}]` : s;
};
const _plainHost = (h) => String(h ?? '').trim().replace(/^\[/, '').replace(/\]$/, '');
const _buildUrl  = ({ protocol = 'http', username, password, host, port }) =>
  `${protocol}://${encodeURIComponent(username)}:${encodeURIComponent(password)}@${_hostForUrl(host)}:${port}`;

// ── Firebase init ─────────────────────────────────────────────────────────────
const serviceAccount = require(process.env.FIREBASE_SERVICE_ACCOUNT || './firebase-service-account.json');
admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
const db = admin.firestore();

// ── Helpers ───────────────────────────────────────────────────────────────────

function sep() { console.log('─'.repeat(60)); }
function ok(msg)   { console.log(`  ✅  ${msg}`); }
function err(msg)  { console.log(`  ❌  ${msg}`); }
function info(msg) { console.log(`  ℹ️   ${msg}`); }

function prompt(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise(resolve => rl.question(`  ${question}: `, ans => { rl.close(); resolve(ans.trim()); }));
}

function fmtDate(ts) {
  if (!ts) return '—';
  const d = ts.toDate ? ts.toDate() : new Date(ts);
  return d.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });
}

// ── Commands ──────────────────────────────────────────────────────────────────

// 1. CHECK — show server's real outbound IP
async function cmdCheck() {
  console.log('\n📡  Checking server outbound IP...\n');
  sep();
  try {
    const res = await axios.get('https://api64.ipify.org?format=json', { timeout: 8000 });
    ok(`Server outbound IP: ${res.data.ip}`);
    info(`Whitelist this IP at Angel One if you trade from this server directly.`);
  } catch (e) {
    err(`Failed: ${e.message}`);
  }
  sep();
}

// 2. LIST — show all IPs in Firestore ip_pool
async function cmdList() {
  console.log('\n📋  IP Pool\n');
  sep();
  const snap = await db.collection('ip_pool').orderBy('created_at', 'desc').get();
  if (snap.empty) {
    info('No IPs in pool yet. Run: node manage-ip-pool.js add');
    sep();
    return;
  }
  for (const d of snap.docs) {
    const p = d.data();
    console.log(`\n  IP       : ${p.ip}`);
    console.log(`  Status   : ${p.status}`);
    console.log(`  Label    : ${p.label || '—'}`);
    console.log(`  Proxy    : ${p.proxy_host || '—'}:${p.proxy_port || '—'}  user=${p.proxy_username || '—'}`);
    console.log(`  Assigned : ${p.assigned_to || '—'}  at ${fmtDate(p.assigned_at)}`);
    console.log(`  Doc ID   : ${d.id}`);
  }
  sep();
  console.log(`  Total: ${snap.size} IP(s)\n`);
}

// 3. TEST-PROXY — verify the proxy routes traffic through the right IP
async function cmdTestProxy(proxyUrl, expectedIp) {
  console.log('\n🔀  Testing proxy...\n');
  sep();

  // If no proxyUrl passed, use .env defaults
  if (!proxyUrl) {
    const h = process.env.PROXY_HOST, p = process.env.PROXY_PORT;
    const u = process.env.PROXY_USERNAME, pw = process.env.PROXY_PASSWORD;
    const proto = process.env.PROXY_PROTOCOL || 'http';
    if (!h || !p) {
      err('No PROXY_HOST/PROXY_PORT in .env and no proxy URL passed.');
      info('Usage: node manage-ip-pool.js test-proxy http://user:pass@host:port');
      sep();
      return;
    }
    proxyUrl = _buildUrl({ protocol: proto, username: u, password: pw, host: h, port: p });
    expectedIp = process.env.PROXY_IP || h;
  }

  const safe = proxyUrl.replace(/:([^:@]+)@/, ':***@');
  info(`Proxy URL : ${safe}`);
  if (expectedIp) info(`Expected  : ${_plainHost(expectedIp)}`);
  const expectedPlain = _plainHost(expectedIp || '');

  try {
    const agent = proxyUrl.startsWith('socks')
      ? new SocksProxyAgent(proxyUrl)
      : new HttpsProxyAgent(proxyUrl);

    const res = await axios.get('https://api64.ipify.org?format=json', {
      httpsAgent: agent,
      timeout: 10000,
    });
    const seen = res.data.ip;
    if (expectedPlain && _plainHost(seen) !== expectedPlain) {
      err(`Egress IP mismatch! Got ${seen}, expected ${expectedPlain}`);
    } else {
      ok(`Proxy works! Broker will see IP: ${seen}`);
    }
  } catch (e) {
    err(`Proxy test failed: ${e.message}`);
    if (e.response?.status === 407) info('407 = wrong username/password');
    if (e.code === 'ECONNREFUSED') info('ECONNREFUSED = proxy host/port unreachable');
  }
  sep();
}

// 4. ADD — add a new IP to Firestore ip_pool (interactive)
async function cmdAdd() {
  console.log('\n➕  Add IP to Pool\n');
  sep();
  info('Enter the proxy details from portal.trueip.in\n');

  const ip       = await prompt('Egress IP (whitelist this at broker, e.g. 79.182.54.71)');
  const label    = await prompt('Label (optional, e.g. TrueIP #1)');
  const host     = await prompt('Proxy host (e.g. 79.182.54.71)');
  const port     = await prompt('Proxy port (e.g. 10981)');
  const username = await prompt('Proxy username (e.g. u981_1e425c1c)');
  const password = await prompt('Proxy password');
  const proto    = await prompt('Protocol [http/socks5] (press Enter for http)') || 'http';

  if (!ip || !host || !port || !username || !password) {
    err('All fields except label are required.');
    return;
  }

  const isValidIp = (s) => /^(\d{1,3}\.){3}\d{1,3}$/.test(s) || s.includes(':');
  if (!isValidIp(ip)) {
    err(`Invalid IP address: ${ip}`);
    return;
  }

  // Check duplicate
  const existing = await db.collection('ip_pool').where('ip', '==', ip).get();
  if (!existing.empty) {
    err(`IP ${ip} already exists in pool (doc: ${existing.docs[0].id})`);
    return;
  }

  // Test the proxy before saving
  console.log('\n  Testing proxy before adding...');
  const plainHost = _plainHost(host);
  const proxyUrl = _buildUrl({ protocol: proto, username, password, host, port });
  try {
    const agent = proxyUrl.startsWith('socks')
      ? new SocksProxyAgent(proxyUrl)
      : new HttpsProxyAgent(proxyUrl);
    const res = await axios.get('https://api64.ipify.org?format=json', { httpsAgent: agent, timeout: 10000 });
    const seen = _plainHost(res.data.ip);
    if (seen !== _plainHost(ip)) {
      console.log(`  ⚠️   Proxy works but egress IP is ${seen}, not ${ip}.`);
      const cont = await prompt('Continue anyway? [y/N]');
      if (cont.toLowerCase() !== 'y') { info('Aborted.'); return; }
    } else {
      ok(`Proxy test passed — egress IP confirmed: ${seen}`);
    }
  } catch (e) {
    console.log(`  ⚠️   Proxy test failed: ${e.message}`);
    const cont = await prompt('Save anyway? [y/N]');
    if (cont.toLowerCase() !== 'y') { info('Aborted.'); return; }
  }

  const ref = await db.collection('ip_pool').add({
    ip,
    label:          label || null,
    status:         'free',
    assigned_to:    null,
    assigned_at:    null,
    proxy_host:     plainHost,
    proxy_port:     parseInt(port, 10),
    proxy_username: username,
    proxy_password: password,
    proxy_protocol: proto,
    created_at:     admin.firestore.FieldValue.serverTimestamp(),
  });

  ok(`IP added to pool!`);
  info(`Doc ID: ${ref.id}`);
  info(`Egress IP: ${_plainHost(ip)} — tell users to whitelist this at their broker.`);
  sep();
}

// 5. ASSIGN — assign an IP to a user by uid
async function cmdAssign(ipArg, uidArg) {
  console.log('\n🔗  Assign IP to User\n');
  sep();

  const ip  = ipArg  || await prompt('Egress IP to assign (e.g. 79.182.54.71)');
  const uid = uidArg || await prompt('Firebase UID of user');

  // Find the IP doc
  const ipSnap = await db.collection('ip_pool').where('ip', '==', ip).limit(1).get();
  if (ipSnap.empty) {
    err(`IP ${ip} not found in pool. Run: node manage-ip-pool.js add`);
    return;
  }
  const ipDoc  = ipSnap.docs[0];
  const ipData = ipDoc.data();

  if (ipData.status === 'assigned') {
    err(`IP ${ip} is already assigned to user ${ipData.assigned_to}`);
    info('Revoke it first: node manage-ip-pool.js revoke ' + ip);
    return;
  }

  // Check user exists
  const userSnap = await db.collection('users').doc(uid).get();
  if (!userSnap.exists) {
    err(`User ${uid} not found in Firestore.`);
    return;
  }

  const batch = db.batch();

  // Update ip_pool
  batch.update(db.collection('ip_pool').doc(ipDoc.id), {
    status:      'assigned',
    assigned_to: uid,
    assigned_at: admin.firestore.FieldValue.serverTimestamp(),
  });

  // Write proxy credentials to user doc for price server to read.
  // Host and IP are stored WITHOUT IPv6 brackets — the server brackets them
  // itself when building proxy URLs.
  batch.update(db.collection('users').doc(uid), {
    assigned_ip:    _plainHost(ipData.ip),
    assigned_ip_id: ipDoc.id,
    proxy_host:     _plainHost(ipData.proxy_host),
    proxy_port:     ipData.proxy_port,
    proxy_username: ipData.proxy_username,
    proxy_password: ipData.proxy_password,
    proxy_protocol: ipData.proxy_protocol || 'http',
    proxy_ip:       _plainHost(ipData.ip),
  });

  await batch.commit();

  ok(`IP ${ip} assigned to user ${uid}`);
  info(`Tell the user to whitelist ${ipData.ip} at their broker.`);
  sep();
}

// 6. REVOKE — free an assigned IP
async function cmdRevoke(ipArg) {
  console.log('\n🔓  Revoke IP Assignment\n');
  sep();

  const ip = ipArg || await prompt('Egress IP to revoke (e.g. 79.182.54.71)');

  const ipSnap = await db.collection('ip_pool').where('ip', '==', ip).limit(1).get();
  if (ipSnap.empty) {
    err(`IP ${ip} not found in pool.`);
    return;
  }
  const ipDoc  = ipSnap.docs[0];
  const ipData = ipDoc.data();

  if (ipData.status !== 'assigned') {
    info(`IP ${ip} is not assigned (status: ${ipData.status}). Nothing to revoke.`);
    return;
  }

  const uid = ipData.assigned_to;
  const batch = db.batch();

  batch.update(db.collection('ip_pool').doc(ipDoc.id), {
    status:      'free',
    assigned_to: null,
    assigned_at: null,
  });

  if (uid) {
    batch.update(db.collection('users').doc(uid), {
      assigned_ip:    admin.firestore.FieldValue.delete(),
      assigned_ip_id: admin.firestore.FieldValue.delete(),
      proxy_host:     admin.firestore.FieldValue.delete(),
      proxy_port:     admin.firestore.FieldValue.delete(),
      proxy_username: admin.firestore.FieldValue.delete(),
      proxy_password: admin.firestore.FieldValue.delete(),
      proxy_protocol: admin.firestore.FieldValue.delete(),
      proxy_ip:       admin.firestore.FieldValue.delete(),
    });
  }

  await batch.commit();

  ok(`IP ${ip} revoked and freed.`);
  if (uid) info(`Proxy fields cleared from user ${uid}.`);
  sep();
}

// 7. USER — show proxy assigned to a specific user
async function cmdUser(uidArg) {
  console.log('\n👤  User Proxy Info\n');
  sep();

  const uid = uidArg || await prompt('Firebase UID');

  const snap = await db.collection('users').doc(uid).get();
  if (!snap.exists) {
    err(`User ${uid} not found.`);
    return;
  }
  const d = snap.data();

  console.log(`\n  UID           : ${uid}`);
  console.log(`  Name          : ${d.name || '—'}`);
  console.log(`  Phone         : ${d.phone_number || '—'}`);
  console.log(`  Assigned IP   : ${_plainHost(d.assigned_ip || '')}`);
  console.log(`  Proxy Host    : ${_plainHost(d.proxy_host || '')}`);
  console.log(`  Proxy Port    : ${d.proxy_port || '—'}`);
  console.log(`  Proxy User    : ${d.proxy_username || '—'}`);
  console.log(`  Proxy Protocol: ${d.proxy_protocol || '—'}`);

  if (d.proxy_host && d.proxy_port) {
    console.log('\n  Testing proxy...');
    try {
      const proxyUrl = _buildUrl({
        protocol:  d.proxy_protocol || 'http',
        username:   d.proxy_username,
        password:   d.proxy_password,
        host:       d.proxy_host,
        port:       d.proxy_port,
      });
      const agent = proxyUrl.startsWith('socks')
        ? new SocksProxyAgent(proxyUrl)
        : new HttpsProxyAgent(proxyUrl);
      const res = await axios.get('https://api64.ipify.org?format=json', { httpsAgent: agent, timeout: 10000 });
      ok(`Proxy live — broker sees IP: ${res.data.ip}`);
    } catch (e) {
      err(`Proxy test failed: ${e.message}`);
    }
  } else {
    info('No proxy assigned — user trades via server direct IP (31.172.87.141).');
  }
  sep();
}

// 8. DHAN-TEST — reproduce Dhan's IP-whitelist verdict through the user's proxy
// Usage: node manage-ip-pool.js dhan-test <uid>
//
// Probes, ALL through the assigned proxy agent (never direct):
//   a) api64.ipify.org  — address Dhan-style dual-stack endpoints would see
//   b) api.ipify.org     — can the proxy reach IPv4-only internet at all
//   c) api.dhan.co/v2/fundlimit with the user's real token — Dhan's own answer
//      200 = whitelist passes; DH-911/403 = Dhan rejects the source address
async function cmdDhanTest(uidArg) {
  console.log('\n🏦  Dhan whitelist test through assigned proxy\n');
  sep();

  const uid = uidArg || await prompt('Firebase UID');
  const uSnap = await db.collection('users').doc(uid).get();
  if (!uSnap.exists) { err(`User ${uid} not found.`); sep(); return; }
  const u = uSnap.data();

  const bSnap = await db.collection('users').doc(uid)
    .collection('broker_connections').doc('dhan').get();
  if (!bSnap.exists) { err(`No dhan broker_connection doc for ${uid}`); sep(); return; }
  const b = bSnap.data();
  const accessToken = b.access_token, clientId = b.client_id;

  console.log(`  Assigned IP : ${_plainHost(u.assigned_ip || '') || '—'}`);
  console.log(`  Proxy Host  : ${_plainHost(u.proxy_host || '')}`);
  console.log(`  Proxy Port  : ${u.proxy_port || '—'}`);
  console.log(`  Dhan client : ${clientId || '—'}  token: ${accessToken ? 'present' : 'MISSING'}`);
  console.log('');

  if (!u.proxy_host || !u.proxy_port) {
    err('No proxy assigned to this user — order would leave from the server default IP.');
    sep(); return;
  }
  if (!accessToken) {
    err('No Dhan access token saved — user must regenerate it in the app.');
    sep(); return;
  }

  const proxyUrl = _buildUrl({
    protocol:  u.proxy_protocol || 'http',
    username:  u.proxy_username,
    password:  u.proxy_password,
    host:      u.proxy_host,
    port:      u.proxy_port,
  });
  const agent = proxyUrl.startsWith('socks')
    ? new SocksProxyAgent(proxyUrl)
    : new HttpsProxyAgent(proxyUrl);

  const probe = async (label, url, headers = {}) => {
    try {
      const r = await axios.get(url, {
        httpsAgent: agent, timeout: 12_000, validateStatus: () => true, headers,
      });
      const body = typeof r.data === 'object' ? JSON.stringify(r.data) : String(r.data ?? '');
      console.log(`  ${label}: HTTP ${r.status}  ${body.slice(0, 220)}`);
      return r;
    } catch (e) {
      console.log(`  ${label}: FAILED (${e.code ?? e.message})`);
      return null;
    }
  };

  await probe('Proxy egress (dual-stack view)', 'https://api64.ipify.org?format=json');
  await probe('Proxy egress (IPv4-only service)', 'https://api.ipify.org?format=json');
  console.log('');
  const r = await probe('Dhan /fundlimit (real verdict)',
    'https://api.dhan.co/v2/fundlimit',
    { 'access-token': accessToken, 'Content-Type': 'application/json', 'Accept': 'application/json' });

  sep();
  if (!r) { err('Proxy unreachable — see error above.'); }
  else if (r.status === 200) {
    ok('Dhan accepted the call through the assigned proxy — whitelist PASSES at session level.');
    info('If the order still fails with DH-911, paste the placement-time server log line.');
  } else if (/DH-911|invalid\s*ip|whitelist/i.test(JSON.stringify(r.data ?? {}))) {
    err('Dhan rejects the source address of this proxy connection itself.');
    info('Either the proxy exits to Dhan over a different address than the whitelisted IPv6,');
    info('or Dhan\'s Static IP whitelist cannot validate IPv6 sources. Whitelist the IPv4');
    info('egress reported above (if any) or move this user to an IPv4-assigned proxy.');
  } else if (r.status === 401 || r.status === 403) {
    err('Token-level rejection — regenerate the Dhan access token and re-run this command.');
  } else {
    err(`Unexpected Dhan response — inspect HTTP ${r.status} body above.`);
  }
  sep();
}

// ── Main ──────────────────────────────────────────────────────────────────────

async function main() {
  const [,, cmd, arg1, arg2] = process.argv;

  console.log('\n╔══════════════════════════════════════════════════╗');
  console.log('║          IP Pool Manager — Algo Trading          ║');
  console.log('╚══════════════════════════════════════════════════╝');

  if (!cmd || cmd === 'help') {
    console.log(`
  Commands:
    check                  Check server's outbound IP
    list                   List all IPs in pool
    test-proxy [url] [ip]  Test a proxy (uses .env defaults if no args)
    add                    Add a new IP (interactive)
    assign <ip> <uid>      Assign IP to a user
    revoke <ip>            Free an assigned IP
    user <uid>             Show proxy info for a user
    dhan-test <uid>        Test Dhan IP-whitelist verdict through user's proxy
    `);
    process.exit(0);
  }

  try {
    if      (cmd === 'check')      await cmdCheck();
    else if (cmd === 'list')       await cmdList();
    else if (cmd === 'test-proxy') await cmdTestProxy(arg1, arg2);
    else if (cmd === 'add')        await cmdAdd();
    else if (cmd === 'assign')     await cmdAssign(arg1, arg2);
    else if (cmd === 'revoke')     await cmdRevoke(arg1);
    else if (cmd === 'user')       await cmdUser(arg1);
    else if (cmd === 'dhan-test')  await cmdDhanTest(arg1);
    else {
      err(`Unknown command: ${cmd}`);
      info('Run: node manage-ip-pool.js help');
    }
  } catch (e) {
    err(`Unexpected error: ${e.message}`);
    if (process.env.DEBUG) console.error(e);
  }

  process.exit(0);
}

main();
