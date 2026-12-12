import {
  type Asset,
  applyParamsToScript,
  type BuiltTx,
  type Data,
  deserializeAddress,
  deserializeDatum,
  guard,
  networkConfig,
  type NetworkInput,
  output,
  type PartEntry,
  type PlutusScript,
  referenceInput,
  resolveNativeScriptHash,
  resolveScriptHash,
  spend,
  stringToHex,
  toMeshUtxo,
  TxBuilder,
  type TxWallet,
  type UTxO,
  validity,
  mConStr0,
  mint,
  type NativeScript,
} from "@meshsdk/core";
import {
  addressToData,
  authorizationParts,
  credentialToData,
  registerWithdrawalScript,
  walletMintRedeemer,
  walletSpendParts,
  deregisterWithdrawalScript,
  invokeWithdrawalScript,
  launchParts,
  SETTINGS_TOKEN_NAME,
  settingsScript,
  settingsScriptAddress,
  smartWalletScript,
  smartWalletScriptAddress,
  walletConfigToData,
  walletDatumToData,
  walletDepositParts,
  walletMintParts,
  walletSpendRedeemer,
  walletCloseParts,
  type WalletDatum,
  type WalletParams,
} from "@contracts-library/meshjs";

import {
  bundledBlueprint,
  findSettingsUtxo,
  findValidator,
  type GiftCardProvider,
  LANGUAGE_VERSION,
  type SettingsRef,
} from "./contract.js";

// Mandate: on-chain direct debit on top of the contracts-library smart wallet.
//
// A payer's smart wallet (compiled in @contracts-library/meshjs) holds a
// stablecoin. Its M-of-N floor is `[payer, merchant]`, threshold 1, read from
// a wallet Settings UTxO. Our `mandate` withdraw-0 script (bundled from
// ../blueprint/plutus.json) runs on every spend and lets the merchant pull a
// fixed amount once per period; the payer can always withdraw or revoke.
// See ../../spec/mandate.md.
//
// Like ./contract.ts, this module has no Node-only dependencies.

/** Asset name (hex) of every Mandate wallet NFT. */
export const WALLET_TOKEN_NAME = stringToHex("mandate");

/**
 * How long a pull stays valid. Like the Settings propose TTL, it must stay
 * within the node's time-conversion horizon (short on a devnet).
 */
export const PULL_TTL_MS = 180_000;

/** Max protocol fee, mirrors `max_fee_bps` on-chain. */
export const MAX_FEE_BPS = 1_000;

/** Immutable terms of a mandate (the `MandateTerms` script parameter). */
export type MandateTerms = {
  /** Payer payment key hash (hex). */
  payer: string;
  /** Merchant payment key hash (hex). */
  merchant: string;
  /** Bech32 address each pull pays. */
  merchantAddress: string;
  /** Pulled asset. */
  policyId: string;
  /** Hex asset name. */
  assetName: string;
  /** Amount per pull, smallest unit. */
  amount: bigint;
  /** Billing period, ms. */
  period: number;
  /** No pull after this time, POSIX ms. */
  expiresAt: number;
  /** Protocol fee in basis points (max 1000). */
  feeBps: number;
  /** Bech32 address the fee is paid to. */
  treasuryAddress: string;
};

/** Everything needed to re-derive a mandate wallet's scripts. Persist it. */
export type MandateDeployment = {
  /** Seed of the wallet's Settings UTxO (holds the signer set). */
  walletSettingsSeed: { txHash: string; outputIndex: number };
  /** Seed of the wallet NFT. */
  walletSeed: { txHash: string; outputIndex: number };
  terms: MandateTerms;
  /** Protocol Settings (pause switch) the mandate reads on merchant pulls. */
  protocolSettings: SettingsRef;
};

// ------------------------------------------------------------ pure helpers

/** Protocol fee for one pull, rounded down (mirrors `fee_of`). */
export function feeOf(terms: MandateTerms): bigint {
  return (terms.amount * BigInt(terms.feeBps)) / 10_000n;
}

/** Next due date after a pull at `time` (mirrors `advance`). */
export function advance(nextDue: number, time: number, period: number): number {
  return nextDue + (Math.floor((time - nextDue) / period) + 1) * period;
}

