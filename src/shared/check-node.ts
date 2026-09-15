// Preflight: knitting ships native addons only for specific Node ABIs.
//
// The addon is loaded from `prebuilds/<platform>-<arch>-node-<ABI>/…`, where ABI
// is `process.versions.modules`. A Node with no matching prebuild throws a raw
// path dump from the loader, so this module (imported first, before knitting)
// replaces it with an actionable message. Bun and Deno do not use that loader.

const SUPPORTED_NODE_ABIS: Record<string, string> = {
  "127": "22 (LTS)",
  "137": "24 (LTS)",
};

const proc = (globalThis as {
  process?: { versions?: { node?: string; modules?: string }; exit?: (code: number) => never };
}).process;
const isBun = "Bun" in globalThis;
const isDeno = "Deno" in globalThis;

if (proc?.versions?.node && !isBun && !isDeno) {
  const abi = proc.versions.modules;
  if (abi !== undefined && !(abi in SUPPORTED_NODE_ABIS)) {
    const supported = Object.values(SUPPORTED_NODE_ABIS).join(" or ");
    console.error(
      `\nUnsupported Node version: ${proc.versions.node} (native addon ABI ${abi}).\n` +
        `knitting ships prebuilt native addons only for Node ${supported}.\n` +
        `Switch to a supported LTS release, for example:\n` +
        `  nvm install 24 && nvm use 24\n` +
        `(Bun and Deno also work: \`npm run latency:bun\` / \`npm run latency:deno\`.)\n`,
    );
    proc.exit?.(1);
  }
}
