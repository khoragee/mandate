// Reproducible proof that the chain, not the app, enforces a mandate.
//
// A fresh demo subscription is created, then the merchant:
//   1. tries to pull 20 tUSDM when the mandate allows 10  -> must be REJECTED
//   2. pulls the agreed 10 tUSDM through the normal path   -> must be ACCEPTED
//   3. tries to pull again in the same period              -> must be REJECTED
// and the payer revokes and withdraws what is left.
//
// The two cheating pulls are built by hand: the app's off-chain checks are
// skipped and no local script evaluation runs (execution units are set
// explicitly), so the node itself runs the validator and decides.
//
// Needs the protocol Settings from `just -f off-chain/Justfile deploy`
// (deployments/<network>.json). Writes deployments/<network>-rejected-pulls.json
// and prints the tx hashes. Run: `just -f off-chain/Justfile demo-rejected`.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { walletDatumToData, walletSpendRedeemer, SETTINGS_TOKEN_NAME } from "@contracts-library/meshjs";
import {
  type BuiltTx,
  guard,
  mConStr0,
  MeshWallet,
  output,
  referenceInput,
  spend,
  TxBuilder,
  type UTxO,
  validity,
  withdrawal,
} from "@meshsdk/core";

import { findSettingsUtxo } from "./contract.js";
import {
  advance,
  chainTip,
  feeOf,
  keyHashOf,
  MandateClient,
  type MandateDeployment,
  mandateInfo,
  mandateStateToData,
  mintTestUsdParts,
  type Plan,
  readNextDue,
  TEST_USD_NAME,
  testUsdPolicy,
} from "./mandate.js";
import { createWalletFromEnv, loadEnv, resolveNetwork, topupOnDevnet, waitForTx } from "./node.js";
import { launchSettings, settingsRefFor, type SettingsDeployment } from "./settings.js";

const here = dirname(fileURLToPath(import.meta.url));
const FEE_BPS = 100;
const AMOUNT = 10_000_000n;
const DEPOSIT = 30_000_000n;

type Attempt = {
  step: string;
  expected: "ACCEPTED" | "REJECTED";
  result: "ACCEPTED" | "REJECTED";
  txHash: string;
  onChain: boolean;
  reason?: string;
};

const log = (step: string, detail = "") => console.log(`▶ ${step}${detail ? ` · ${detail}` : ""}`);

/** The node's own words, shortened: the Plutus failure if there is one. */
function reasonOf(e: unknown): string {
  const err = e as { message?: string; details?: unknown; cause?: unknown };
  const text = [err.message ?? String(e), JSON.stringify(err.details ?? null), String(err.cause ?? "")]
    .join(" ")
    .replace(/\\+/g, "");
  if (/PlutusFailure|script failed|ScriptFailure/i.test(text)) {
    return "ledger: PlutusFailure, the PlutusV3 script failed (ConwayUtxowFailure)";
  }
  return text.slice(0, 300);
}

/**
 * A pull built by hand: any amount, any validity start, the state advanced as
 * an honest pull would. None of pullParts' off-chain checks run here.
 */
function cheatParts(
  d: MandateDeployment,
  networkId: 0 | 1,
  walletUtxo: UTxO,
  walletSettingsUtxo: UTxO,
  protocolSettingsUtxo: UTxO,
  validFrom: number,
  take: bigint,
  budget: { spend: { mem: number; steps: number }; withdraw: { mem: number; steps: number } },
) {
  const t = d.terms;
  const info = mandateInfo(d, networkId);
  const nextDue = readNextDue(walletUtxo, info.mandateHash);
  if (nextDue === null) throw new Error("Mandate is not attached");
  const unit = t.policyId + t.assetName;
  const fee = feeOf(t);
  const left = walletUtxo.output.amount.map((a) =>
    a.unit === unit ? { ...a, quantity: (BigInt(a.quantity) - take - fee).toString() } : a,
  );
  const newDue = advance(nextDue, Math.max(validFrom, nextDue), t.period);
  return [
    guard.pubKey({ keyHash: t.merchant }),
    withdrawal.plutus({
      script: info.mandateScript,
      redeemer: { data: mConStr0([]), exUnits: budget.withdraw },
      amount: 0n,
    }),
    validity({ from: validFrom, until: Math.min(validFrom + 180_000, t.expiresAt) }),
    spend.plutus({
      utxo: walletUtxo,
      script: info.walletScript,
      redeemer: { data: walletSpendRedeemer(), exUnits: budget.spend },
    }),
    referenceInput({ utxo: walletSettingsUtxo }),
    referenceInput({ utxo: protocolSettingsUtxo }),
    output({ address: t.merchantAddress, value: { [unit]: take } }),
    fee > 0n && output({ address: t.treasuryAddress, value: { [unit]: fee } }),
    output({
      address: walletUtxo.output.address,
      value: left,
      datum: {
        type: "inline",
        data: walletDatumToData({
          spenders: [{ scriptHash: info.mandateHash, data: mandateStateToData(newDue) }],
          depositors: [],
        }),
      },
    }),
  ];
}

