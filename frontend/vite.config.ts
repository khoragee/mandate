import { fileURLToPath } from "node:url";

import { defineConfig } from "vite";

// The frontend reuses the off-chain package's dependencies (MeshJS) instead of
// installing a second copy: `@meshsdk/*` resolves from ../off-chain.
const offChainModules = fileURLToPath(new URL("../off-chain/node_modules", import.meta.url));

const shim = (file: string) => fileURLToPath(new URL(`./src/shims/${file}`, import.meta.url));

export default defineConfig({
  resolve: {
    alias: [
      { find: /^@meshsdk\/(.*)$/, replacement: `${offChainModules}/@meshsdk/$1` },
      { find: /^(node:)?crypto$/, replacement: shim("node-crypto.ts") },
      { find: /^buffer$/, replacement: `${offChainModules}/buffer/index.js` },
      { find: /^process$/, replacement: `${offChainModules}/process/browser.js` },
      { find: /^events$/, replacement: shim("events.ts") },
      {
        find: /^stream$/,
        replacement: `${offChainModules}/hash-base/node_modules/readable-stream/readable-browser.js`,
      },
    ],
  },
  server: { port: 5173, fs: { allow: [".."] } },
  build: { target: "es2022", chunkSizeWarningLimit: 6000 },
  optimizeDeps: { esbuildOptions: { target: "es2022" } },
});
