import { BlockfrostProvider, KoiosProvider } from "@meshsdk/core";
import type { GiftCardProvider, SettingsRef } from "mandate-off-chain";

/** What `just -f off-chain/Justfile deploy-preprod` publishes for the frontend. */
export type DeploymentConfig = {
  network: "preprod";
  /** Protocol Settings (pause switch) every mandate reads on pulls. */
  protocolSettings: SettingsRef;
  /** Where protocol fees go. */
  treasuryAddress: string;
  /** Protocol fee in basis points. */
  feeBps: number;
  /** Deployment transactions, for the README and the UI. */
  txs?: Record<string, string>;
};

export async function loadDeployment(): Promise<DeploymentConfig | null> {
  try {
    const res = await fetch("/deployment.preprod.json", { cache: "no-store" });
    if (!res.ok) return null;
    return (await res.json()) as DeploymentConfig;
  } catch {
    return null;
  }
}

/**
 * The chain connection. The key is provided by whoever runs the app: from
 * `frontend/.env` (see `.env.example`) or entered on the Network tab, which
 * keeps it in this browser only.
 */
export type ProviderSettings =
  | { kind: "hosted"; key: string }
  | { kind: "demeter"; key: string }
  | { kind: "blockfrost"; key: string }
  | { kind: "koios"; key: string };

const STORAGE_KEY = "mandate.provider";

export function providerSettings(): ProviderSettings | null {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved) return JSON.parse(saved) as ProviderSettings;
  } catch {
    /* storage unavailable */
  }
  const env = import.meta.env;
  if (env.VITE_DEMETER_API_KEY) return { kind: "demeter", key: env.VITE_DEMETER_API_KEY };
  if (env.VITE_BLOCKFROST_PROJECT_ID) {
    return { kind: "blockfrost", key: env.VITE_BLOCKFROST_PROJECT_ID };
  }
  if (env.VITE_KOIOS_API_KEY) return { kind: "koios", key: env.VITE_KOIOS_API_KEY };
  // Hosted build: the site's own /api/bf proxy (key kept server-side).
  // Local dev without a key: Koios' public preprod endpoint.
  return env.PROD ? { kind: "hosted", key: "" } : { kind: "koios", key: "" };
}

export function saveProviderSettings(s: ProviderSettings | null): void {
  try {
    if (s === null) localStorage.removeItem(STORAGE_KEY);
    else localStorage.setItem(STORAGE_KEY, JSON.stringify(s));
  } catch {
    /* storage unavailable */
  }
}

export function makeProvider(s: ProviderSettings): GiftCardProvider {
  switch (s.kind) {
    case "hosted":
      // Same-origin proxy (api/bf.mjs) to Demeter; no key in the browser.
      return new BlockfrostProvider(`${location.origin}/api/bf`) as unknown as GiftCardProvider;
    case "demeter":
      // Same endpoint format the off-chain CLI uses (off-chain/src/node.ts).
      return new BlockfrostProvider(
        `https://${s.key}.cardano-preprod.blockfrost-m1.demeter.run/api/v0`,
      ) as unknown as GiftCardProvider;
    case "blockfrost":
      return new BlockfrostProvider(s.key) as unknown as GiftCardProvider;
    case "koios": {
      // With no key, create it without a token: an empty one would still send
      // an empty `Authorization: Bearer` header.
      const Koios = KoiosProvider as unknown as new (...args: unknown[]) => GiftCardProvider;
      return s.key ? new Koios("preprod", s.key) : new Koios("preprod");
    }
  }
}

export const EXPLORER = "https://preprod.cardanoscan.io";
export const txLink = (hash: string) => `${EXPLORER}/transaction/${hash}`;