/** The same validity checks the on-chain `terms_valid` enforces. */
export function validateTerms(terms: MandateTerms): void {
  if (terms.amount <= 0n) throw new Error("amount must be positive");
  if (terms.period <= 0) throw new Error("period must be positive");
  if (terms.feeBps < 0 || terms.feeBps > MAX_FEE_BPS) {
    throw new Error(`feeBps must be between 0 and ${MAX_FEE_BPS}`);
  }
  if (terms.payer === terms.merchant) throw new Error("payer and merchant must differ");
  if (terms.merchantAddress === terms.treasuryAddress) {
    throw new Error("merchant and treasury addresses must differ");
  }
}

export function mandateTermsToData(t: MandateTerms): Data {
  return mConStr0([
    t.payer,
    t.merchant,
    addressToData(t.merchantAddress),
    t.policyId,
    t.assetName,
    t.amount,
    t.period,
    t.expiresAt,
    t.feeBps,
    addressToData(t.treasuryAddress),
  ]);
}

export function mandateStateToData(nextDue: number): Data {
  return mConStr0([nextDue]);
}

/** Payment key hash of a bech32 address. */
export function keyHashOf(address: string): string {
  const { pubKeyHash } = deserializeAddress(address);
  if (!pubKeyHash) throw new Error(`${address} has no payment key`);
  return pubKeyHash;
}

// ------------------------------------------------------------ scripts

/** The wallet's Settings script (holds `WalletConfig`), owned by the payer. */
export function walletSettingsScript(d: MandateDeployment): PlutusScript {
  const auth = { kind: "key", hash: d.terms.payer } as const;
  return settingsScript({
    seedUtxo: d.walletSettingsSeed,
    proposeAuth: auth,
    applyAuth: auth,
    applyDelay: 0,
    settingsTokenName: SETTINGS_TOKEN_NAME,
  });
}

export function walletParams(d: MandateDeployment): WalletParams {
  const settings = walletSettingsScript(d);
  return {
    seedUtxo: d.walletSeed,
    settingsPolicy: resolveScriptHash(settings.code, settings.version),
    settingsTokenName: SETTINGS_TOKEN_NAME,
    walletTokenName: WALLET_TOKEN_NAME,
    admin: { kind: "key", hash: d.terms.payer },
  };
}

/** The `mandate` withdraw-0 script, parameterised for this wallet and terms. */
export function mandateScript(d: MandateDeployment): PlutusScript {
  if (bundledBlueprint === null) {
    throw new Error("No blueprint bundled: run the on-chain `just build` first.");
  }
  const wallet = smartWalletScript(walletParams(d));
  const code = applyParamsToScript(
    findValidator(bundledBlueprint, "mandate.withdraw"),
    [
      credentialToData({
        kind: "script",
        hash: resolveScriptHash(wallet.code, wallet.version),
      }),
      WALLET_TOKEN_NAME,
      mandateTermsToData(d.terms),
      d.protocolSettings.policyId,
      d.protocolSettings.tokenName,
    ],
    "Mesh",
  );
  return { code, version: LANGUAGE_VERSION };
}

/** Derived identifiers, safe to compute on a frontend. */
export function mandateInfo(d: MandateDeployment, networkId: 0 | 1) {
  const wallet = smartWalletScript(walletParams(d));
  const walletHash = resolveScriptHash(wallet.code, wallet.version);
  const mandate = mandateScript(d);
  const settings = walletSettingsScript(d);
  return {
    walletScript: wallet,
    walletAddress: smartWalletScriptAddress(wallet, networkId),
    walletNftUnit: walletHash + WALLET_TOKEN_NAME,
    mandateScript: mandate,
    mandateHash: resolveScriptHash(mandate.code, mandate.version),
    walletSettingsAddress: settingsScriptAddress(settings, networkId),
    walletSettingsPolicy: resolveScriptHash(settings.code, settings.version),
  };
}

// ------------------------------------------------------------ datum reading

