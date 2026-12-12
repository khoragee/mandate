# Mandate — on-chain direct debit for Cardano

Recurring stablecoin payments (subscriptions, SaaS billing, rent, payroll debits) without the payer signing every renewal, and without giving anyone custody of their funds.

Built for the Cardano DevX Hackathon (Dec 10–13, 2026) with `cardano-init` and IOG's `contracts-library`.

**Demo video (2:50):** https://youtu.be/ljdSvo9iFUE

**Live on preprod:** https://usemandateada.vercel.app (connect a CIP-30 wallet set to Preprod; no API key needed, chain queries go through the site's own proxy to Demeter).

## Team

| Name | Role | GitHub |
|---|---|---|
| Courage Chibuikem Maduka (Khorrage) | Smart contracts, off-chain, frontend | [@khoragee](https://github.com/khoragee) |

## Problem

Cardano's eUTxO model has no `approve`/allowance. A merchant cannot pull a recurring payment, so every renewal needs the payer to open a wallet and sign. Recurring billing, the backbone of SaaS and subscriptions, is effectively unavailable on-chain.

At the same time, many users in emerging markets (e.g. Nigeria) cannot pay foreign subscriptions because local cards are declined for FX. A stablecoin direct debit solves both.

## How it works

- Each payer owns a **smart wallet** from `contracts-library` holding a stablecoin.
- The wallet's signer set is `{payer, merchant}` with threshold 1.
- Every spend must also pass our **mandate spender script** (a withdraw-0 script delegated by the wallet):
  - **Payer signs** → any spend is allowed. The payer can always withdraw or revoke.
  - **Merchant signs** → only the agreed asset, at most the agreed amount, only to the merchant's address, only after the next due date. The script advances the due date by one period and routes the protocol fee to the treasury.
- A **Settings** UTxO (from `contracts-library`) acts as a protocol pause switch: merchant pulls stop while it is paused, payers are never blocked. Each wallet also reads its `{payer, merchant}` signer set from a Settings UTxO.
- Each mandate fixes its own fee (max 10%) and treasury address as script parameters.

## Contracts

| Contract | Source | Purpose |
|---|---|---|
| Smart wallet | `contracts-library` (unchanged, precompiled in `@contracts-library/meshjs`) | Holds payer funds, M-of-N floor, delegated scripts |
| Settings | `contracts-library` (unchanged) | Protocol pause switch for merchant pulls; per-wallet signer config |
| Mandate spender | **ours**: `on-chain/validators/mandate.ak`, `on-chain/lib/mandate/logic.ak` | Enforces pull terms per merchant |
| Off-chain | **ours**: `off-chain/src/mandate.ts`, `off-chain/src/deploy.ts` | MeshJS builders: one-transaction subscribe, deposit, pull, withdraw, revoke; preprod deploy |
| Frontend | **ours**: `frontend/` | Vite + TypeScript dApp, CIP-30 wallets, preprod |

## Deployed on preprod

Each mandate gets its own smart wallet and mandate script (they are parameterised by the payer's seed UTxO and terms), so the per-mandate values below are from the demo subscription made by `just deploy-preprod`.

| Item | Value |
|---|---|
| Protocol Settings NFT policy ID | `acc9839a1cfe945ab97ca502f1d7e827e1976935462dd48b5f386ce1` |
| Protocol Settings address | `addr_test1wzkvnqu6rnlfgk4e0jjs9uwhaqn7r9mfx4rzm4yttuuxecgn5d2j0` |
| Test stablecoin (tUSDM) policy ID | `d441227553a0f1a965fee7d60a0f724b368dd1bddbc208730fccebcf` |
| Demo smart wallet address | `addr_test1wzqz44tsx83nz3ee3vc64ndn36657sz6mlycmrr7ehcg38gpql882` |
| Demo smart wallet NFT policy ID | `802ad57031e33147398b31aacdb38eb54f405adfc98d8c7ecdf0889d` |
| Demo wallet Settings NFT policy ID | `aaf2776cdc2d5c34caf86d0fb1f1944c64b8f1c585cd887a9752a09d` |
| Demo mandate script hash (withdraw-0 stake credential) | `c5bdb3059713d89490f4c795727c08f7b7a27f51364885ccca7586ea` |

Deployment transactions (preprod):

| Step | Transaction |
|---|---|
| Protocol Settings launched | [`f5e852a6807baf48…`](https://preprod.cardanoscan.io/transaction/f5e852a6807baf48fbb98347650f8813b8b6874078f6b481b8b1768bb724235e) |
| 100 tUSDM minted, merchant funded | [`3e2d9b07ef8195a5…`](https://preprod.cardanoscan.io/transaction/3e2d9b07ef8195a5e7b9f8df025c1da11e9d38dafbc8ce4852ba0853bb5fc847) |
| Subscribe: wallet Settings + smart wallet + mandate + 50 tUSDM, one transaction | [`905a6bb06f134588…`](https://preprod.cardanoscan.io/transaction/905a6bb06f134588ba8c672de673d44adcf02be2dafca66a6940463e00c6b2d1) |
| First merchant pull: 10 tUSDM to merchant, 0.10 to treasury | [`1ca605daaefe6ac9…`](https://preprod.cardanoscan.io/transaction/1ca605daaefe6ac99613ce9d639e7def28f5dc719ef739a7b1a094a071fea46a) |

## Run it

Requirements: `just`, Node.js 22+, Aiken 1.1.24 (`cardano-init doctor` lists anything missing). The devnet test needs Linux or macOS and Yaci DevKit.

```sh
just build     # validators → blueprint → off-chain library → frontend
just test      # 35 Aiken checks, off-chain unit tests, devnet end-to-end tests
```

### Frontend (preprod)

```sh
cp frontend/.env.example frontend/.env   # set VITE_DEMETER_API_KEY (or Blockfrost / Koios)
just frontend                            # http://localhost:5173
```

The key can also be entered in the app's **Network** tab; it stays in your browser. Connect a CIP-30 wallet (Lace, Eternl, ...) set to **Preprod**.

- **Collect** tab (merchant): create a plan, copy the plan link, add subscribers' codes, pull when due.
- **Pay** tab (payer): open a plan link, get test tUSDM, subscribe in one signature, then top up, withdraw or revoke.

### Deploy to preprod

```sh
cp off-chain/.env.example off-chain/.env.local   # DEMETER_API_KEY + MNEMONIC of a funded preprod test wallet
just deploy-preprod
```

This launches the protocol Settings, then proves the protocol end to end on preprod: it mints test tUSDM, subscribes account 0 of the seed phrase to a demo plan of account 1 (one transaction), and account 1 pulls the first payment. It writes `deployments/preprod.json` (read by the frontend) and prints the table below. Get test ADA from the [Cardano faucet](https://docs.cardano.org/cardano-testnets/tools/faucet).

## Threat model

Tests (`just test`):

- `on-chain/lib/mandate/logic.test.ak`: 28 validator unit tests, listed below.
- `off-chain/src/mandate.test.ts`: off-chain helpers mirror the validator (fee, due-date maths, terms checks, script derivation).
- `off-chain/src/mandate.integration.test.ts`: end-to-end on a Yaci devnet. The payer creates a wallet with a mandate and funds it with a test stablecoin; the merchant pulls once (merchant and treasury paid, due date advanced); a second pull in the same period is rejected, including a future-dated one; the payer withdraws part of the balance; the payer revokes, which closes the wallet and refunds the rest in one transaction, and no further pull can be built.

The devnet test needs Linux or macOS (Yaci DevKit does not run on Windows).

| Attack | Mitigation | Test |
|---|---|---|
| Pull before the due date | Validity range must start at or after `next_due` | `fail_pull_before_due` |
| Two pulls in one period | `next_due` must advance past the pull time | `fail_second_pull_same_period`, `fail_state_not_advanced` |
| Pulling arrears in a burst | Skipped periods are not owed; one pull jumps to the next boundary | `late_pull_only_takes_one_period` |
| Pull after the mandate expires | Validity range must end before `expires_at`; open ranges rejected | `fail_pull_after_expiry`, `fail_open_ended_validity` |
| Pulling more than agreed | Wallet outflow must equal exactly `amount + fee` of the asset | `fail_pull_too_much` |
| Also draining ADA or other tokens | Outflow compared as a full multi-asset value | `fail_pull_also_takes_ada`, `fail_pull_takes_other_token` |
| Payment to wrong recipient | Outputs to the fixed `merchant_address` checked | `fail_paid_to_wrong_address` |
| Skipping the protocol fee | Treasury output checked | `fail_fee_skipped` |
| Merchant edits its own terms | Terms are script parameters, not state | by construction |
| Unauthorised pull | Merchant or payer signature required; otherwise state may not change | `fail_unsigned_pull`, `fail_attacker_signs` |
| One mandate tampering with another | Non-signing mandates require their own state unchanged | `fail_other_mandate_cannot_touch_our_state` |
| Payer locked out by protocol pause or deleted Settings | Payer path never reads Settings | `payer_not_blocked_when_paused_or_settings_gone` |
| Abusive fee | Fee capped at 10% | `fail_terms_fee_above_cap` |
| Merchant empties the wallet after a revoke | Revoke closes the wallet and refunds the payer in the same transaction, so nothing is left behind | devnet e2e: wallet gone, payer refunded |

## Proof: cheating pulls are rejected by the chain

The app greys out the Pull button, but that is not what protects the payer. `just demo-rejected` builds two cheating pulls by hand, skipping every off-chain check and local script evaluation, and sends them straight to the node:

| Attempt | Expected |
|---|---|
| Pull 20 tUSDM when the mandate allows 10 | Rejected: the mandate script fails (`PlutusFailure`) |
| Pull the agreed 10 tUSDM | Accepted |
| Pull again in the same period | Rejected: the mandate script fails (`PlutusFailure`) |

Preprod run (12 Dec 2026, before revoke became a single close-and-refund transaction), both cheats rejected by the node with `PlutusFailure`:

| Step | Tx |
|---|---|
| Subscribe | [f9d172de0b01…](https://preprod.cardanoscan.io/transaction/f9d172de0b018fd86ff84e001353ade0ea0a2f8bc001c0c171da820b5f2eb20a) |
| Cheat: pull 20 tUSDM | rejected, never on chain |
| Honest pull of 10 tUSDM | [d95795e2cbe1…](https://preprod.cardanoscan.io/transaction/d95795e2cbe1bec00fed04de9c416b4d4f1a82e6111c845c064b1a8720e4ed81) |
| Cheat: pull again same period | rejected, never on chain |
| Payer revokes | [f49609beb9bb…](https://preprod.cardanoscan.io/transaction/f49609beb9bbac96569f8d1dfa7ae7b1875cb522bfef9e6ca904b67ff823d411) |
| Payer withdraws the rest | [c9e01b6172b1…](https://preprod.cardanoscan.io/transaction/c9e01b6172b1ad7a8f1ce87317fc56f8f18d2610c33e720486d53923646cbe54) |

Rejected transactions never reach the chain, so their hashes are not on an explorer. The run writes `deployments/<network>-rejected-pulls.json` with every hash and the node's reason.

```sh
just demo-rejected        # preprod: needs `just deploy-preprod` first; devnet: start one with `just -f devnet/Justfile dev`
```

## Business model

- 0.5–1% protocol fee per pull, paid to the treasury.
- Paid merchant dashboard (billing, retries, analytics).

## Third-party code

- Project scaffolded with [`cardano-init`](https://github.com/input-output-hk/cardano-init) (first commit).
- Smart wallet and Settings validators and their MeshJS builders from [`contracts-library`](https://github.com/input-output-hk/contracts-library) (`@contracts-library/meshjs`, `contracts-library-aiken`), Apache-2.0, used unchanged.
- Everything else was written during the hackathon.
