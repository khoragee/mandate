use aiken/interval
use cardano/address.{Address, Script, from_script, from_verification_key}
use cardano/assets.{Assets}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Transaction, placeholder,
}
use contracts_library/smart_wallet/types.{WalletDatum}
use helpers.{mock_settings_input, test_settings_policy, test_settings_token_name}
use mandate/logic.{
  MandateState, MandateTerms, advance, fee_of, initial_state_valid, terms_valid,
  validate_withdraw,
}

// ---------------------------------------------------------------- fixtures

const own_hash = #"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

const other_hash = #"dddddddddddddddddddddddddddddddddddddddddddddddddddddddd"

const wallet_policy =
  #"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

const wallet_token = "wallet"

const usd_policy = #"cccccccccccccccccccccccccccccccccccccccccccccccccccccccc"

const fake_policy = #"eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"

const usd_name = "USDM"

const payer = #"01010101010101010101010101010101010101010101010101010101"

const merchant = #"02020202020202020202020202020202020202020202020202020202"

const treasury_key = #"03030303030303030303030303030303030303030303030303030303"

const attacker = #"04040404040404040404040404040404040404040404040404040404"

const tx_id =
  #"0000000000000000000000000000000000000000000000000000000000000000"

/// 10 USDM per pull, 1% fee, period 1000 ms, expiry at 100_000 ms.
fn terms() -> MandateTerms {
  MandateTerms {
    payer,
    merchant,
    merchant_address: from_verification_key(merchant),
    policy_id: usd_policy,
    asset_name: usd_name,
    amount: 10_000_000,
    period: 1_000,
    expires_at: 100_000,
    fee_bps: 100,
    treasury: from_verification_key(treasury_key),
  }
}

fn usd(n: Int) -> Assets {
  assets.from_asset(usd_policy, usd_name, n)
}

fn with_ada(value: Assets) -> Assets {
  assets.merge(assets.from_lovelace(5_000_000), value)
}

fn state(next_due: Int) -> Data {
  let d: Data = MandateState { next_due }
  d
}

fn wallet_output(value: Assets, spenders: Pairs<ByteArray, Data>) -> Output {
  Output {
    address: from_script(wallet_policy),
    value: assets.merge(value, assets.from_asset(wallet_policy, wallet_token, 1)),
    datum: InlineDatum(WalletDatum { spenders, depositors: [] }),
    reference_script: None,
  }
}

fn wallet_input(value: Assets, spenders: Pairs<ByteArray, Data>) -> Input {
  Input {
    output_reference: OutputReference { transaction_id: tx_id, output_index: 0 },
    output: wallet_output(value, spenders),
  }
}

fn pay(address: Address, value: Assets) -> Output {
  Output { address, value, datum: NoDatum, reference_script: None }
}

/// Wallet starts with 5 ADA + 50 USDM.
const start_usd = 50_000_000

/// A well-formed merchant pull at [1500, 1800] with next_due 1000.
fn good_pull() -> Transaction {
  let t = terms()
  let fee = fee_of(t)
  Transaction {
    ..placeholder,
    inputs: [wallet_input(with_ada(usd(start_usd)), [Pair(own_hash, state(1000))])],
    reference_inputs: [mock_settings_input(False)],
    outputs: [
      wallet_output(
        with_ada(usd(start_usd - t.amount - fee)),
        [Pair(own_hash, state(2000))],
      ),
      pay(t.merchant_address, usd(t.amount)),
      pay(t.treasury, usd(fee)),
    ],
    extra_signatories: [merchant],
    validity_range: interval.between(1500, 1800),
  }
}

fn run_with(tx: Transaction, t: MandateTerms) -> Bool {
  validate_withdraw(
    tx,
    Script(wallet_policy),
    wallet_token,
    own_hash,
    t,
    test_settings_policy,
    test_settings_token_name,
  )
}

fn run(tx: Transaction) -> Bool {
  run_with(tx, terms())
}

/// Replace the outputs of `good_pull`, keeping everything else.
fn with_outputs(outputs: List<Output>) -> Transaction {
  Transaction { ..good_pull(), outputs: outputs }
}

// ---------------------------------------------------------------- happy path