async function main() {
  const env = loadEnv();
  if (!env.ok) {
    console.error(`Missing: ${env.missing.join(", ")}\nSee off-chain/.env.example.`);
    process.exit(1);
  }
  const { wallet: payer, provider } = await createWalletFromEnv(env.env);
  const network = await resolveNetwork(env.env, provider);
  const networkId = env.env.networkId as 0 | 1;
  const networkName = env.env.provider.kind === "yaci" ? "devnet" : env.env.network;
  const explorer = networkName === "preprod" ? "https://preprod.cardanoscan.io/transaction/" : "";
  const deploymentPath = resolve(here, "..", "..", "deployments", `${networkName}.json`);
  const outPath = resolve(here, "..", "..", "deployments", `${networkName}-rejected-pulls.json`);

  const merchant = new MeshWallet({
    networkId: env.env.networkId,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words: env.env.mnemonic },
    accountIndex: 1,
  });
  await merchant.init();
  const payerAddress = await payer.getChangeAddress();
  const merchantAddress = await merchant.getChangeAddress();
  log("Payer / treasury", payerAddress);
  log("Merchant", merchantAddress);

  if (await topupOnDevnet(provider, payerAddress, "10")) {
    await topupOnDevnet(provider, payerAddress, "10000");
    await topupOnDevnet(provider, payerAddress, "10000");
    await new Promise((r) => setTimeout(r, 3000));
  }

  const submit = async (label: string, built: BuiltTx): Promise<string> => {
    await built.sign();
    await built.submit();
    log(label, built.txHash);
    await waitForTx(provider, built.txHash);
    return built.txHash;
  };

  // Protocol Settings: the deployed one; on a devnet, launch one if needed.
  const deployed = existsSync(deploymentPath)
    ? (JSON.parse(readFileSync(deploymentPath, "utf-8")) as { protocolSettingsDeployment: SettingsDeployment })
    : null;
  let settingsDeployment = deployed?.protocolSettingsDeployment;
  if (
    settingsDeployment === undefined ||
    (await findSettingsUtxo(provider, settingsRefFor(settingsDeployment, networkId))) === undefined
  ) {
    if (networkName !== "devnet") {
      console.error(`No live protocol Settings in ${deploymentPath}. Run \`just -f off-chain/Justfile deploy\` first.`);
      process.exit(1);
    }
    const launch = await launchSettings({ provider, wallet: payer, network, applyDelay: 0 });
    await submit("Protocol Settings launched", launch.built);
    settingsDeployment = launch.deployment;
  }
  const protocolSettings = settingsRefFor(settingsDeployment, networkId);

  // Fresh tUSDM for the payer, and ADA for the merchant's fees.
  const funding = await new TxBuilder({ network, provider }).build(
    [
      ...mintTestUsdParts(payerAddress, DEPOSIT),
      output({ address: merchantAddress, value: { lovelace: 10_000_000n } }),
      output({ address: merchantAddress, value: { lovelace: 10_000_000n } }),
    ],
    { payer },
  );
  const fundingTx = await submit("Minted tUSDM, funded merchant", funding);

  // A fresh subscription, so the first pull is due now.
  const plan: Plan = {
    name: "Rejected-pull demo",
    merchant: keyHashOf(merchantAddress),
    merchantAddress,
    policyId: testUsdPolicy(),
    assetName: TEST_USD_NAME,
    amount: AMOUNT,
    period: 600_000,
    periods: 144,
  };
  const asPayer = new MandateClient({ provider, network, wallet: payer });
  const sub = await asPayer.subscribe({
    plan,
    payerAddress,
    treasuryAddress: payerAddress,
    feeBps: FEE_BPS,
    protocolSettings,
    deposit: DEPOSIT,
    now: (await chainTip(provider)) - 20_000,
  });
  const subscribeTx = await submit("Subscribed", sub.built);
  const d = sub.deployment;
  const info = mandateInfo(d, networkId);
  const asMerchant = new MandateClient({ provider, network, wallet: merchant });

  // Execution units: measured from an honest pull (built, not submitted), doubled.
  const probe = await asMerchant.pull(d);
  const measured = { spend: { mem: 0, steps: 0 }, withdraw: { mem: 0, steps: 0 } };
  for (const r of probe.redeemers) {
    const key = String(r.tag).toLowerCase().includes("spend") ? "spend" : "withdraw";
    measured[key] = { mem: Number(r.exUnits.mem) * 2, steps: Number(r.exUnits.steps) * 2 };
  }

  const walletSettingsUtxo = await findSettingsUtxo(provider, {
    policyId: info.walletSettingsPolicy,
    tokenName: SETTINGS_TOKEN_NAME,
    address: info.walletSettingsAddress,
  });
  const protocolSettingsUtxo = await findSettingsUtxo(provider, protocolSettings);
  if (!walletSettingsUtxo || !protocolSettingsUtxo) throw new Error("Settings UTxOs not found");
  const raw = new TxBuilder({ network, provider, evaluator: null });
  const attempts: Attempt[] = [];

  const cheat = async (step: string, take: bigint) => {
    const walletUtxo = await asMerchant.walletUtxo(d);
    if (!walletUtxo) throw new Error("Mandate wallet not found");
    const built = await raw.build(
      cheatParts(d, networkId, walletUtxo, walletSettingsUtxo, protocolSettingsUtxo, await chainTip(provider), take, measured),
      { payer: merchant },
    );
    await built.sign();
    try {
      await built.submit();
      attempts.push({ step, expected: "REJECTED", result: "ACCEPTED", txHash: built.txHash, onChain: true });
      log(`${step}: ACCEPTED (unexpected!)`, built.txHash);
    } catch (e) {
      const reason = reasonOf(e);
      attempts.push({ step, expected: "REJECTED", result: "REJECTED", txHash: built.txHash, onChain: false, reason });
      log(`${step}: REJECTED`, reason);
    }
  };

  await cheat("Pull 20 tUSDM (mandate allows 10)", 2n * AMOUNT);
  const honest = await submit("Honest pull of 10 tUSDM: ACCEPTED", await asMerchant.pull(d));
  attempts.push({ step: "Pull the agreed 10 tUSDM", expected: "ACCEPTED", result: "ACCEPTED", txHash: honest, onChain: true });
  await cheat("Pull again in the same period", AMOUNT);

  // The payer ends it: revoke, then take the rest back.
  const revokeTx = await submit("Payer revoked", await asPayer.revoke(d));
  const left = await asPayer.balance(d);
  const withdrawTx = await submit("Payer withdrew", await asPayer.withdraw(d, payerAddress, left));

  const ok = attempts.every((a) => a.result === a.expected);
  const file = {
    network: networkName,
    ranAt: new Date().toISOString(),
    allAsExpected: ok,
    mandateScriptHash: info.mandateHash,
    walletAddress: info.walletAddress,
    attempts,
    txs: { funding: fundingTx, subscribe: subscribeTx, honestPull: honest, revoke: revokeTx, withdraw: withdrawTx },
  };
  writeFileSync(outPath, `${JSON.stringify(file, null, 2)}\n`);

  const link = (h: string, on: boolean) => (on && explorer ? `[${h.slice(0, 12)}…](${explorer}${h})` : `\`${h.slice(0, 12)}…\``);
  console.log(`\n${ok ? "✓" : "✗"} ${ok ? "All attempts went as expected" : "UNEXPECTED RESULT"} on ${networkName}. Wrote ${outPath}\n`);
  console.log("| Attempt | Result | Tx |\n|---|---|---|");
  for (const a of attempts) {
    console.log(`| ${a.step} | ${a.result} | ${link(a.txHash, a.onChain)}${a.onChain ? "" : " (never on chain)"} |`);
  }
  for (const [k, v] of Object.entries(file.txs)) console.log(`| ${k} | on chain | ${link(v, true)} |`);
  if (!ok) process.exit(1);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
