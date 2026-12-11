// Deploy Mandate to a network and prove it end to end:
//
//   1. launch the protocol Settings (pause switch), owned by the operator key;
//   2. mint test stablecoin (tUSDM) to the operator;
//   3. the operator subscribes to a demo plan of a second account (merchant),
//      in one transaction: wallet Settings + smart wallet + mandate + deposit;
//   4. the merchant pulls the first payment.
//
// Writes ../deployments/<network>.json, which the frontend reads, and prints
// the README table. Run: `just -f off-chain/Justfile deploy` (needs MNEMONIC
// and DEMETER_API_KEY in off-chain/.env.local, or a running devnet).

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { type BuiltTx, MeshWallet, output, resolveScriptHash, TxBuilder } from "@meshsdk/core";

import { findSettingsUtxo } from "./contract.js";
import {
  chainTip,
  encodeDeployment,
  feeOf,
  keyHashOf,
  MandateClient,
  mandateInfo,
  mintTestUsdParts,
  type Plan,
  TEST_USD_NAME,
  testUsdPolicy,
} from "./mandate.js";
import {
  createWalletFromEnv,
  loadEnv,
  resolveNetwork,
  topupOnDevnet,
  waitForTx,
} from "./node.js";
import { launchSettings, settingsRefFor, type SettingsDeployment } from "./settings.js";

const FEE_BPS = 100;
const here = dirname(fileURLToPath(import.meta.url));

type DeploymentFile = {
  network: string;
  protocolSettings: { policyId: string; tokenName: string; address: string };
  protocolSettingsDeployment: SettingsDeployment;
  treasuryAddress: string;
  feeBps: number;
  testUsd: { policyId: string; assetName: string };
  demo?: {
    payerAddress: string;
    merchantAddress: string;
    walletAddress: string;
    walletNftPolicy: string;
    walletSettingsPolicy: string;
    mandateScriptHash: string;
    mandateCode: string;
  };
  txs: Record<string, string>;
};

const log = (step: string, detail = "") => console.log(`▶ ${step}${detail ? ` · ${detail}` : ""}`);

