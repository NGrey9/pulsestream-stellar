# PulseStream Stellar

**Programmable Continuous Payroll Streaming, Milestone-Gated Arbiter Escrow & Atomic 10,000-BPS Revenue Splits on Stellar Soroban (Protocol 23).**

Built cleanly from scratch in Rust (`#![no_std]` `soroban-sdk v23.5.3`) + Node.js (`@stellar/stellar-sdk v14`) for **Stellar Hacks: Full Orbit** (MIT License).

> **Multi-Submission Transparency Note (DoraHacks):** `PulseStream Stellar` is 100% freshly authored and architecturally distinct from our separate submission `OrbitVault` (AI-Agent Policy Treasury & x402 Paywall). `PulseStream Stellar` solves global contributor compensation & payment settlement rails via continuous linear ledger-timestamp streams, bitmask milestone escrows with arbiter dispute resolution, and 1-TX multi-recipient revenue splits with zero stroop dust loss.

---

## Live Stellar Testnet Deployment (Verified On-Chain)

Every artifact below was compiled from [`contracts/pulse-stream/src/lib.rs`](contracts/pulse-stream/src/lib.rs), deployed to real Stellar Testnet consensus ledgers via [`scripts/deploy-testnet.mjs`](scripts/deploy-testnet.mjs), and recorded in [`deployments/testnet.json`](deployments/testnet.json):

