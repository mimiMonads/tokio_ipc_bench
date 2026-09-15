// Runtime detection. The same TypeScript entrypoints run under Node, Deno and
// Bun, so everything runtime-specific is funnelled through this module.

export const runtimeGlobals = globalThis as typeof globalThis & {
  Bun?: { version: string };
  Deno?: { args: string[]; version: { deno: string; v8: string } };
  process?: {
    argv?: string[];
    env?: Record<string, string | undefined>;
    versions?: { node?: string; v8?: string; modules?: string };
    hrtime?: { bigint?: () => bigint };
    exit?: (code: number) => never;
  };
};

export type RuntimeId = "node" | "deno" | "bun" | "unknown";

export const runtimeId = (): RuntimeId => {
  if (runtimeGlobals.Bun) return "bun";
  if (runtimeGlobals.Deno) return "deno";
  if (runtimeGlobals.process?.versions?.node) return "node";
  return "unknown";
};

export const runtimeVersion = (): string => {
  if (runtimeGlobals.Bun) return runtimeGlobals.Bun.version;
  if (runtimeGlobals.Deno) return runtimeGlobals.Deno.version.deno;
  return runtimeGlobals.process?.versions?.node ?? "unknown";
};

export const runtimeName = (): string => `${runtimeId()} ${runtimeVersion()}`;

/** The JS engine underneath, which explains more result shapes than the runtime does. */
export const engineName = (): string => {
  if (runtimeGlobals.Bun) return "JavaScriptCore";
  if (runtimeGlobals.Deno) return `V8 ${runtimeGlobals.Deno.version.v8}`;
  const v8 = runtimeGlobals.process?.versions?.v8;
  return v8 ? `V8 ${v8}` : "unknown";
};

export const nowNs = (): bigint => {
  const hrtime = runtimeGlobals.process?.hrtime?.bigint;
  if (hrtime) return hrtime();
  return BigInt(Math.round(globalThis.performance.now() * 1_000_000));
};

export const cliArgs = (): string[] => {
  if (runtimeGlobals.Deno) return runtimeGlobals.Deno.args;
  return runtimeGlobals.process?.argv?.slice(2) ?? [];
};

export const envVar = (name: string): string | undefined => {
  if (runtimeGlobals.Deno) {
    try {
      return (runtimeGlobals.Deno as unknown as { env: { get: (k: string) => string | undefined } }).env.get(name);
    } catch {
      return undefined;
    }
  }
  return runtimeGlobals.process?.env?.[name];
};

// ── Argument parsing ─────────────────────────────────────────────────────────

export const flag = (name: string): boolean => cliArgs().includes(name);

export const option = (name: string): string | undefined => {
  const args = cliArgs();
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
};

export const intOption = (name: string, fallback: number): number => {
  const raw = option(name);
  if (raw === undefined) return fallback;
  const value = Number.parseInt(raw, 10);
  if (!Number.isInteger(value)) throw new Error(`invalid ${name} value: ${raw}`);
  return value;
};

export const listOption = (name: string, fallback: number[]): number[] => {
  const raw = option(name);
  if (raw === undefined) return fallback;
  return raw.split(",").map((part) => {
    const value = Number.parseInt(part.trim(), 10);
    if (!Number.isInteger(value)) throw new Error(`invalid ${name} entry: ${part}`);
    return value;
  });
};