test merchant_pull_succeeds() {
  run(good_pull())
}

test fee_is_one_percent() {
  fee_of(terms()) == 100_000
}

test advance_next_period() {
  advance(1000, 1500, 1000) == 2000
}

test advance_skips_arrears() {
  // Pull 4.5 periods late: next due is the next boundary, not 2000.
  advance(1000, 5500, 1000) == 6000
}

test late_pull_only_takes_one_period() {
  let t = terms()
  let fee = fee_of(t)
  run(
    Transaction {
      ..good_pull(),
      validity_range: interval.between(5500, 5800),
      outputs: [
        wallet_output(
          with_ada(usd(start_usd - t.amount - fee)),
          [Pair(own_hash, state(6000))],
        ),
        pay(t.merchant_address, usd(t.amount)),
        pay(t.treasury, usd(fee)),
      ],
    },
  )
}

// ---------------------------------------------------------------- timing

test fail_pull_before_due() fail {
  run(Transaction { ..good_pull(), validity_range: interval.between(900, 1200) })
}

test fail_second_pull_same_period() fail {
  // After the first pull next_due is 2000; a pull at 1900 is early.
  let t = terms()
  let fee = fee_of(t)
  run(
    Transaction {
      ..good_pull(),
      inputs: [wallet_input(with_ada(usd(start_usd)), [Pair(own_hash, state(2000))])],
      validity_range: interval.between(1900, 1950),
      outputs: [
        wallet_output(
          with_ada(usd(start_usd - t.amount - fee)),
          [Pair(own_hash, state(3000))],
        ),
        pay(t.merchant_address, usd(t.amount)),
        pay(t.treasury, usd(fee)),
      ],
    },
  )
}

test fail_state_not_advanced() fail {
  // Merchant keeps next_due at 1000 to pull again immediately.
  let t = terms()
  let fee = fee_of(t)
  run(
    with_outputs(
      [
        wallet_output(
          with_ada(usd(start_usd - t.amount - fee)),
          [Pair(own_hash, state(1000))],
        ),
        pay(t.merchant_address, usd(t.amount)),
        pay(t.treasury, usd(fee)),
      ],
    ),
  )
}

test fail_pull_after_expiry() fail {
  run(
    Transaction {
      ..good_pull(),
      validity_range: interval.between(99_900, 100_100),
    },
  )
}

test fail_open_ended_validity() fail {
  run(Transaction { ..good_pull(), validity_range: interval.after(1500) })
}

// ---------------------------------------------------------------- value

test fail_pull_too_much() fail {
  let t = terms()
  let fee = fee_of(t)
  run(
    with_outputs(
      [
        wallet_output(
          with_ada(usd(start_usd - 2 * t.amount - fee)),
          [Pair(own_hash, state(2000))],
        ),
        pay(t.merchant_address, usd(2 * t.amount)),
        pay(t.treasury, usd(fee)),
      ],
    ),
  )
}

test fail_pull_also_takes_ada() fail {
  let t = terms()
  let fee = fee_of(t)
  run(
    with_outputs(
      [
        wallet_output(
          assets.merge(assets.from_lovelace(2_000_000), usd(start_usd - t.amount - fee)),
          [Pair(own_hash, state(2000))],
        ),
        pay(
          t.merchant_address,
          assets.merge(assets.from_lovelace(3_000_000), usd(t.amount)),
        ),
        pay(t.treasury, usd(fee)),
      ],
    ),
  )
}

test fail_pull_takes_other_token() fail {
  // Wallet also holds a token with the same name under another policy.
  let t = terms()
  let fee = fee_of(t)
  let fake = assets.from_asset(fake_policy, usd_name, 5)
  run(
    Transaction {
      ..good_pull(),
      inputs: [
        wallet_input(
          with_ada(assets.merge(usd(start_usd), fake)),
          [Pair(own_hash, state(1000))],
        ),
      ],
      outputs: [
        wallet_output(
          with_ada(usd(start_usd - t.amount - fee)),
          [Pair(own_hash, state(2000))],
        ),
        pay(t.merchant_address, assets.merge(usd(t.amount), fake)),
        pay(t.treasury, usd(fee)),
      ],
    },
  )
}

