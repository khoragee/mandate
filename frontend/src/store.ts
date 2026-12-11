import {
  decodeDeployment,
  decodePlan,
  encodeDeployment,
  encodePlan,
  type MandateDeployment,
  type Plan,
} from "mandate-off-chain";

// Per-browser lists of what this user created or added. Everything here can
// be rebuilt from the codes, so losing it loses no funds: the wallet NFT and
// the on-chain state stay where they are.

const KEYS = {
  mandates: "mandate.payer.mandates",
  subscribers: "mandate.merchant.subscribers",
  plans: "mandate.merchant.plans",
} as const;

function read(key: string): string[] {
  try {
    return JSON.parse(localStorage.getItem(key) ?? "[]") as string[];
  } catch {
    return [];
  }
}

function write(key: string, codes: string[]): void {
  try {
    localStorage.setItem(key, JSON.stringify([...new Set(codes)]));
  } catch {
    /* storage unavailable */
  }
}

function safeDecode<T>(codes: string[], decode: (c: string) => T): { code: string; value: T }[] {
  return codes.flatMap((code) => {
    try {
      return [{ code, value: decode(code) }];
    } catch {
      return [];
    }
  });
}

export const store = {
  mandates: () => safeDecode(read(KEYS.mandates), decodeDeployment),
  addMandate: (d: MandateDeployment) =>
    write(KEYS.mandates, [encodeDeployment(d), ...read(KEYS.mandates)]),
  removeMandate: (code: string) => write(KEYS.mandates, read(KEYS.mandates).filter((c) => c !== code)),

  subscribers: () => safeDecode(read(KEYS.subscribers), decodeDeployment),
  addSubscriber: (code: string) => {
    decodeDeployment(code); // throws on a bad code
    write(KEYS.subscribers, [code, ...read(KEYS.subscribers)]);
  },
  removeSubscriber: (code: string) =>
    write(KEYS.subscribers, read(KEYS.subscribers).filter((c) => c !== code)),

  plans: () => safeDecode(read(KEYS.plans), decodePlan),
  addPlan: (p: Plan) => write(KEYS.plans, [encodePlan(p), ...read(KEYS.plans)]),
};

/** Accept a bare code or a full link containing `#plan=` / `#mandate=`. */
export function extractCode(input: string, kind: "plan" | "mandate"): string {
  const match = input.match(new RegExp(`${kind}=([A-Za-z0-9_-]+)`));
  return (match ? match[1] : input).trim();
}