type PlutusJson = {
  constructor?: number | bigint;
  fields?: PlutusJson[];
  int?: number | bigint;
  bytes?: string;
  map?: { k: PlutusJson; v: PlutusJson }[];
  list?: PlutusJson[];
};

/** The mandate's `next_due` from a wallet UTxO, or null if it isn't attached. */
export function readNextDue(walletUtxo: UTxO, mandateHash: string): number | null {
  const raw = walletUtxo.output.plutusData;
  if (raw === undefined) return null;
  const json = deserializeDatum<PlutusJson>(raw);
  const spenders = json.fields?.[0];
  const entries =
    spenders?.map?.map((e) => [e.k, e.v] as const) ??
    spenders?.list?.map((e) => [e.fields?.[0], e.fields?.[1]] as const) ??
    [];
  for (const [k, v] of entries) {
    if (k?.bytes === mandateHash) {
      const due = v?.fields?.[0]?.int;
      return due === undefined ? null : Number(due);
    }
  }
  return null;
}

/** Subtract `minus` from an asset list (by unit). Throws if it goes negative. */
function subtract(base: Asset[], minus: Asset[]): Asset[] {
  const result = base.map((a) => ({ ...a }));
  for (const m of minus) {
    const existing = result.find((x) => x.unit === m.unit);
    const left = BigInt(existing?.quantity ?? "0") - BigInt(m.quantity);
    if (existing === undefined || left < 0n) {
      throw new Error(`Wallet does not hold enough ${m.unit}`);
    }
    existing.quantity = left.toString();
  }
  return result.filter((a) => a.unit === "lovelace" || BigInt(a.quantity) > 0n);
}

// ------------------------------------------------------------ parts

/** Launch the wallet Settings UTxO: members `[payer, merchant]`, threshold 1. */
export function walletSettingsLaunchParts(
  d: MandateDeployment,
  seedUtxo: UTxO,
  networkId: 0 | 1,
): PartEntry[] {
  return launchParts({
    script: walletSettingsScript(d),
    seedUtxo,
    datum: {
      current: walletConfigToData({
        members: [d.terms.payer, d.terms.merchant],
        threshold: 1,
      }),
      next: null,
      nextApply: null,
    },
    applyAuth: { kind: "key", hash: d.terms.payer },
    networkId,
  });
}

/** Mint the wallet NFT with the mandate attached (registers the script). */
export function createWalletParts(
  d: MandateDeployment,
  seedUtxo: UTxO,
  firstDue: number,
  networkId: 0 | 1,
): PartEntry[] {
  const info = mandateInfo(d, networkId);
  if (!(firstDue > 0 && firstDue < d.terms.expiresAt)) {
    throw new Error("firstDue must be positive and before expiresAt");
  }
  return walletMintParts({
    script: info.walletScript,
    walletTokenName: WALLET_TOKEN_NAME,
    seedUtxo,
    datum: {
      spenders: [{ scriptHash: info.mandateHash, data: mandateStateToData(firstDue) }],
      depositors: [],
    },
    admin: { kind: "key", hash: d.terms.payer },
    registerScripts: [info.mandateScript],
    networkId,
  });
}

/** Add funds to the wallet (no depositor scripts, so anyone may deposit). */
export function depositParts(
  d: MandateDeployment,
  walletUtxo: UTxO,
  deposit: Asset[],
  networkId: 0 | 1,
): PartEntry[] {
  const info = mandateInfo(d, networkId);
  const nextDue = readNextDue(walletUtxo, info.mandateHash);
  if (nextDue === null) throw new Error("Mandate is not attached to this wallet");
  return walletDepositParts({
    script: info.walletScript,
    walletUtxo,
    datum: currentDatum(info.mandateHash, nextDue),
    deposit,
  });
}

function currentDatum(mandateHash: string, nextDue: number): WalletDatum {
  return {
    spenders: [{ scriptHash: mandateHash, data: mandateStateToData(nextDue) }],
    depositors: [],
  };
}

/**
 * The merchant's pull: `amount` to the merchant, `fee` to the treasury,
 * `next_due` advanced. `validFrom` must be slot-aligned (use the chain's
 * latest block time) and at or after the current due date.
 */