async function main() {
  const env = loadEnv();
  if (!env.ok) {
    console.error(`Missing: ${env.missing.join(", ")}\nSee off-chain/.env.example.`);
    process.exit(1);
  }
  const { wallet: operator, provider } = await createWalletFromEnv(env.env);
  const network = await resolveNetwork(env.env, provider);
  const networkName = env.env.provider.kind === "yaci" ? "devnet" : env.env.network;
  const outPath = resolve(here, "..", "..", "deployments", `${networkName}.json`);

  // The merchant is a second account of the same seed phrase.
  const merchant = new MeshWallet({
    networkId: env.env.networkId,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words: env.env.mnemonic },
    accountIndex: 1,
  });
  await merchant.init();
  const operatorAddress = await operator.getChangeAddress();
  const merchantAddress = await merchant.getChangeAddress();
  log("Operator / payer / treasury", operatorAddress);
  log("Demo merchant", merchantAddress);

  if (await topupOnDevnet(provider, operatorAddress, "10")) {
    await topupOnDevnet(provider, operatorAddress, "10000");
    await topupOnDevnet(provider, operatorAddress, "10000");
    await new Promise((r) => setTimeout(r, 3000));
  }

  const submit = async (label: string, built: BuiltTx): Promise<string> => {
    await built.sign();
    await built.submit();
    log(label, built.txHash);
    await waitForTx(provider, built.txHash);
    return built.txHash;
  };

  // 1. Protocol Settings: reuse a live one, or launch it.
  const previous: DeploymentFile | null = existsSync(outPath)
    ? (JSON.parse(readFileSync(outPath, "utf-8")) as DeploymentFile)
    : null;
  const txs: Record<string, string> = { ...(previous?.txs ?? {}) };
  let settingsDeployment = previous?.protocolSettingsDeployment;
  if (
    settingsDeployment === undefined ||
    (await findSettingsUtxo(provider, settingsRefFor(settingsDeployment, env.env.networkId))) ===
      undefined
  ) {
    const launch = await launchSettings({ provider, wallet: operator, network, applyDelay: 0 });
    txs.protocolSettings = await submit("Protocol Settings launched", launch.built);
    settingsDeployment = launch.deployment;
  } else {
    log("Protocol Settings already live, reusing");
  }
  const protocolSettings = settingsRefFor(settingsDeployment, env.env.networkId);

  const file: DeploymentFile = {
    network: networkName,
    protocolSettings,
    protocolSettingsDeployment: settingsDeployment,
    treasuryAddress: operatorAddress,
    feeBps: FEE_BPS,
    testUsd: { policyId: testUsdPolicy(), assetName: TEST_USD_NAME },
    txs,
  };
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(file, null, 2)}\n`);

  // 2. Fund the merchant with a little ADA (fees + collateral) and the
  // operator with test stablecoin, in one transaction.
  const asPayer = new MandateClient({ provider, network, wallet: operator });
  const builder = new TxBuilder({ network, provider });
  const funding = await builder.build(
    [
      ...mintTestUsdParts(operatorAddress, 100_000_000n),
      output({ address: merchantAddress, value: { lovelace: 10_000_000n } }),
      output({ address: merchantAddress, value: { lovelace: 10_000_000n } }),
    ],
    { payer: operator },
  );
  txs.testUsdAndFunding = await submit("Minted 100 tUSDM, funded merchant", funding);

  // 3. Subscribe to the merchant's demo plan.
  const plan: Plan = {
    name: "Demo plan",
    merchant: keyHashOf(merchantAddress),
    merchantAddress,
    policyId: testUsdPolicy(),
    assetName: TEST_USD_NAME,
    amount: 10_000_000n,
    period: 600_000, // 10 minutes, so the demo can show the next pull
    periods: 144,
  };
  const now = await chainTip(provider);
  const sub = await asPayer.subscribe({
    plan,
    payerAddress: operatorAddress,
    treasuryAddress: operatorAddress,
    feeBps: FEE_BPS,
    protocolSettings,
    deposit: 50_000_000n,
    now: now - 20_000,
  });
  txs.subscribe = await submit("Subscribed (wallet + mandate + deposit)", sub.built);

  // 4. The merchant pulls the first payment.
  const asMerchant = new MandateClient({ provider, network, wallet: merchant });
  txs.firstPull = await submit("Merchant pulled", await asMerchant.pull(sub.deployment));

  const info = mandateInfo(sub.deployment, env.env.networkId as 0 | 1);
  file.demo = {
    payerAddress: operatorAddress,
    merchantAddress,
    walletAddress: info.walletAddress,
    walletNftPolicy: resolveScriptHash(info.walletScript.code, info.walletScript.version),
    walletSettingsPolicy: info.walletSettingsPolicy,
    mandateScriptHash: info.mandateHash,
    mandateCode: encodeDeployment(sub.deployment),
  };
  writeFileSync(outPath, `${JSON.stringify(file, null, 2)}\n`);

  const left = await asPayer.balance(sub.deployment);
  console.log(`\n✓ Deployed to ${networkName}. Wallet balance after one pull: ${left} (expected ${
    50_000_000n - plan.amount - feeOf(sub.deployment.terms)
  }).`);
  console.log(`  Wrote ${outPath}\n`);
  console.log("| Item | Value |\n|---|---|");
  console.log(`| Protocol Settings NFT policy ID | \`${protocolSettings.policyId}\` |`);
  console.log(`| Protocol Settings address | \`${protocolSettings.address}\` |`);
  console.log(`| Test stablecoin (tUSDM) policy ID | \`${testUsdPolicy()}\` |`);
  console.log(`| Demo smart wallet address | \`${info.walletAddress}\` |`);
  console.log(`| Demo smart wallet NFT policy ID | \`${file.demo.walletNftPolicy}\` |`);
  console.log(`| Demo wallet Settings NFT policy ID | \`${info.walletSettingsPolicy}\` |`);
  console.log(`| Demo mandate script hash | \`${info.mandateHash}\` |`);
  for (const [k, v] of Object.entries(txs)) console.log(`| Tx: ${k} | \`${v}\` |`);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
