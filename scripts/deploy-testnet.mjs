#!/usr/bin/env node
// PulseStream Stellar — Live Stellar Testnet Deployer & On-Chain End-to-End Prover ($0.00 via Friendbot).
// Generates ephemeral in-memory keys (NEVER writes or prints secret S... seeds) and records public TX proofs.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  Address,
  Asset,
  BASE_FEE,
  Contract,
  Keypair,
  Networks,
  Operation,
  StrKey,
  TransactionBuilder,
  hash,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

const RPC_URL = process.env.STELLAR_RPC_URL || 'https://soroban-testnet.stellar.org';
const NETWORK_PASSPHRASE = process.env.STELLAR_NETWORK_PASSPHRASE || Networks.TESTNET;
const FRIENDBOT_URL = process.env.STELLAR_FRIENDBOT_URL || 'https://friendbot.stellar.org';
const WASM_PATH = path.join(REPO_ROOT, 'target', 'wasm32v1-none', 'release', 'pulse_stream.wasm');
const OUT_DEPLOY = path.join(REPO_ROOT, 'deployments', 'testnet.json');
const OUT_PUBLIC = path.join(REPO_ROOT, 'public', 'data', 'testnet.json');
const EXPLORER_BASE = 'https://stellar.expert/explorer/testnet';
const SECRET_SEED_RE = /(?<![A-Z2-7])S[A-Z2-7]{55}(?![A-Z2-7])/;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const txUrl = (h) => `${EXPLORER_BASE}/tx/${h}`;
const contractUrl = (id) => `${EXPLORER_BASE}/contract/${id}`;

function deriveContractId(deployerPub, saltBuf) {
  const preimage = xdr.HashIdPreimage.envelopeTypeContractId(
    new xdr.HashIdPreimageContractId({
      networkId: hash(Buffer.from(NETWORK_PASSPHRASE, 'utf8')),
      contractIdPreimage: xdr.ContractIdPreimage.contractIdPreimageFromAddress(
        new xdr.ContractIdPreimageFromAddress({
          address: Address.fromString(deployerPub).toScAddress(),
          salt: saltBuf,
        })
      ),
    })
  );
  return StrKey.encodeContract(hash(preimage.toXDR()));
}

async function fundAccount(label, pubKey) {
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const res = await fetch(`${FRIENDBOT_URL}?addr=${encodeURIComponent(pubKey)}`);
      if (res.ok) {
        console.log(`[friendbot] Funded ${label}: ${pubKey}`);
        return;
      }
      const txt = await res.text();
      if (res.status === 400 && txt.includes('createAccountAlreadyExist')) return;
      throw new Error(`HTTP ${res.status}`);
    } catch (err) {
      if (attempt === 4) throw err;
      await sleep(1500 * attempt);
    }
  }
}

async function submitOp({ server, signer, operation, label }) {
  for (let attempt = 1; attempt <= 4; attempt++) {
    const account = await server.getAccount(signer.publicKey());
    const tx = new TransactionBuilder(account, {
      fee: '100000',
      networkPassphrase: NETWORK_PASSPHRASE,
    })
      .addOperation(operation)
      .setTimeout(180)
      .build();
    const prepared = await server.prepareTransaction(tx);
    prepared.sign(signer);
    const sent = await server.sendTransaction(prepared);
    if (sent.status === 'TRY_AGAIN_LATER') {
      await sleep(2000 * attempt);
      continue;
    }
    if (sent.status === 'ERROR') {
      const detail = sent.errorResult ? sent.errorResult.result().switch().name : 'send_error';
      if (detail === 'txBadSeq' && attempt < 4) {
        await sleep(2000);
        continue;
      }
      throw new Error(`[${label}] sendTransaction failed (${detail})`);
    }
    const polled = await server.pollTransaction(sent.hash, { attempts: 45, sleepStrategy: () => 2000 });
    if (polled.status !== rpc.Api.GetTransactionStatus.SUCCESS) {
      throw new Error(`[${label}] TX ${sent.hash} failed (status=${polled.status})`);
    }
    console.log(`[tx] ${label} -> ledger ${polled.ledger} | ${sent.hash}`);
    return {
      label,
      status: 'CONFIRMED',
      txHash: sent.hash,
      ledger: polled.ledger,
      explorerUrl: txUrl(sent.hash),
      returnValue: polled.returnValue || null,
    };
  }
  throw new Error(`[${label}] exhausted retries`);
}