export function pullParts(input: {
  deployment: MandateDeployment;
  walletUtxo: UTxO;
  walletSettingsUtxo: UTxO;
  protocolSettingsUtxo: UTxO;
  validFrom: number;
  ttlMs?: number;
  networkId: 0 | 1;
}): PartEntry[] {
  const d = input.deployment;
  const t = d.terms;
  const info = mandateInfo(d, input.networkId);
  const nextDue = readNextDue(input.walletUtxo, info.mandateHash);
  if (nextDue === null) throw new Error("Mandate is not attached (revoked?)");
  if (input.validFrom < nextDue) {
    throw new Error(`Not due yet: next pull allowed from ${new Date(nextDue).toISOString()}`);
  }
  const validUntil = Math.min(input.validFrom + (input.ttlMs ?? PULL_TTL_MS), t.expiresAt);
  if (validUntil <= input.validFrom) throw new Error("Mandate has expired");

  const unit = t.policyId + t.assetName;
  const fee = feeOf(t);
  const continuation = subtract(input.walletUtxo.output.amount, [
    { unit, quantity: (t.amount + fee).toString() },
  ]);
  const newDue = advance(nextDue, input.validFrom, t.period);

  return [
    guard.pubKey({ keyHash: t.merchant }),
    invokeWithdrawalScript(info.mandateScript),
    validity({ from: input.validFrom, until: validUntil }),
    spend.plutus({
      utxo: input.walletUtxo,
      script: info.walletScript,
      redeemer: { data: walletSpendRedeemer() },
    }),
    referenceInput({ utxo: input.walletSettingsUtxo }),
    referenceInput({ utxo: input.protocolSettingsUtxo }),
    output({ address: t.merchantAddress, value: { [unit]: t.amount } }),
    fee > 0n && output({ address: t.treasuryAddress, value: { [unit]: fee } }),
    output({
      address: input.walletUtxo.output.address,
      value: continuation,
      datum: { type: "inline", data: walletDatumToData(currentDatum(info.mandateHash, newDue)) },
    }),
  ];
}

/**
 * The payer revokes: close the wallet in ONE transaction. The wallet NFT is
 * burned, the mandate script is unregistered and every remaining fund returns
 * to the payer (the transaction's change).
 *
 * Revoke must not leave the wallet open. The wallet's signer floor is
 * `[payer, merchant]`, threshold 1, and only the mandate's rules hold the
 * merchant back; a wallet with the mandate detached could be emptied by the
 * merchant alone.
 */
export function revokeParts(
  d: MandateDeployment,
  walletUtxo: UTxO,
  networkId: 0 | 1,
): PartEntry[] {
  const info = mandateInfo(d, networkId);
  return walletCloseParts({
    script: info.walletScript,
    walletTokenName: WALLET_TOKEN_NAME,
    walletUtxo,
    admin: { kind: "key", hash: d.terms.payer },
    deregisterScripts: [info.mandateScript],
  });
}

/**
 * Subscribe in ONE transaction: launch the wallet Settings, mint the wallet
 * with the mandate attached (registering its script) and fund it with
 * `deposit` of the mandate asset. Needs two distinct seed UTxOs.
 */
export function subscribeParts(
  d: MandateDeployment,
  settingsSeed: UTxO,
  walletSeed: UTxO,
  firstDue: number,
  deposit: bigint,
  networkId: 0 | 1,
): PartEntry[] {
  const info = mandateInfo(d, networkId);
  if (!(firstDue > 0 && firstDue < d.terms.expiresAt)) {
    throw new Error("firstDue must be positive and before expiresAt");
  }
  const unit = d.terms.policyId + d.terms.assetName;
  const datum: WalletDatum = {
    spenders: [{ scriptHash: info.mandateHash, data: mandateStateToData(firstDue) }],
    depositors: [],
  };
  return [
    walletSettingsLaunchParts(d, settingsSeed, networkId),
    // Same parts as the library's walletMintParts, with the deposit in the
    // wallet output (the mint validator only requires the NFT to be there).
    authorizationParts({ kind: "key", hash: d.terms.payer }, undefined),
    registerWithdrawalScript(info.mandateScript),
    mint.plutus({
      script: info.walletScript,
      redeemer: { data: (tx) => walletMintRedeemer(tx.output("wallet")) },
      assets: { [WALLET_TOKEN_NAME]: 1n },
    }),
    spend.pubKey({ utxo: walletSeed }),
    output({
      label: "wallet",
      address: info.walletAddress,
      value: {
        lovelace: 2_000_000n,
        [info.walletNftUnit]: 1n,
        ...(deposit > 0n ? { [unit]: deposit } : {}),
      },
      datum: { type: "inline", data: walletDatumToData(datum) },
    }),
  ];
}

