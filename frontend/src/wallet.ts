import { addressToBech32, deserializeAddress } from "@meshsdk/core-cst";

/** The CIP-30 API a browser wallet returns from `enable()`. */
export type Cip30Api = {
  getNetworkId(): Promise<number>;
  getChangeAddress(): Promise<string>;
  getUtxos(): Promise<string[] | undefined>;
  signTx(tx: string, partial?: boolean): Promise<string>;
  submitTx(tx: string): Promise<string>;
};

type Cip30Entry = {
  name: string;
  icon: string;
  apiVersion?: string;
  enable(): Promise<Cip30Api>;
};

export type InstalledWallet = { id: string; name: string; icon: string };

export type ConnectedWallet = {
  id: string;
  name: string;
  icon: string;
  api: Cip30Api;
  /** Bech32 change address. */
  address: string;
};

function registry(): Record<string, Cip30Entry> {
  return ((window as unknown as { cardano?: Record<string, Cip30Entry> }).cardano ?? {}) as Record<
    string,
    Cip30Entry
  >;
}

/** CIP-30 wallets injected into this browser. */
export function installedWallets(): InstalledWallet[] {
  return Object.entries(registry())
    .filter(([, w]) => w && typeof w.enable === "function" && typeof w.name === "string")
    .map(([id, w]) => ({ id, name: w.name, icon: w.icon }))
    .filter((w, i, all) => all.findIndex((x) => x.name === w.name) === i);
}

export async function connectWallet(id: string): Promise<ConnectedWallet> {
  const entry = registry()[id];
  if (!entry) throw new Error("Wallet not found");
  const api = await entry.enable();
  if ((await api.getNetworkId()) !== 0) {
    throw new Error("Switch your wallet to the Preprod test network and try again.");
  }
  const address = addressToBech32(deserializeAddress(await api.getChangeAddress()));
  return { id, name: entry.name, icon: entry.icon, api, address };
}

export const shortAddr = (a: string, head = 10, tail = 6) =>
  a.length > head + tail + 1 ? `${a.slice(0, head)}…${a.slice(-tail)}` : a;
