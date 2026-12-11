import { describe, expect, it } from "vitest";

import { hasBundledBlueprint } from "./contract.js";
import {
  advance,
  feeOf,
  type MandateDeployment,
  type MandateTerms,
  mandateInfo,
  validateTerms,
} from "./mandate.js";

const payer = "01".repeat(28);
const merchant = "02".repeat(28);

// Testnet enterprise addresses for the two keys above and a treasury key.
const merchantAddress = "addr_test1vqpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqszqgpqyqsw74k48";
const treasuryAddress = "addr_test1vqpsxqcrqvpsxqcrqvpsxqcrqvpsxqcrqvpsxqcrqvpsxqc7thun8";

const terms: MandateTerms = {
  payer,
  merchant,
  merchantAddress,
  policyId: "cc".repeat(28),
  assetName: "5553444d",
  amount: 10_000_000n,
  period: 30 * 24 * 3600 * 1000,
  expiresAt: 2_000_000_000_000,
  feeBps: 100,
  treasuryAddress,
};

describe("mandate helpers", () => {
  it("computes the 1% fee, rounded down", () => {
    expect(feeOf(terms)).toBe(100_000n);
    expect(feeOf({ ...terms, amount: 99n })).toBe(0n);
  });

  it("advances one period, and skips arrears like the validator", () => {
    expect(advance(1000, 1500, 1000)).toBe(2000);
    expect(advance(1000, 1000, 1000)).toBe(2000);
    expect(advance(1000, 5500, 1000)).toBe(6000);
  });

  it("rejects terms the validator would reject", () => {
    expect(() => validateTerms(terms)).not.toThrow();
    expect(() => validateTerms({ ...terms, amount: 0n })).toThrow();
    expect(() => validateTerms({ ...terms, feeBps: 1001 })).toThrow();
    expect(() => validateTerms({ ...terms, merchant: payer })).toThrow();
    expect(() => validateTerms({ ...terms, treasuryAddress: merchantAddress })).toThrow();
  });
});

describe.runIf(hasBundledBlueprint())("mandate scripts", () => {
  const deployment: MandateDeployment = {
    walletSettingsSeed: { txHash: "aa".repeat(32), outputIndex: 0 },
    walletSeed: { txHash: "bb".repeat(32), outputIndex: 1 },
    terms,
    protocolSettings: {
      policyId: "dd".repeat(28),
      tokenName: "73657474696e6773",
      address: treasuryAddress,
    },
  };

  it("derives deterministic wallet and mandate scripts", () => {
    const a = mandateInfo(deployment, 0);
    const b = mandateInfo(deployment, 0);
    expect(a.mandateHash).toMatch(/^[0-9a-f]{56}$/);
    expect(a.mandateHash).toBe(b.mandateHash);
    expect(a.walletAddress.startsWith("addr_test1")).toBe(true);
  });

  it("binds the terms into the mandate script hash", () => {
    const base = mandateInfo(deployment, 0).mandateHash;
    const changed = mandateInfo(
      { ...deployment, terms: { ...terms, amount: 20_000_000n } },
      0,
    ).mandateHash;
    expect(changed).not.toBe(base);
  });
});