/** The payer takes `amount` of the mandate asset out of the wallet. */
export function withdrawParts(input: {
  deployment: MandateDeployment;
  walletUtxo: UTxO;
  walletSettingsUtxo: UTxO;
  payerAddress: string;
  amount: bigint;
  networkId: 0 | 1;
}): PartEntry[] {
  const d = input.deployment;
  const info = mandateInfo(d, input.networkId);
  const unit = d.terms.policyId + d.terms.assetName;
  const nextDue = readNextDue(input.walletUtxo, info.mandateHash);
  const attached = nextDue !== null;
  return walletSpendParts({
    script: info.walletScript,
    walletUtxo: input.walletUtxo,
    settingsUtxo: input.walletSettingsUtxo,
    datum: attached
      ? currentDatum(info.mandateHash, nextDue)
      : { spenders: [], depositors: [] },
    payoutAddress: input.payerAddress,
    payoutAmount: [{ unit, quantity: input.amount.toString() }],
    changeAmount: subtract(input.walletUtxo.output.amount, [
      { unit, quantity: input.amount.toString() },
    ]),
    signers: [d.terms.payer],
    spenderScripts: attached ? [info.mandateScript] : [],
  });
}

// ------------------------------------------------------------ sharing

/** A merchant's plan: what a payer subscribes to. */
export type Plan = {
  name: string;
  merchant: string;
  merchantAddress: string;
  policyId: string;
  assetName: string;
  amount: bigint;
  period: number;
  /** Number of periods before the mandate expires. */
  periods: number;
};

