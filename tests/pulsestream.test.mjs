import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import {
  computeArbiterResolution,
  computeAtomicBpsSplit,
  computeLinearVesting,
  computeStreamCancel,
  stroopsToXlm,
  xlmToStroops,
} from '../public/engine/stream_math.mjs';
import { createAppServer, resolveStaticFile, validateStellarRpcUrl } from '../server/http_server.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const SECRET_SEED_RE = /(?<![A-Z2-7])S[A-Z2-7]{55}(?![A-Z2-7])/;

function rawHttpRequest(port, rawPath, method = 'GET', headers = {}) {
  return new Promise((resolveReq, rejectReq) => {
    const req = http.request({ host: '127.0.0.1', port, path: rawPath, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolveReq({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', rejectReq);
    req.end();
  });
}

test('1. Deterministic Soroban vesting & cancel conservation parity (including null safety)', () => {
  // Cliff lock before cliffSec
  const preCliff = computeLinearVesting({
    totalStroops: 10_000,
    withdrawnStroops: 0,
    startSec: 1_000,
    cliffSec: 1_250,
    endSec: 2_000,
    nowSec: 1_249,
  });
  assert.equal(preCliff.vestedStroops, 0);
  assert.equal(preCliff.claimableStroops, 0);
  assert.equal(preCliff.cliffPassed, false);
  assert.equal(preCliff.conservationOk, true);

  // Mid-stream cancel at 70% after 30% withdrawn
  const cancel = computeStreamCancel({
    totalStroops: 10_000,
    withdrawnStroops: 3_000,
    startSec: 1_000,
    cliffSec: 1_000,
    endSec: 2_000,
    nowSec: 1_700,
  });
  assert.equal(cancel.recipientPayoutStroops, 4_000);
  assert.equal(cancel.senderRefundStroops, 3_000);
  assert.equal(cancel.totalRecipientStroops, 7_000);
  assert.equal(cancel.conservationOk, true);

  // Null input safety
  const nullSafe = computeLinearVesting(null);
  assert.equal(nullSafe.totalStroops, 0);
  assert.equal(nullSafe.conservationOk, true);
  assert.equal(xlmToStroops(20), 200_000_000);
  assert.equal(stroopsToXlm(200_000_000), 20);
});

test('2. Atomic 10,000-BPS split zero-dust conservation & validation rejections', () => {
  // Odd stroops (10,001) across 3333 / 3333 / 3334 -> exact sum, 0 dust lost
  const res = computeAtomicBpsSplit(10_001, [
    { label: 'A', bps: 3333 },
    { label: 'B', bps: 3333 },
    { label: 'C', bps: 3334 },
  ]);
  assert.equal(res.ok, true);
  assert.equal(res.dustLostStroops, 0);
  assert.equal(
    res.payouts.reduce((a, p) => a + p.stroops, 0),
    10_001
  );

  // Reject bad BPS sum
  const badSum = computeAtomicBpsSplit(100_000, [
    { label: 'A', bps: 5000 },
    { label: 'B', bps: 4000 },
  ]);
  assert.equal(badSum.ok, false);

  // Reject >8 recipients, zero BPS, or fractional BPS/totalStroops
  const tooMany = computeAtomicBpsSplit(100_000, Array.from({ length: 9 }, () => ({ bps: 1000 })));
  assert.equal(tooMany.ok, false);
  const zeroBps = computeAtomicBpsSplit(100_000, [{ bps: 10000 }, { bps: 0 }]);
  assert.equal(zeroBps.ok, false);
  const floatBps = computeAtomicBpsSplit(10_000, [{ bps: 5000.4 }, { bps: 4999.6 }]);
  assert.equal(floatBps.ok, false);
  const floatTotal = computeAtomicBpsSplit(10_000.4, [{ bps: 10000 }]);
  assert.equal(floatTotal.ok, false);
});

test('3. Milestone escrow arbiter dispute resolution conservation', () => {
  // Total 150,000,000 stroops (15 XLM), M1 50,000,000 released -> 100,000,000 remaining -> 3333 BPS split
  const arb = computeArbiterResolution(150_000_000, 50_000_000, 3333);
  assert.equal(arb.remainingStroops, 100_000_000);
  assert.equal(arb.contributorStroops, 33_330_000);
  assert.equal(arb.clientRefundStroops, 66_670_000);
  assert.equal(arb.conservationOk, true);
  assert.equal(50_000_000 + arb.contributorStroops + arb.clientRefundStroops, 150_000_000);
});

test('4. Live Stellar Testnet deployment proof integrity & zero secret S... seed leaks', () => {
  const deployPath = path.join(ROOT, 'deployments', 'testnet.json');
  const publicPath = path.join(ROOT, 'public', 'data', 'testnet.json');
  assert.equal(fs.existsSync(deployPath), true, 'deployments/testnet.json must exist from real live deploy');
  assert.equal(fs.existsSync(publicPath), true, 'public/data/testnet.json must exist for static UI');

  const rawDeploy = fs.readFileSync(deployPath, 'utf8');
  const rawPublic = fs.readFileSync(publicPath, 'utf8');
  assert.equal(rawDeploy, rawPublic, 'deployments/testnet.json and public/data/testnet.json must match identically');
  assert.equal(SECRET_SEED_RE.test(rawDeploy), false, 'ZERO Stellar secret S... seeds allowed in proof JSON');

  const proof = JSON.parse(rawDeploy);
  assert.match(proof.contractId, /^C[A-Z2-7]{55}$/, 'Valid Soroban Contract ID (C...)');
  assert.match(proof.wasmSha256, /^[0-9a-f]{64}$/, 'Valid WASM SHA-256');
  assert.ok(proof.wasmBytes > 1000, 'Compiled WASM size must be non-trivial');
  assert.ok(Array.isArray(proof.transactions) && proof.transactions.length >= 7, 'At least 7 real confirmed TXs');
  for (const tx of proof.transactions) {
    assert.equal(tx.status, 'CONFIRMED');
    assert.match(tx.txHash, /^[0-9a-f]{64}$/, `Valid 64-hex TX hash for ${tx.label}`);
    assert.ok(Number.isInteger(tx.ledger) && tx.ledger > 0, `Valid ledger for ${tx.label}`);
  }
  assert.ok(Array.isArray(proof.simulations) && proof.simulations.length >= 2, 'At least 2 verified RPC error guards');
  assert.ok(proof.simulations.some((s) => s.expectedCode === 15 && s.blocked === true));
  assert.ok(proof.simulations.some((s) => s.expectedCode === 10 && s.blocked === true));
});

test('5. SSRF RPC allowlist & static traversal guard', () => {
  assert.equal(validateStellarRpcUrl('https://soroban-testnet.stellar.org'), 'https://soroban-testnet.stellar.org/');
  assert.throws(() => validateStellarRpcUrl('http://soroban-testnet.stellar.org'));
  assert.throws(() => validateStellarRpcUrl('https://evil.example.com'));
  assert.throws(() => validateStellarRpcUrl('https://127.0.0.1:8080'));
  assert.throws(() => validateStellarRpcUrl('https://user:pass@soroban-testnet.stellar.org'));
  assert.throws(() => validateStellarRpcUrl('https://soroban-testnet.stellar.org:8443'));
  assert.throws(() => validateStellarRpcUrl('https://soroban-testnet.stellar.org/?evil=1#x'));
  assert.throws(() => validateStellarRpcUrl('https://soroban-testnet.stellar.org/unexpected'));

  const pub = path.join(ROOT, 'public');
  assert.ok(resolveStaticFile(pub, '/index.html'));
  assert.equal(resolveStaticFile(pub, '/../package.json'), null);
  assert.equal(resolveStaticFile(pub, '/%2e%2e/package.json'), null);
  assert.equal(resolveStaticFile(pub, '//etc/passwd'), null);
  assert.equal(resolveStaticFile(pub, '/index.html\0.png'), null);
});

test('6. Hardened HTTP server security: headers, 415/403 CSRF, 400/413, // -> 400, mocked RPC health', async () => {
  const server = createAppServer({
    fetchImpl: async (url) => {
      assert.equal(url, 'https://soroban-testnet.stellar.org/');
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { status: 'healthy', latestLedger: 999999 } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    // Security headers on index
    const home = await fetch(`${base}/`);
    assert.equal(home.status, 200);
    assert.equal(home.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(home.headers.get('x-frame-options'), 'DENY');
    assert.match(home.headers.get('content-security-policy') || '', /default-src 'self'/);
    await home.text();

    // Double-slash -> 400
    const ds = await rawHttpRequest(port, '//evil.test/x');
    assert.equal(ds.status, 400);

    // Health + mocked RPC health
    const h = await (await fetch(`${base}/api/health`)).json();
    assert.equal(h.ok, true);
    const rpcH = await (await fetch(`${base}/api/testnet/rpc-health`)).json();
    assert.equal(rpcH.ok, true);
    assert.equal(rpcH.health.latestLedger, 999999);

    // POST 415 wrong Content-Type
    const r415 = await fetch(`${base}/api/simulate/split`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: '{}',
    });
    assert.equal(r415.status, 415);
    await r415.text();

    // POST 403 cross-origin Origin & cross-site Sec-Fetch-Site
    const r403a = await fetch(`${base}/api/simulate/split`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://evil.attacker' },
      body: '{}',
    });
    assert.equal(r403a.status, 403);
    await r403a.text();

    const r403b = await fetch(`${base}/api/simulate/split`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'sec-fetch-site': 'cross-site' },
      body: '{}',
    });
    assert.equal(r403b.status, 403);
    await r403b.text();

    // POST 400 malformed JSON, cliffSec > endSec, withdrawnStroops > totalStroops, fractional totalStroops
    const r400 = await fetch(`${base}/api/simulate/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{not-json',
    });
    assert.equal(r400.status, 400);
    await r400.text();

    const rBadCliff = await fetch(`${base}/api/simulate/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ totalStroops: 1000, startSec: 0, cliffSec: 999, endSec: 100, nowSec: 50 }),
    });
    assert.equal(rBadCliff.status, 400);
    await rBadCliff.text();

    const rBadWithdrawn = await fetch(`${base}/api/simulate/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ totalStroops: 1000, withdrawnStroops: 5000, startSec: 0, cliffSec: 0, endSec: 100, nowSec: 50 }),
    });
    assert.equal(rBadWithdrawn.status, 400);
    await rBadWithdrawn.text();

    const rFloatSplit = await fetch(`${base}/api/simulate/split`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ totalStroops: 10000.4, recipients: [{ bps: 5000.4 }, { bps: 4999.6 }] }),
    });
    assert.equal(rFloatSplit.status, 400);
    await rFloatSplit.text();

    // POST 413 oversized payload
    const r413 = await fetch(`${base}/api/simulate/split`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pad: 'A'.repeat(70 * 1024) }),
    });
    assert.equal(r413.status, 413);
    await r413.text();

    // Valid split POST
    const rOk = await fetch(`${base}/api/simulate/split`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        totalStroops: 10_001,
        recipients: [
          { label: 'A', bps: 3333 },
          { label: 'B', bps: 3333 },
          { label: 'C', bps: 3334 },
        ],
      }),
    });
    assert.equal(rOk.status, 200);
    const jOk = await rOk.json();
    assert.equal(jOk.ok, true);
    assert.equal(jOk.dustLostStroops, 0);
  } finally {
    const closed = new Promise((r) => server.close(r));
    server.closeAllConnections?.();
    await closed;
  }
});