| Field | Verified Value |
| --- | --- |
| **Network** | Stellar Testnet (`https://soroban-testnet.stellar.org`) |
| **Live Contract ID** | [`CCZB5QRAMFI62WAQPQAVWFM6EQV236HQB7O2LYYQM2FXJIVV6BLALBBW`](https://stellar.expert/explorer/testnet/contract/CCZB5QRAMFI62WAQPQAVWFM6EQV236HQB7O2LYYQM2FXJIVV6BLALBBW) |
| **Compiled WASM** | `34,483` bytes (`wasm32v1-none`, `opt-level = "z"`, `lto = true`, `overflow-checks = true`) |
| **WASM SHA-256** | `a1eddce2378b9646be74ddc2b04663c76a45992a46a59e45d343d1602474ae5d` |
| **Native XLM SAC** | `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC` |
| **Protocol Stats (On-Chain)** | `1` Stream · `1` Escrow · `1` Atomic Split · `45.0000 XLM` Total Volume |

### 7 Confirmed Real Stellar Testnet Transactions

| # | Operation | Ledger | Summary | Explorer Link |
| --- | --- | --- | --- | --- |
| 1 | `upload_wasm` | `6448360` | Uploaded compiled Rust Soroban WASM (`34,483` B) | [`bc6ea2…06fa7`](https://stellar.expert/explorer/testnet/tx/bc6ea2f1ad2690fede41b07170f816ba80de5e16cc740207ca76292624006fa7) |
| 2 | `create_contract` | `6448361` | Instantiated PulseStream contract `CCZB5Q…ALBBW` | [`2c69bc…c548f`](https://stellar.expert/explorer/testnet/tx/2c69bc379cc414f900969811b97d5b71f2c72837d53f2518d136ddb8fb3c548f) |
| 3 | `create_stream` | `6448362` | Locked `20 XLM` continuous vesting stream `#1` | [`14ae17…92025`](https://stellar.expert/explorer/testnet/tx/14ae174363b7ce9a14c0d090e71e43ce4c0556af15f33c57e5cb9d3eb3892025) |
| 4 | `withdraw_stream` | `6448363` | Contributor withdrew `6.6667 XLM` accrued live | [`4a0c27…b1b2f`](https://stellar.expert/explorer/testnet/tx/4a0c2775493c682f5f01764a59ddcd0d1c2a9e6ce21538e9daace8d3a67b1b2f) |
| 5 | `create_milestone_escrow` | `6448364` | Locked `15 XLM` 3-milestone escrow `#1` (`5 + 6 + 4 XLM`) | [`4acca3…e4e58`](https://stellar.expert/explorer/testnet/tx/4acca32d72b8c0729f572b6797410a824a0dbf9b3f266fbf5c6c60f7d85e4e58) |
| 6 | `approve_milestone` | `6448365` | Approved & released Milestone `#0` (`5.0000 XLM`) | [`e1ef7c…11d0fe`](https://stellar.expert/explorer/testnet/tx/e1ef7cd9ece853f008c46d1b75ef213710a514fddc271e88f52b6cdd7311d0fe) |
| 7 | `execute_split` | `6448366` | Atomic 1-TX `10 XLM` split (`50% / 30% / 20% = 10,000 BPS`) | [`979387…2b60fc`](https://stellar.expert/explorer/testnet/tx/97938777b90be024a1c9cc8c4612fe0069b5c43c56d6594b4b05b6585b2b60fc) |

### 2 Live RPC Contract Guard Rejections

- **`reject_duplicate_milestone_payout` (`L#6448366`):** Re-invoking `approve_milestone(escrow_id=1, index=0)` cleanly reverted on Soroban RPC with `Error(Contract, #15)` (`MilestoneAlreadyPaid`).
- **`reject_invalid_bps_sum` (`L#6448366`):** Invoking `execute_split` with `6,000 BPS` (`!= 10,000`) cleanly reverted on Soroban RPC with `Error(Contract, #10)` (`InvalidBpsSum`).

---

## Core Smart Contract Architecture (`contracts/pulse-stream/src/lib.rs`)

1. **Continuous Linear Payroll Streams (`create_stream`, `claimable_amount`, `withdraw_stream`, `cancel_stream`):**
   - Exact integer stroop vesting (`i128`, `overflow-checks = true`, Checks-Effects-Interactions).
   - Programmable cliff gate (`cliff_ts`) rejecting premature withdrawals (`PulseError::NothingClaimable`).
   - Exact cancel conservation invariant: `withdrawn + recipient_payout + sender_refund === total_amount` (`0` stroop drift).
2. **Milestone-Gated Arbiter Escrow (`create_milestone_escrow`, `approve_milestone`, `dispute_milestone`, `resolve_dispute`):**
   - `u32` bitmask `paid_mask` guarantees each milestone releases at most once (`PulseError::MilestoneAlreadyPaid`).
   - Either party can freeze releases via `dispute_milestone` (`PulseError::EscrowDisputed`), unlocking the designated `arbiter` to rule a clean `0..=10,000 BPS` settlement across remaining locked funds.
3. **Atomic 1-TX Multi-Contributor Revenue Split (`execute_split`):**
   - Enforces `1..=8` recipients and exact `10,000 BPS` sum (`PulseError::InvalidBpsSum`).
   - Last recipient absorbs any fractional integer division remainder so `sum(payouts) === total_amount` with **`0` stroops of rounding dust lost** (verified on odd amounts such as `10,001` stroops across `3333 / 3333 / 3334 BPS`).

---

## Quick Start & Independent Verification

```bash
# 1. Run Rust Soroban unit & conservation invariant tests (5/5 PASS)
cargo test

# 2. Build optimized Soroban WASM (wasm32v1-none)
cargo build --target wasm32v1-none --release

# 3. Install Node SDK & run JS math + deployment integrity + HTTP security tests (6/6 PASS)
npm install
npm test

# 4. Launch interactive Stellar settlement console locally
npm start
# Open http://127.0.0.1:4396

# 5. (Optional) Execute your own fresh live Stellar Testnet deployment ($0.00 via Friendbot)
npm run deploy:testnet
```

---

## Security Posture

- **Zero Secrets Stored or Committed:** `deploy-testnet.mjs` generates ephemeral in-memory keys and actively scans output JSON against `S[A-Z2-7]{55}` before writing.
- **Hardened HTTP Server (`server/http_server.mjs`):** Exact `application/json` MIME guard (`415`), same-origin & `Sec-Fetch-Site` CSRF defense (`403`), `64 KB` payload cap (`413`), `realpathSync` symlink & traversal guard, strict `soroban-testnet.stellar.org` HTTPS allowlist with `redirect: 'error'`, and strict CSP/nosniff/DENY headers.
- **Static GitHub Pages Compatible:** Zero external CDN dependencies, zero `/api/*` startup calls on static hosts (`./data/testnet.json` loads natively everywhere).
- **Mainnet Hardening Roadmap (Post-Testnet):** Before Mainnet deployment, add Soroban `extend_ttl` storage-archival renewal on persistent `Stream`/`Escrow` entries and migrate the 8 Soroban v23 `env.events().publish(...)` calls to typed `#[contractevent]` structs (the live Testnet WASM `a1eddce2378b9646...` is preserved unmodified so judges can independently verify every recorded ledger proof).

## License

MIT — Copyright (c) 2026 Thanh Nhan Nguyen (`NGrey9`, NhanNT Studio).