function toBase64Url(json: unknown): string {
  const text = JSON.stringify(json, (_, v) => (typeof v === "bigint" ? `${v}n` : v));
  const bytes = new TextEncoder().encode(text);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url<T>(code: string): T {
  const bin = atob(code.trim().replace(/-/g, "+").replace(/_/g, "/"));
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  const text = new TextDecoder().decode(bytes);
  return JSON.parse(text, (_, v) =>
    typeof v === "string" && /^-?\d+n$/.test(v) ? BigInt(v.slice(0, -1)) : v,
  ) as T;
}

export const encodePlan = (p: Plan): string => toBase64Url(p);
export const decodePlan = (code: string): Plan => fromBase64Url<Plan>(code);
/** The code a payer gives the merchant so it can find and pull the mandate. */
export const encodeDeployment = (d: MandateDeployment): string => toBase64Url(d);
export const decodeDeployment = (code: string): MandateDeployment =>
  fromBase64Url<MandateDeployment>(code);

// ------------------------------------------------------------ test stablecoin

/**
 * Test-only stablecoin: a native script with no conditions (`all []`), so
 * anyone can mint it. For preprod demos only; never use on mainnet.
 */
export const TEST_USD_SCRIPT: NativeScript = { type: "all", scripts: [] };
export const TEST_USD_NAME = stringToHex("tUSDM");
export const testUsdPolicy = (): string => resolveNativeScriptHash(TEST_USD_SCRIPT);

export function mintTestUsdParts(to: string, amount: bigint): PartEntry[] {
  const unit = testUsdPolicy() + TEST_USD_NAME;
  return [
    mint.native({ script: TEST_USD_SCRIPT, assets: { [TEST_USD_NAME]: amount } }),
    output({ address: to, value: { [unit]: amount } }),
  ];
}

// ------------------------------------------------------------ chain-facing class

export type MandateInput = {
  provider: GiftCardProvider;
  network: NetworkInput;
  /** Signs and pays: the payer for create/deposit/revoke, the merchant for pulls. */
  wallet: TxWallet;
};

/** Read the chain and build Mandate transactions. Returns UNSIGNED BuiltTx. */
export class MandateClient {
  private readonly input: MandateInput;
  private readonly builder: TxBuilder;
  readonly networkId: 0 | 1;

  constructor(input: MandateInput) {
    this.input = input;
    this.builder = new TxBuilder({ network: input.network, provider: input.provider });
    this.networkId = networkConfig(input.network).networkId === 1 ? 1 : 0;
  }

  private async seeds(count: number): Promise<UTxO[]> {
    const { utxos } = await this.builder.readPayer(this.input.wallet);
    if (utxos.length < count) {
      throw new Error(`Wallet needs at least ${count} UTxOs (has ${utxos.length})`);
    }
    return utxos.slice(0, count).map((u) => toMeshUtxo(u));
  }

  /**
   * Payer step 1: launch the wallet Settings. Returns the tx and the
   * deployment (with a placeholder wallet seed, fixed by `createWallet`).
   */
  async launchWalletSettings(
    terms: MandateTerms,
    protocolSettings: SettingsRef,
  ): Promise<{ built: BuiltTx; deployment: MandateDeployment }> {
    validateTerms(terms);
    const [seed] = await this.seeds(1);
    const deployment: MandateDeployment = {
      walletSettingsSeed: { txHash: seed.input.txHash, outputIndex: seed.input.outputIndex },
      walletSeed: { txHash: seed.input.txHash, outputIndex: seed.input.outputIndex },
      terms,
      protocolSettings,
    };
    const built = await this.builder.build(
      walletSettingsLaunchParts(deployment, seed, this.networkId),
      { payer: this.input.wallet },
    );
    return { built, deployment };
  }

  /** Payer step 2: mint the wallet with the mandate attached. */
  async createWallet(
    deployment: MandateDeployment,
    firstDue: number,
  ): Promise<{ built: BuiltTx; deployment: MandateDeployment }> {
    const [seed] = await this.seeds(1);
    const d: MandateDeployment = {
      ...deployment,
      walletSeed: { txHash: seed.input.txHash, outputIndex: seed.input.outputIndex },
    };
    const built = await this.builder.build(createWalletParts(d, seed, firstDue, this.networkId), {
      payer: this.input.wallet,
    });
    return { built, deployment: d };
  }

  /** The wallet UTxO (the one holding the wallet NFT). */
  async walletUtxo(d: MandateDeployment): Promise<UTxO | undefined> {
    const info = mandateInfo(d, this.networkId);
    const utxos = await this.input.provider.fetchAddressUTxOs(
      info.walletAddress,
      info.walletNftUnit,
    );
    return utxos[0];
  }

  private async requireWallet(d: MandateDeployment): Promise<UTxO> {
    const utxo = await this.walletUtxo(d);
    if (utxo === undefined) throw new Error("Mandate wallet not found on chain");
    return utxo;
  }

  /** Current `next_due`, or null once revoked. */
  async nextDue(d: MandateDeployment): Promise<number | null> {
    return readNextDue(await this.requireWallet(d), mandateInfo(d, this.networkId).mandateHash);
  }

  async deposit(d: MandateDeployment, amount: bigint): Promise<BuiltTx> {
    const unit = d.terms.policyId + d.terms.assetName;
    return this.builder.build(
      depositParts(d, await this.requireWallet(d), [{ unit, quantity: amount.toString() }], this.networkId),
      { payer: this.input.wallet },
    );
  }

  /** Merchant: pull one period's payment. `now` defaults to the chain tip. */
  async pull(d: MandateDeployment, now?: number): Promise<BuiltTx> {
    const info = mandateInfo(d, this.networkId);
    const walletSettingsUtxo = await findSettingsUtxo(this.input.provider, {
      policyId: info.walletSettingsPolicy,
      tokenName: SETTINGS_TOKEN_NAME,
      address: info.walletSettingsAddress,
    });
    if (walletSettingsUtxo === undefined) throw new Error("Wallet Settings not found");
    const protocolSettingsUtxo = await findSettingsUtxo(this.input.provider, d.protocolSettings);
    if (protocolSettingsUtxo === undefined) throw new Error("Protocol Settings not found");
    const validFrom = now ?? (await chainTip(this.input.provider));
    return this.builder.build(
      pullParts({
        deployment: d,
        walletUtxo: await this.requireWallet(d),
        walletSettingsUtxo,
        protocolSettingsUtxo,
        validFrom,
        networkId: this.networkId,
      }),
      { payer: this.input.wallet },
    );
  }

  /**
   * Payer: subscribe to a plan in one transaction (wallet Settings + wallet +
   * mandate + first deposit). The first pull is due immediately.
   */
  async subscribe(input: {
    plan: Plan;
    payerAddress: string;
    treasuryAddress: string;
    feeBps: number;
    protocolSettings: SettingsRef;
    deposit: bigint;
    now: number;
  }): Promise<{ built: BuiltTx; deployment: MandateDeployment }> {
    const { plan } = input;
    const terms: MandateTerms = {
      payer: keyHashOf(input.payerAddress),
      merchant: plan.merchant,
      merchantAddress: plan.merchantAddress,
      policyId: plan.policyId,
      assetName: plan.assetName,
      amount: plan.amount,
      period: plan.period,
      expiresAt: input.now + plan.period * plan.periods,
      feeBps: input.feeBps,
      treasuryAddress: input.treasuryAddress,
    };
    validateTerms(terms);
    const [settingsSeed, walletSeed] = await this.seeds(2);
    const ref = (u: UTxO) => ({ txHash: u.input.txHash, outputIndex: u.input.outputIndex });
    const deployment: MandateDeployment = {
      walletSettingsSeed: ref(settingsSeed),
      walletSeed: ref(walletSeed),
      terms,
      protocolSettings: input.protocolSettings,
    };
    const built = await this.builder.build(
      subscribeParts(
        deployment,
        settingsSeed,
        walletSeed,
        input.now - 60_000,
        input.deposit,
        this.networkId,
      ),
      { payer: this.input.wallet },
    );
    return { built, deployment };
  }

  /** Payer: take `amount` back from the wallet (works before or after revoke). */
  async withdraw(d: MandateDeployment, payerAddress: string, amount: bigint): Promise<BuiltTx> {
    const info = mandateInfo(d, this.networkId);
    const walletSettingsUtxo = await findSettingsUtxo(this.input.provider, {
      policyId: info.walletSettingsPolicy,
      tokenName: SETTINGS_TOKEN_NAME,
      address: info.walletSettingsAddress,
    });
    if (walletSettingsUtxo === undefined) throw new Error("Wallet Settings not found");
    return this.builder.build(
      withdrawParts({
        deployment: d,
        walletUtxo: await this.requireWallet(d),
        walletSettingsUtxo,
        payerAddress,
        amount,
        networkId: this.networkId,
      }),
      { payer: this.input.wallet },
    );
  }

  /** Balance of the mandate asset in the wallet. */
  async balance(d: MandateDeployment): Promise<bigint> {
    const utxo = await this.walletUtxo(d);
    const unit = d.terms.policyId + d.terms.assetName;
    return BigInt(utxo?.output.amount.find((a) => a.unit === unit)?.quantity ?? "0");
  }

  /** Mint test stablecoin to `to` (preprod/devnet demos only). */
  async mintTestUsd(to: string, amount: bigint): Promise<BuiltTx> {
    return this.builder.build(mintTestUsdParts(to, amount), { payer: this.input.wallet });
  }

  /** Payer: revoke the mandate. Closes the wallet and refunds every remaining fund to the payer. */
  async revoke(d: MandateDeployment): Promise<BuiltTx> {
    return this.builder.build(revokeParts(d, await this.requireWallet(d), this.networkId), {
      payer: this.input.wallet,
    });
  }
}

/** Latest block time (POSIX ms): slot-aligned and never ahead of the node. */
export async function chainTip(fetcher: GiftCardProvider): Promise<number> {
  const block = await fetcher.get("blocks/latest");
  return Number(block.time) * 1000;
}