test fail_paid_to_wrong_address() fail {
  let t = terms()
  let fee = fee_of(t)
  run(
    with_outputs(
      [
        wallet_output(
          with_ada(usd(start_usd - t.amount - fee)),
          [Pair(own_hash, state(2000))],
        ),
        pay(from_verification_key(attacker), usd(t.amount)),
        pay(t.treasury, usd(fee)),
      ],
    ),
  )
}

test fail_fee_skipped() fail {
  // Fee stays in the wallet's outflow but goes to the merchant instead.
  let t = terms()
  let fee = fee_of(t)
  run(
    with_outputs(
      [
        wallet_output(
          with_ada(usd(start_usd - t.amount - fee)),
          [Pair(own_hash, state(2000))],
        ),
        pay(t.merchant_address, usd(t.amount + fee)),
      ],
    ),
  )
}

// ---------------------------------------------------------------- authority

test fail_unsigned_pull() fail {
  // Nobody signs; the state change must be rejected.
  run(Transaction { ..good_pull(), extra_signatories: [] })
}

test fail_attacker_signs() fail {
  run(Transaction { ..good_pull(), extra_signatories: [attacker] })
}

test other_mandate_pulling_keeps_our_state() {
  // Another merchant pulls; our state is untouched, so we approve.
  let t = terms()
  run(
    Transaction {
      ..good_pull(),
      inputs: [
        wallet_input(
          with_ada(usd(start_usd)),
          [Pair(own_hash, state(1000)), Pair(other_hash, state(1000))],
        ),
      ],
      outputs: [
        wallet_output(
          with_ada(usd(start_usd - t.amount)),
          [Pair(own_hash, state(1000)), Pair(other_hash, state(2000))],
        ),
      ],
      extra_signatories: [attacker],
    },
  )
}

test fail_other_mandate_cannot_touch_our_state() fail {
  run(
    Transaction {
      ..good_pull(),
      inputs: [
        wallet_input(
          with_ada(usd(start_usd)),
          [Pair(own_hash, state(5000)), Pair(other_hash, state(1000))],
        ),
      ],
      outputs: [
        wallet_output(
          with_ada(usd(start_usd)),
          [Pair(own_hash, state(0)), Pair(other_hash, state(1000))],
        ),
      ],
      extra_signatories: [attacker],
    },
  )
}

test fail_pull_when_paused() fail {
  run(Transaction { ..good_pull(), reference_inputs: [mock_settings_input(True)] })
}

test fail_pull_without_settings() fail {
  run(Transaction { ..good_pull(), reference_inputs: [] })
}

// ---------------------------------------------------------------- payer

test payer_can_withdraw_everything() {
  run(
    Transaction {
      ..placeholder,
      inputs: [wallet_input(with_ada(usd(start_usd)), [Pair(own_hash, state(1000))])],
      outputs: [pay(from_verification_key(payer), with_ada(usd(start_usd)))],
      extra_signatories: [payer],
    },
  )
}

test payer_not_blocked_when_paused_or_settings_gone() {
  // No Settings reference input and no validity range: still approved.
  run(
    Transaction {
      ..placeholder,
      inputs: [wallet_input(with_ada(usd(start_usd)), [Pair(own_hash, state(1000))])],
      outputs: [pay(from_verification_key(payer), usd(start_usd))],
      extra_signatories: [payer],
    },
  )
}

// ---------------------------------------------------------------- terms

test terms_default_valid() {
  terms_valid(terms())
}

test fail_terms_fee_above_cap() fail {
  run_with(good_pull(), MandateTerms { ..terms(), fee_bps: 1_001 })
}

test terms_reject_zero_amount() {
  !terms_valid(MandateTerms { ..terms(), amount: 0 })
}

test terms_reject_merchant_is_treasury() {
  !terms_valid(
    MandateTerms { ..terms(), treasury: from_verification_key(merchant) },
  )
}

test initial_state_must_be_before_expiry() {
  initial_state_valid(terms(), state(1000)) && !initial_state_valid(
    terms(),
    state(100_000),
  ) && !initial_state_valid(terms(), state(0))
}
