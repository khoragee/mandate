//// Mandate spender script: a delegated withdraw-0 script for the
//// contracts-library smart wallet. See `lib/mandate/logic.ak`.

use cardano/address.{Credential, Script}
use cardano/assets.{AssetName, PolicyId}
use cardano/certificate.{Certificate}
use cardano/transaction.{Transaction}
use contracts_library/smart_wallet/withdrawal
use mandate/logic.{
  MandateTerms, initial_state_valid, terms_valid, validate_withdraw,
}

validator mandate(
  wallet: Credential,
  wallet_token_name: AssetName,
  terms: MandateTerms,
  settings_policy: PolicyId,
  settings_token_name: AssetName,
) {
  /// Registering the script's stake credential: only with valid terms and a
  /// valid initial state in the wallet datum.
  publish(_redeemer: Data, certificate: Certificate, self: Transaction) {
    withdrawal.reference_publish(
      certificate,
      self,
      wallet,
      wallet_token_name,
      withdrawal.Spender,
      fn(d) { terms_valid(terms) && initial_state_valid(terms, d) },
    )
  }

  withdraw(_redeemer: Data, account: Credential, self: Transaction) {
    expect Script(own_hash) = account
    validate_withdraw(
      self,
      wallet,
      wallet_token_name,
      own_hash,
      terms,
      settings_policy,
      settings_token_name,
    )
  }

  else(_) {
    fail
  }
}
