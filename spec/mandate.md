# Mandate — on-chain direct debit

A payer authorises a merchant to pull a fixed amount of one asset (e.g. a
stablecoin) from the payer's smart wallet once per billing period, until an
expiry date. The payer keeps full control and can withdraw or revoke at any
time.

## Actors

| Actor | Role |
|---|---|
| Payer | Owns the smart wallet. Admin of the wallet and its Settings. |
| Merchant | May trigger one pull per period, on the fixed terms. |
| Treasury | Receives the protocol fee on each pull. |
| Protocol operator | Controls the protocol Settings `pause_protocol` flag. |

## Assets

| Asset | Description |
|---|---|
| Wallet NFT | One-shot NFT identifying the payer's smart wallet UTxO (contracts-library). |
| Mandate asset | The asset pulled, identified by `policy_id` + `asset_name`. |
| Settings NFTs | Identify (a) the wallet's signer config and (b) the protocol Settings. |

## Validators

### `smart_wallet` (contracts-library, unchanged; compiled in `@contracts-library/meshjs`)

Holds the payer's funds. A `Spend` needs `threshold` of `members` (read from
the wallet's Settings UTxO) to sign **and** every delegated spender script in
the wallet datum to run. For a mandate wallet, `members = [payer, merchant]`,
`threshold = 1`, and `admin = payer`.

### `mandate` (ours) — withdraw-0 delegated spender

**Parameters** (fixed at deployment, never editable):

- `wallet: Credential`, `wallet_token_name: AssetName` — the wallet it guards.
- `terms: MandateTerms`
  - `payer`, `merchant`: verification key hashes
  - `merchant_address`, `treasury`: addresses
  - `policy_id`, `asset_name`: the pulled asset
  - `amount`: per pull, > 0
  - `period`: ms, > 0
  - `expires_at`: POSIX ms
  - `fee_bps`: 0..1000 (max 10%)
- `settings_policy`, `settings_token_name` — the protocol Settings.

**State** (in the wallet datum `spenders` map under this script's hash):
`MandateState { next_due: Int }`.

**publish** — registration is accepted only if `terms` are valid and the
initial state has `0 < next_due < expires_at`.

**withdraw** — runs on every wallet `Spend`:

1. **Payer signed** → approve. Settings is not read.
2. **Merchant signed** → approve only if all hold:
   - terms valid, protocol Settings `pause_protocol == False`;
   - validity range is finite, `lower >= next_due`, `upper <= expires_at`;
   - net wallet outflow equals exactly `amount + fee` of the mandate asset
     (no lovelace, no other asset), where `fee = amount * fee_bps / 10000`;
   - outputs to `merchant_address` carry at least `amount`;
   - outputs to `treasury` carry at least `fee`;
   - new `next_due = next_due + (floor((lower - next_due) / period) + 1) * period`.
3. **Neither signed** (another mandate is pulling) → approve only if this
   mandate's state is unchanged.

## Transactions

| Transaction | Signer | Effect |
|---|---|---|
| Create wallet | Payer | Mint wallet NFT, create wallet Settings with `[payer, merchant]`, threshold 1. |
| Attach mandate | Payer (admin) | `UpdatePermissions`: add `mandate` to `spenders` with `next_due`; register its stake credential. |
| Pull | Merchant | `Spend` + withdraw-0 of `mandate`; reference inputs: wallet Settings and protocol Settings; pays merchant and treasury; advances `next_due`. Validity window at most 3 minutes (`PULL_TTL_MS`). |
| Withdraw | Payer | `Spend` while the mandate is attached (the mandate approves any payer-signed spend). |
| Revoke | Payer (admin) | `Close`: burns the wallet NFT, unregisters `mandate`, and every remaining fund returns to the payer, all in one transaction. |

## Invariants

1. A merchant can pull at most `amount + fee` per period, of the mandate asset only.
2. A merchant can never change the terms (they are script parameters).
3. Skipped periods are not owed; there is no burst of arrears.
4. No pull is valid after `expires_at`.
5. The payer's withdraw/revoke path never depends on Settings or the merchant.
6. A mandate's state can only change through its own merchant's pull or the payer.
7. Revoking leaves nothing behind: the wallet is closed and refunded in the
   same transaction. A wallet with the mandate detached but still open would be
   unsafe, because its signer floor is `[payer, merchant]`, threshold 1, and
   only the mandate's rules hold the merchant back. (Found in review on
   12 Dec 2026: an earlier revoke detached the mandate first and withdrew in a
   second transaction, which let the merchant empty the wallet in between.)

## Races and failure outcomes

A pull, a withdraw and a revoke all spend the same wallet UTxO, so the ledger
lets at most one of them into a block. The others fail with the wallet input
already spent (`BadInputsUTxO`), not with a script error. Either order is safe:

- **Pull lands first.** The merchant is paid for that one period. The payer's
  revoke fails on the spent input; the payer rebuilds it against the new wallet
  UTxO and it closes the wallet.
- **Revoke lands first.** The wallet is closed and refunded. The pull fails on
  the spent input, and any rebuild fails because the wallet no longer exists.

Each failure a merchant can hit maps to one retry rule:

| Outcome | How it shows | Retry? |
|---|---|---|
| Revoked | The wallet UTxO (NFT) is gone: "Mandate wallet not found on chain" | Never. Terminal. |
| Lost a race | Submit fails: input already spent (`BadInputsUTxO`) | Re-read the wallet. Gone: revoked. Still there: rebuild. |
| Insufficient balance | Build fails: "Wallet does not hold enough"; on chain the mandate fails (`PlutusFailure`) | Yes, after the payer tops up. |
| Not due yet | Build fails: "Not due yet"; on chain the mandate fails | Yes, from `next_due`. |
| Expired | Build fails: "Mandate has expired" | Never. Terminal. |

## Off-chain records (guidance for merchant tooling, not yet implemented)

The chain already makes a pull exactly-once per period: every pull spends the
wallet UTxO, so if two merchant workers race, at most one transaction lands and
the other fails because its input is spent. A pull also leaves no partial state
when it fails (for example, when the wallet is short).

Merchant dashboards and indexers should key payment records on
`(mandate script hash, period start)`, where period start is the `next_due`
value the pull settled. A retry or a second worker then updates one
"paid for period N" record instead of creating a second attempt to reconcile.
The record also stores the outcome from the table above (paid, retryable
insufficient / not due, or terminal revoked / expired), so a worker never
retries a terminal state.

