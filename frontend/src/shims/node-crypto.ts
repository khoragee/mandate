// Browser stand-in for the parts of Node's `crypto` that MeshJS imports.
// They are only used to derive keys from a mnemonic, which this app never
// does: it signs with the user's CIP-30 browser wallet.
const unavailable = (name: string) => () => {
  throw new Error(`crypto.${name} is not available in the browser build`);
};
export const pbkdf2Sync = unavailable("pbkdf2Sync");
export const createHash = unavailable("createHash");
export const createHmac = unavailable("createHmac");
export const randomBytes = (n: number): Uint8Array => crypto.getRandomValues(new Uint8Array(n));
export default { pbkdf2Sync, createHash, createHmac, randomBytes };
