# Stellar Hacks: Full Orbit — Submission Dossier (`PulseStream Stellar`)

- **Hackathon:** Stellar Hacks: Full Orbit (`$10,000 USD` in XLM across Top 10 winners)
- **Project Name:** **PulseStream Stellar**
- **Tagline:** Continuous Soroban Payroll Streaming, Milestone Arbiter Escrow & Atomic 10,000-BPS Revenue Splits with Zero Stroop Dust.
- **Builder:** Thanh Nhan Nguyen (`NGrey9` / NhanNT Studio)
- **License:** MIT
- **GitHub Repository:** `https://github.com/NGrey9/pulsestream-stellar`
- **Live Interactive Demo:** `https://ngrey9.github.io/nhannt-studio/demos/pulsestream-stellar/`
- **Live Stellar Testnet Contract:** [`CCZB5QRAMFI62WAQPQAVWFM6EQV236HQB7O2LYYQM2FXJIVV6BLALBBW`](https://stellar.expert/explorer/testnet/contract/CCZB5QRAMFI62WAQPQAVWFM6EQV236HQB7O2LYYQM2FXJIVV6BLALBBW)

---

## 1. Problem & Why Stellar Soroban

Remote engineering teams, open-source DAOs, and cross-border studios still pay global contributors with slow monthly wire batches (`$25–$50` bank fees, 3–5 day delays, disputed milestone invoices, and manual spreadsheet revenue splits).

**Stellar Soroban (Protocol 23)** makes real-time programmable settlement practical:
- **`~5.0s` ledger finality** and fraction-of-a-cent fees allow contributors to withdraw accrued earnings continuously instead of waiting 30 days.
- **Native Stellar Asset Contract (SAC)** integration moves XLM/USDC directly in `#![no_std]` Rust with `i128` overflow-checked arithmetic.
- **Single-transaction atomic splits** settle up to 8 contributors with exact `10,000 BPS` accounting and `0` stroops of rounding dust.

---

## 2. Live Verified Stellar Testnet Proof Ledger

All proofs below are independently verifiable on `stellar.expert` and persisted in [`deployments/testnet.json`](deployments/testnet.json):

- **Contract ID:** `CCZB5QRAMFI62WAQPQAVWFM6EQV236HQB7O2LYYQM2FXJIVV6BLALBBW`
- **WASM Size / SHA-256:** `34,483` bytes (`a1eddce2378b9646be74ddc2b04663c76a45992a46a59e45d343d1602474ae5d`)
- **Confirmed On-Chain Transactions (`7/7` across consecutive ledgers `6448360`–`6448366`):**
  1. `upload_wasm` (`L#6448360`): `bc6ea2f1ad2690fede41b07170f816ba80de5e16cc740207ca76292624006fa7`
  2. `create_contract` (`L#6448361`): `2c69bc379cc414f900969811b97d5b71f2c72837d53f2518d136ddb8fb3c548f`
  3. `create_stream` (`L#6448362`): `14ae174363b7ce9a14c0d090e71e43ce4c0556af15f33c57e5cb9d3eb3892025` (`20 XLM` stream `#1`)
  4. `withdraw_stream` (`L#6448363`): `4a0c2775493c682f5f01764a59ddcd0d1c2a9e6ce21538e9daace8d3a67b1b2f` (`6.6667 XLM` accrued live withdrawal)
  5. `create_milestone_escrow` (`L#6448364`): `4acca32d72b8c0729f572b6797410a824a0dbf9b3f266fbf5c6c60f7d85e4e58` (`15 XLM` 3-milestone escrow `#1`)
  6. `approve_milestone` (`L#6448365`): `e1ef7cd9ece853f008c46d1b75ef213710a514fddc271e88f52b6cdd7311d0fe` (`5.0000 XLM` Milestone `#0` released)
  7. `execute_split` (`L#6448366`): `97938777b90be024a1c9cc8c4612fe0069b5c43c56d6594b4b05b6585b2b60fc` (`10 XLM` atomic 50/30/20 split)
- **Live RPC Contract Guard Rejections (`2/2`):**
  1. `reject_duplicate_milestone_payout` (`L#6448366`): blocked with `Error(Contract, #15 MilestoneAlreadyPaid)`
  2. `reject_invalid_bps_sum` (`L#6448366`): blocked with `Error(Contract, #10 InvalidBpsSum)`

---

## 3. Verification Summary

- **Rust Soroban Tests (`cargo test`):** `5/5 PASS` (cliff accrual & withdrawal, cancel conservation invariant, non-cancelable/invalid-param rejections, milestone approve + arbiter dispute split, odd-stroop `10,001` atomic BPS split).
- **Node.js Math, Proof & Security Suite (`npm test`):** `6/6 PASS` (1-for-1 BigInt stroop math parity, live deployment JSON integrity & zero secret `S...` seed scan, SSRF allowlist, static path traversal guard, `415`/`403`/`400`/`413` HTTP hardening).
- **Headless Chrome Visual QA:** `0` console errors, `0` page errors, `0` failed/external requests, `1440×900` exact above-the-fold desktop fit across all 4 modules, `390×844` zero-overflow responsive mobile layout.

---

## 4. Two-Minute Demo Video Script

1. **0:00–0:25 — Streaming Payroll Tab:** Show live Testnet KPI strip (`CCZB5…LBBW`, `7 TXs + 2`, `45.0000 XLM`). Click **Live 5s Ledger Tick**, click **Withdraw Claimable**, then click **Cancel & Settle** to prove `withdrawn + payout + refund === total` (`0 DRIFT VERIFIED`).
2. **0:25–0:55 — Milestone Escrow Tab:** Show `M1` already `PAID · BITMASK LOCKED` (matching live Testnet TX `e1ef7c…d0fe` + blocked `#15` guard). Click **Raise On-Chain Dispute**, scrub the **Arbiter Contributor Share** slider to `65%`, and execute **Execute Arbiter Resolution**.
3. **0:55–1:25 — Atomic BPS Split Tab:** Switch preset to **10,001 Odd** (`3333 / 3333 / 3334 BPS`) showing `3,333 + 3,333 + 3,335 === 10,001 stroops` (`0 stroops` dust lost). Edit one weight to break `10,000 BPS` to trigger the `Error #10 InvalidBpsSum` guard, then click **Auto-Balance 10,000**.
4. **1:25–1:55 — On-Chain Proofs Tab:** Show all 7 confirmed Testnet transactions across ledgers `6448360`–`6448366`, click **Ping Live RPC** to show live `soroban-testnet.stellar.org` health, and open `CCZB5QRAMFI62WAQPQAVWFM6EQV236HQB7O2LYYQM2FXJIVV6BLALBBW` on `stellar.expert`.