async function simulateError({ server, signer, operation, label, expectedCode, expectedName }) {
  const account = await server.getAccount(signer.publicKey());
  const tx = new TransactionBuilder(account, {
    fee: String(BASE_FEE),
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(operation)
    .setTimeout(180)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (!rpc.Api.isSimulationError(sim) || !sim.error.includes(`Error(Contract, #${expectedCode})`)) {
    throw new Error(`[${label}] Expected Error(Contract, #${expectedCode}), got: ${sim.error || 'SUCCESS'}`);
  }
  console.log(`[sim-blocked] ${label} -> Error(Contract, #${expectedCode}) (${expectedName})`);
  return {
    label,
    expectedCode,
    expectedName,
    blocked: true,
    ledger: sim.latestLedger,
  };
}

async function main() {
  console.log('=== PulseStream Stellar — Live Testnet Deployer & On-Chain Prover ===');
  if (!fs.existsSync(WASM_PATH)) {
    throw new Error(`Missing WASM at ${WASM_PATH}. Run cargo build --target wasm32v1-none --release first.`);
  }
  const wasmBuf = fs.readFileSync(WASM_PATH);
  const wasmHashBuf = hash(wasmBuf);
  const wasmHashHex = wasmHashBuf.toString('hex');
  console.log(`[wasm] Loaded ${wasmBuf.length} bytes (sha256=${wasmHashHex})`);

  const server = new rpc.Server(RPC_URL);
  const health = await server.getHealth();
  console.log(`[rpc] Healthy latestLedger=${health.latestLedger}`);

  const employer = Keypair.random();
  const contributorA = Keypair.random();
  const contributorB = Keypair.random();
  const arbiter = Keypair.random();

  await fundAccount('employer', employer.publicKey());
  await sleep(300);
  await fundAccount('contributorA', contributorA.publicKey());
  await sleep(300);
  await fundAccount('contributorB', contributorB.publicKey());
  await sleep(300);
  await fundAccount('arbiter', arbiter.publicKey());

  const transactions = [];
  const simulations = [];
  const rec = (t, summary) =>
    transactions.push({
      label: t.label,
      summary,
      status: t.status,
      txHash: t.txHash,
      ledger: t.ledger,
      explorerUrl: t.explorerUrl,
    });

  // 1. Upload PulseStream WASM
  const up = await submitOp({
    server,
    signer: employer,
    label: 'upload_wasm',
    operation: Operation.uploadContractWasm({ wasm: wasmBuf }),
  });
  rec(up, `Uploaded compiled Rust Soroban WASM (${wasmBuf.length} B)`);

  // 2. Instantiate PulseStream Contract
  const salt = crypto.randomBytes(32);
  const expectedId = deriveContractId(employer.publicKey(), salt);
  const cr = await submitOp({
    server,
    signer: employer,
    label: 'create_contract',
    operation: Operation.createCustomContract({
      address: Address.fromString(employer.publicKey()),
      wasmHash: wasmHashBuf,
      salt,
    }),
  });
  const contractId = cr.returnValue ? Address.fromScVal(cr.returnValue).toString() : expectedId;
  rec(cr, `Instantiated PulseStream contract ${contractId}`);
  console.log(`[contract] LIVE ON STELLAR TESTNET: ${contractId}`);

  const contract = new Contract(contractId);
  const xlmSacId = Asset.native().contractId(NETWORK_PASSPHRASE);

  // Anchor stream timestamps to REAL Stellar Testnet ledger consensus time (never local wall-clock drift)
  let ledgerSec = Math.floor(Date.now() / 1000);
  try {
    const hz = await fetch('https://horizon-testnet.stellar.org/ledgers?order=desc&limit=1');
    if (hz.ok) {
      const hzJson = await hz.json();
      const closedAt = hzJson?._embedded?.records?.[0]?.closed_at;
      if (closedAt) {
        const parsed = Math.floor(Date.parse(closedAt) / 1000);
        if (Number.isFinite(parsed) && parsed > 1_600_000_000) {
          ledgerSec = parsed;
          console.log(`[rpc] Anchored to live Stellar Testnet ledger time: ${closedAt} (${ledgerSec})`);
        }
      }
    }
  } catch {
    // Fallback to local UTC only if Horizon ledger query is unreachable
  }

  // 3. Create live 20 XLM continuous payroll stream (started 30s before latest ledger -> 120s window so immediately claimable!)
  const startTs = BigInt(ledgerSec - 30);
  const cliffTs = BigInt(ledgerSec - 20);
  const endTs = BigInt(ledgerSec + 90);
  const streamAmt = 200_000_000n; // 20 XLM
  const txStream = await submitOp({
    server,
    signer: employer,
    label: 'create_stream',
    operation: contract.call(
      'create_stream',
      Address.fromString(employer.publicKey()).toScVal(),
      Address.fromString(contributorA.publicKey()).toScVal(),
      Address.fromString(xlmSacId).toScVal(),
      nativeToScVal(streamAmt, { type: 'i128' }),
      nativeToScVal(startTs, { type: 'u64' }),
      nativeToScVal(cliffTs, { type: 'u64' }),
      nativeToScVal(endTs, { type: 'u64' }),
      nativeToScVal(true, { type: 'bool' })
    ),
  });
  const streamId = txStream.returnValue ? BigInt(scValToNative(txStream.returnValue)) : 1n;
  rec(txStream, `Locked 20 XLM continuous vesting stream #${streamId}`);

  // 4. Withdraw live accrued XLM from Stream #1
  const txWithdraw = await submitOp({
    server,
    signer: contributorA,
    label: 'withdraw_stream',
    operation: contract.call('withdraw_stream', nativeToScVal(streamId, { type: 'u64' })),
  });
  const withdrawnStroops = txWithdraw.returnValue ? BigInt(scValToNative(txWithdraw.returnValue)) : 0n;
  if (withdrawnStroops <= 0n) {
    throw new Error('Expected positive withdrawnStroops from live withdraw_stream');
  }
  rec(txWithdraw, `Contributor withdrew ${(Number(withdrawnStroops) / 1e7).toFixed(4)} XLM accrued live`);

  // 5. Create 15 XLM 3-milestone escrow (5 + 6 + 4 XLM) & approve Milestone 0
  const msVec = xdr.ScVal.scvVec([
    nativeToScVal(50_000_000n, { type: 'i128' }),
    nativeToScVal(60_000_000n, { type: 'i128' }),
    nativeToScVal(40_000_000n, { type: 'i128' }),
  ]);
  const txEscrow = await submitOp({
    server,
    signer: employer,
    label: 'create_milestone_escrow',
    operation: contract.call(
      'create_milestone_escrow',
      Address.fromString(employer.publicKey()).toScVal(),
      Address.fromString(contributorA.publicKey()).toScVal(),
      Address.fromString(arbiter.publicKey()).toScVal(),
      Address.fromString(xlmSacId).toScVal(),
      msVec
    ),
  });
  const escrowId = txEscrow.returnValue ? BigInt(scValToNative(txEscrow.returnValue)) : 1n;
  rec(txEscrow, `Locked 15 XLM 3-milestone escrow #${escrowId} (5 + 6 + 4 XLM)`);

  const txApprove = await submitOp({
    server,
    signer: employer,
    label: 'approve_milestone',
    operation: contract.call(
      'approve_milestone',
      nativeToScVal(escrowId, { type: 'u64' }),
      nativeToScVal(0, { type: 'u32' })
    ),
  });
  rec(txApprove, `Approved & released Milestone #0 (5.0000 XLM) on escrow #${escrowId}`);

  // 6. Execute atomic 10 XLM 3-way revenue split (5000 / 3000 / 2000 BPS) in 1 single TX!
  const splitRecs = xdr.ScVal.scvVec([
    xdr.ScVal.scvMap([
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('account'), val: Address.fromString(contributorA.publicKey()).toScVal() }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('bps'), val: nativeToScVal(5000, { type: 'u32' }) }),
    ]),
    xdr.ScVal.scvMap([
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('account'), val: Address.fromString(contributorB.publicKey()).toScVal() }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('bps'), val: nativeToScVal(3000, { type: 'u32' }) }),
    ]),
    xdr.ScVal.scvMap([
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('account'), val: Address.fromString(arbiter.publicKey()).toScVal() }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('bps'), val: nativeToScVal(2000, { type: 'u32' }) }),
    ]),
  ]);
  const txSplit = await submitOp({
    server,
    signer: employer,
    label: 'execute_split',
    operation: contract.call(
      'execute_split',
      Address.fromString(employer.publicKey()).toScVal(),
      Address.fromString(xlmSacId).toScVal(),
      nativeToScVal(100_000_000n, { type: 'i128' }),
      splitRecs
    ),
  });
  rec(txSplit, `Atomic 1-TX 10 XLM split (50% / 30% / 20% = 10,000 BPS exact)`);

  // 7. On-chain RPC simulation rejections proving contract guards work live!
  simulations.push(
    await simulateError({
      server,
      signer: employer,
      label: 'reject_duplicate_milestone_payout',
      expectedCode: 15,
      expectedName: 'MilestoneAlreadyPaid',
      operation: contract.call(
        'approve_milestone',
        nativeToScVal(escrowId, { type: 'u64' }),
        nativeToScVal(0, { type: 'u32' })
      ),
    })
  );
  const badSplitRecs = xdr.ScVal.scvVec([
    xdr.ScVal.scvMap([
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('account'), val: Address.fromString(contributorA.publicKey()).toScVal() }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('bps'), val: nativeToScVal(6000, { type: 'u32' }) }),
    ]),
  ]);
  simulations.push(
    await simulateError({
      server,
      signer: employer,
      label: 'reject_invalid_bps_sum',
      expectedCode: 10,
      expectedName: 'InvalidBpsSum',
      operation: contract.call(
        'execute_split',
        Address.fromString(employer.publicKey()).toScVal(),
        Address.fromString(xlmSacId).toScVal(),
        nativeToScVal(50_000_000n, { type: 'i128' }),
        badSplitRecs
      ),
    })
  );

  // Read live protocol_stats on-chain
  const statAcct = await server.getAccount(employer.publicKey());
  const statTx = new TransactionBuilder(statAcct, { fee: String(BASE_FEE), networkPassphrase: NETWORK_PASSPHRASE })
    .addOperation(contract.call('protocol_stats'))
    .setTimeout(180)
    .build();
  const statSim = await server.simulateTransaction(statTx);
  if (!rpc.Api.isSimulationSuccess(statSim) || !statSim.result?.retval) {
    throw new Error(`Failed to read on-chain protocol_stats: ${statSim.error || 'missing retval'}`);
  }
  const rawStats = scValToNative(statSim.result.retval);

  const proof = {
    network: 'Stellar Testnet',
    rpcUrl: RPC_URL,
    deployedAt: new Date().toISOString(),
    contractId,
    contractExplorerUrl: contractUrl(contractId),
    wasmBytes: wasmBuf.length,
    wasmSha256: wasmHashHex,
    tokenSacId: xlmSacId,
    accounts: {
      employer: employer.publicKey(),
      contributorA: contributorA.publicKey(),
      contributorB: contributorB.publicKey(),
      arbiter: arbiter.publicKey(),
    },
    onChainStats: {
      streamsCreated: Number(rawStats[0]),
      escrowsCreated: Number(rawStats[1]),
      splitsExecuted: Number(rawStats[2]),
      totalVolumeXlm: Number((Number(rawStats[3]) / 1e7).toFixed(4)),
    },
    transactions,
    simulations,
  };

  const json = JSON.stringify(proof, null, 2);
  if (SECRET_SEED_RE.test(json)) {
    throw new Error('ABORT: secret seed detected in output!');
  }
  fs.mkdirSync(path.dirname(OUT_DEPLOY), { recursive: true });
  fs.mkdirSync(path.dirname(OUT_PUBLIC), { recursive: true });
  fs.writeFileSync(OUT_DEPLOY, json, 'utf8');
  fs.writeFileSync(OUT_PUBLIC, json, 'utf8');
  console.log(`\nLIVE DEPLOYMENT VERIFIED! Wrote ${OUT_DEPLOY} & ${OUT_PUBLIC}`);
  console.log(`Contract: ${contractUrl(contractId)}`);
  console.log(`Confirmed TXs: ${transactions.length} | Blocked Simulations: ${simulations.length}`);
}

main().catch((err) => {
  console.error('DEPLOY FAILED:', err.message);
  process.exit(1);
});
