import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import {
  type BuiltTx,
  ForgeScript,
  MeshWallet,
  mint,
  output,
  resolveScriptHash,
  stringToHex,
  TxBuilder,
  YaciProvider,
} from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { hasBundledBlueprint } from "./contract.js";
import { chainTip, feeOf, keyHashOf, MandateClient, type MandateTerms } from "./mandate.js";
import { resolveNetwork, waitForTx } from "./node.js";
import { launchSettings, ProtocolSettings } from "./settings.js";

// End-to-end Mandate flow on a Yaci devnet: the payer creates a smart wallet
// with a mandate and funds it with a test stablecoin; the merchant pulls one
// period's payment (merchant and treasury paid, due date advanced); a second
// pull in the same period is rejected; the payer revokes and further pulls are
// impossible. Gated exactly like ./contract.integration.test.ts.

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const canRun = indexerUrl !== "" && hasBundledBlueprint();

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function poll<T>(fn: () => Promise<T>, ok: (v: T) => boolean, tries = 60): Promise<T> {
  let last!: T;
  for (let i = 0; i < tries; i++) {
    last = await fn();
    if (ok(last)) return last;
    await wait(1000);
  }
  throw new Error("timed out waiting for the devnet");
}

async function submit(provider: YaciProvider, built: BuiltTx): Promise<string> {
  await built.sign();
  try {
    await built.submit();
  } catch (e) {
    const err = e as { details?: unknown; cause?: unknown };
    console.error("SUBMIT FAILED", JSON.stringify(err.details ?? null, (_, v) => (typeof v === "bigint" ? v.toString() : v)), String(err.cause ?? ""));
    throw e;
  }
  await waitForTx(provider, built.txHash);
  return built.txHash;
}

async function newWallet(provider: YaciProvider, fund: boolean) {
  const brewed = MeshWallet.brew();
  const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
  const wallet = new MeshWallet({
    networkId: 0,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words },
  });
  await wallet.init();
  const address = await wallet.getChangeAddress();
  if (fund) {
    await provider.addressTopup(address, "10");
    await provider.addressTopup(address, "10000");
    await provider.addressTopup(address, "10000");
    await poll(() => provider.fetchAddressUTxOs(address), (u) => u.length >= 3);
  }
  return { wallet, words, address };
}

async function balanceOf(provider: YaciProvider, address: string, unit: string): Promise<bigint> {
  const utxos = await provider.fetchAddressUTxOs(address);
  return utxos
    .flatMap((u) => u.output.amount)
    .filter((a) => a.unit === unit)
    .reduce((sum, a) => sum + BigInt(a.quantity), 0n);
}

(canRun ? describe : describe.skip)("Mandate on a Yaci devnet", () => {
  it("merchant pulls once per period; payer revokes", async () => {
    const provider = new YaciProvider(indexerUrl, adminUrl);
    const payer = await newWallet(provider, true);
    const merchant = await newWallet(provider, true);
    const treasury = await newWallet(provider, false);

    const network = await resolveNetwork(
      {
        network: "preview",
        networkId: 0,
        provider: { kind: "yaci", url: indexerUrl, adminUrl },
        mnemonic: payer.words,
      },
      provider,
    );

    // Protocol operator (here: the merchant's key) launches the pause switch.
    const launch = await launchSettings({ provider, wallet: merchant.wallet, network, applyDelay: 0 });
    await submit(provider, launch.built);
    const protocol = new ProtocolSettings({
      provider,
      wallet: merchant.wallet,
      network,
      deployment: launch.deployment,
    });

    // A test stablecoin "USDM" minted by the payer.
    const forge = ForgeScript.withOneSignature(payer.address);
    const usdPolicy = resolveScriptHash(forge);
    const usdName = stringToHex("USDM");
    const unit = usdPolicy + usdName;
    const builder = new TxBuilder({ network, provider });
    await submit(
      provider,
      await builder.build(
        [
          mint.native({ script: forge, assets: { [usdName]: 100_000_000n } }),
          output({ address: payer.address, value: { [unit]: 100_000_000n } }),
        ],
        { payer: payer.wallet },
      ),
    );

    const now = await chainTip(provider);
    const terms: MandateTerms = {
      payer: keyHashOf(payer.address),
      merchant: keyHashOf(merchant.address),
      merchantAddress: merchant.address,
      policyId: usdPolicy,
      assetName: usdName,
      amount: 10_000_000n, // 10 USDM
      period: 3_600_000, // 1 hour
      expiresAt: now + 30 * 24 * 3_600_000,
      feeBps: 100, // 1%
      treasuryAddress: treasury.address,
    };

    // Payer: wallet Settings, then the wallet with the mandate, then funds.
    const asPayer = new MandateClient({ provider, network, wallet: payer.wallet });
    const ws = await asPayer.launchWalletSettings(terms, protocol.ref);
    await submit(provider, ws.built);
    const created = await asPayer.createWallet(ws.deployment, now - 60_000);
    await submit(provider, created.built);
    const deployment = created.deployment;
    await submit(provider, await asPayer.deposit(deployment, 50_000_000n));
    expect(await asPayer.nextDue(deployment)).toBe(now - 60_000);

    // Merchant: first pull succeeds.
    const asMerchant = new MandateClient({ provider, network, wallet: merchant.wallet });
    const pullAt = await chainTip(provider);
    await submit(provider, await asMerchant.pull(deployment, pullAt));
    expect(await balanceOf(provider, merchant.address, unit)).toBe(terms.amount);
    expect(await balanceOf(provider, treasury.address, unit)).toBe(feeOf(terms));
    const walletUtxo = await asMerchant.walletUtxo(deployment);
    const left = walletUtxo!.output.amount.find((a) => a.unit === unit)!.quantity;
    expect(BigInt(left)).toBe(50_000_000n - terms.amount - feeOf(terms));
    expect(await asMerchant.nextDue(deployment)).toBeGreaterThan(pullAt);

    // Merchant: a second pull in the same period is rejected.
    await expect(asMerchant.pull(deployment, await chainTip(provider))).rejects.toThrow();
    // ...and back-dating or forward-dating the validity range does not help:
    // The node only accepts it once that time arrives, i.e. in the next period.
    const early = await asMerchant.pull(deployment, (await asMerchant.nextDue(deployment))!);
    await early.sign();
    await expect(early.submit()).rejects.toThrow();

    // Payer: revoke. The mandate is detached and no pull can be built.
    await submit(provider, await asPayer.revoke(deployment));
    expect(await asPayer.nextDue(deployment)).toBeNull();
    await expect(asMerchant.pull(deployment)).rejects.toThrow();
  }, 900_000);
});
