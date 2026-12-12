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
| Revoke | Payer (admin) | `UpdatePermissions`: remove `mandate` from `spenders`; deregister. |
| Withdraw / close | Payer | `Spend` or `Close` (burns wallet NFT). |

## Invariants

1. A merchant can pull at most `amount + fee` per period, of the mandate asset only.
2. A merchant can never change the terms (they are script parameters).
3. Skipped periods are not owed; there is no burst of arrears.
4. No pull is valid after `expires_at`.
5. The payer's withdraw/revoke path never depends on Settings or the merchant.
6. A mandate's state can only change through its own merchant's pull or the payer.

## Off-chain records (guidance for merchant tooling, not yet implemented)

The chain already makes a pull exactly-once per period: every pull spends the
wallet UTxO, so if two merchant workers race, at most one transaction lands and
the other fails because its input is spent. A pull also leaves no partial state
when it fails (for example, when the wallet is short).

Merchant dashboards and indexers should key payment records on
`(mandate script hash, period start)`, where period start is the `next_due`
value the pull settled. A retry or a second worker then updates one
"paid for period N" record instead of creating a second attempt to reconcile.

