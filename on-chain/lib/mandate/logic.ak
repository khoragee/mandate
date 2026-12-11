//// Mandate — on-chain direct debit for the contracts-library smart wallet.
////
//// A mandate is a delegated withdraw-0 spender script attached to a payer's
//// smart wallet. The wallet's M-of-N floor is `{payer, merchant}` with
//// threshold 1, so either party can start a `Spend`; this script decides what
//// each one may do:
////
//// - payer signs    -> any spend. The payer can always withdraw or revoke.
//// - merchant signs -> one pull per period: exactly `amount` of the agreed
////                     asset to `merchant_address`, plus `fee` to `treasury`,
////                     nothing else leaves the wallet, the protocol is not
////                     paused, and the due date advances.
//// - neither        -> another mandate on the same wallet is pulling; this
////                     mandate's state must stay unchanged.
////
//// The terms are script parameters, so the merchant can never change them.
//// The only mutable state is `next_due`, stored in the wallet datum's
//// `spenders` map like the library's `lovelace_spending_period_limit`.

use aiken/collection/list
use aiken/crypto.{ScriptHash, VerificationKeyHash}
use aiken/interval.{Finite}
use cardano/address.{Address, Credential}
use cardano/assets.{AssetName, Assets, PolicyId}
use cardano/transaction.{Output, Transaction}
use contracts_library/smart_wallet/checks.{sum_at_credential}
use contracts_library/smart_wallet/withdrawal
use protocol_settings

/// Immutable terms of one mandate. Fixed when the script is parameterised.
pub type MandateTerms {
  /// Owner of the wallet. Signing as payer bypasses every pull rule.
  payer: VerificationKeyHash,
  /// Key that may trigger pulls.
  merchant: VerificationKeyHash,
  /// Where each pull is paid.
  merchant_address: Address,
  /// The asset pulled (e.g. a stablecoin).
  policy_id: PolicyId,
  asset_name: AssetName,
  /// Amount per pull, in the asset's smallest unit.
  amount: Int,
  /// Length of one billing period, POSIX ms.
  period: Int,
  /// No pull may be valid after this time, POSIX ms.
  expires_at: Int,
  /// Protocol fee in basis points of `amount`, paid by the payer.
  fee_bps: Int,
  /// Where the protocol fee is paid.
  treasury: Address,
}

/// Mutable state: the earliest time (POSIX ms) the next pull may happen.
pub type MandateState {
  next_due: Int,
}

/// Maximum protocol fee: 10%.
pub const max_fee_bps = 1_000

/// The terms are usable.
pub fn terms_valid(terms: MandateTerms) -> Bool {
  and {
    terms.amount > 0,
    terms.period > 0,
    terms.fee_bps >= 0,
    terms.fee_bps <= max_fee_bps,
    terms.payer != terms.merchant,
    terms.merchant_address != terms.treasury,
  }
}

/// The state stored when the mandate is attached to a wallet: a first due
/// date before expiry.
pub fn initial_state_valid(terms: MandateTerms, data: Data) -> Bool {
  expect state: MandateState = data
  state.next_due > 0 && state.next_due < terms.expires_at
}

/// Protocol fee for one pull, rounded down.
pub fn fee_of(terms: MandateTerms) -> Int {
  terms.amount * terms.fee_bps / 10_000
}

/// The next due date after a pull at `time`: the first boundary of the
/// `next_due + k * period` grid strictly after `time`. Skipped periods are not
/// owed, so a merchant can never pull arrears in a burst.
pub fn advance(next_due: Int, time: Int, period: Int) -> Int {
  next_due + ( ( time - next_due ) / period + 1 ) * period
}

/// Validate one `Spend` of the wallet from this mandate's point of view.
pub fn validate_withdraw(
  self: Transaction,
  wallet: Credential,
  wallet_token_name: AssetName,
  own_hash: ScriptHash,
  terms: MandateTerms,
  settings_policy: PolicyId,
  settings_token_name: AssetName,
) -> Bool {
  if list.has(self.extra_signatories, terms.payer) {
    // The payer controls their own wallet. This path never reads Settings,
    // so a paused or deleted Settings UTxO can never lock the payer's funds.
    True
  } else {
    expect current: MandateState =
      withdrawal.own_withdrawal_data_in(
        self,
        wallet,
        wallet_token_name,
        own_hash,
      )
    expect next: MandateState =
      withdrawal.own_withdrawal_data(self, wallet, wallet_token_name, own_hash)
    if list.has(self.extra_signatories, terms.merchant) {
      validate_pull(
        self,
        wallet,
        wallet_token_name,
        terms,
        current,
        next,
        settings_policy,
        settings_token_name,
      )
    } else {
      // Another mandate on this wallet is pulling: leave our state alone.
      next == current
    }
  }
}

fn validate_pull(
  self: Transaction,
  wallet: Credential,
  wallet_token_name: AssetName,
  terms: MandateTerms,
  current: MandateState,
  next: MandateState,
  settings_policy: PolicyId,
  settings_token_name: AssetName,
) -> Bool {
  expect Finite(lower) = self.validity_range.lower_bound.bound_type
  expect Finite(upper) = self.validity_range.upper_bound.bound_type
  let settings =
    protocol_settings.read(self, settings_policy, settings_token_name)
  let fee = fee_of(terms)
  let expected_outflow =
    assets.from_asset(terms.policy_id, terms.asset_name, terms.amount + fee)
  and {
    terms_valid(terms),
    !settings.pause_protocol,
    // Due, and the whole validity range is before expiry.
    lower >= current.next_due,
    upper <= terms.expires_at,
    // Exactly the pull leaves the wallet: no lovelace, no other asset.
    wallet_outflow(self, wallet, wallet_token_name) == expected_outflow,
    // The merchant and the treasury are paid.
    paid_to(self.outputs, terms.merchant_address, terms) >= terms.amount,
    paid_to(self.outputs, terms.treasury, terms) >= fee,
    // One pull per period.
    next.next_due == advance(current.next_due, lower, terms.period),
  }
}

/// Net value leaving the wallet's NFT-bearing UTxOs in this transaction.
pub fn wallet_outflow(
  self: Transaction,
  wallet: Credential,
  wallet_token_name: AssetName,
) -> Assets {
  let input =
    sum_at_credential(
      list.map(self.inputs, fn(input) { input.output }),
      wallet,
      wallet_token_name,
    )
  let output = sum_at_credential(self.outputs, wallet, wallet_token_name)
  assets.merge(input, assets.negate(output))
}

/// Amount of the mandate asset paid to exactly `address`.
fn paid_to(outputs: List<Output>, address: Address, terms: MandateTerms) -> Int {
  list.foldl(
    outputs,
    0,
    fn(output, acc) {
      if output.address == address {
        acc + assets.quantity_of(output.value, terms.policy_id, terms.asset_name)
      } else {
        acc
      }
    },
  )
}
