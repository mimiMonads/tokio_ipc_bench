// Environment capture.
//
// Every result file carries the machine and toolchain it was produced on, so a
// run from one machine can be compared against a run from another (or against
// the same machine months later) without guessing what changed.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { arch, cpus, freemem, hostname, platform, release, totalmem } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { engineName, envVar, runtimeId, runtimeVersion } from "./runtime.ts";

export type BenchEnv = {
  schema: 1;
  capturedAtUnixMs: number;
  machine: string;
  os: { platform: string; release: string; arch: string };
  cpu: { model: string; logicalCores: number };
  memoryBytes: number;
  runtime: { id: string; version: string; engine: string };
  knittingVersion: string;
  benchCommit: string | null;
  benchDirty: boolean;
  /** Set when the run is known not to be comparable (see `assertQuiesced`). */
  notes: string[];
};

const shell = (command: string, args: string[]): string | null => {
  try {
    return execFileSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return null;
  }
};

/**
 * The installed knitting version, read from the package.json that actually
 * backs the `knitting` import rather than from this repo's dependency range —
 * a range says what was asked for, the resolved package says what ran.
 */
export const knittingVersion = (): string => {
  const candidates: string[] = [];

  try {
    const resolved = import.meta.resolve?.("knitting");
    if (resolved?.startsWith("file:")) {
      let dir = dirname(fileURLToPath(resolved));
      for (let depth = 0; depth < 6; depth++) {
        candidates.push(join(dir, "package.json"));
        const parent = dirname(dir);
        if (parent === dir) break;
        dir = parent;
      }
    }
  } catch {
    // import.meta.resolve is unavailable or threw; fall through to node_modules.
  }
  candidates.push(join("node_modules", "knitting", "package.json"));

  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(readFileSync(candidate, "utf8")) as { name?: string; version?: string };
      if (parsed.name === "knitting" && parsed.version) return parsed.version;
    } catch {
      // Not the package.json we are after; keep walking up.
    }
  }
  return "unknown";
};

/**
 * A stable label for the machine. Defaults to the CPU model rather than the
 * hostname, because results are meant to be committed and shared: the CPU is
 * the part that explains the numbers. Override with `BENCH_MACHINE`.
 */
const machineLabel = (): string => {
  const override = envVar("BENCH_MACHINE");
  if (override) return override;
  const model = cpus()[0]?.model?.trim();
  return model ? `${model} (${cpus().length}t)` : hostname();
};

export const captureEnv = (): BenchEnv => {
  const commit = shell("git", ["rev-parse", "--short", "HEAD"]);
  const status = shell("git", ["status", "--porcelain"]);
  const notes: string[] = [];

  const free = freemem();
  if (free < 1024 * 1024 * 1024) notes.push(`only ${(free / 1024 ** 3).toFixed(1)} GiB free memory at capture`);

  return {
    schema: 1,
    capturedAtUnixMs: Date.now(),
    machine: machineLabel(),
    os: { platform: platform(), release: release(), arch: arch() },
    cpu: { model: cpus()[0]?.model?.trim() ?? "unknown", logicalCores: cpus().length },
    memoryBytes: totalmem(),
    runtime: { id: runtimeId(), version: runtimeVersion(), engine: engineName() },
    knittingVersion: knittingVersion(),
    benchCommit: commit,
    benchDirty: status !== null && status.length > 0,
    notes,
  };
};

export const describeEnv = (env: BenchEnv): string =>
  [
    `machine:  ${env.machine}`,
    `os:       ${env.os.platform} ${env.os.release} ${env.os.arch}`,
    `runtime:  ${env.runtime.id} ${env.runtime.version} (${env.runtime.engine})`,
    `knitting: ${env.knittingVersion}`,
    `bench:    ${env.benchCommit ?? "unknown"}${env.benchDirty ? " (dirty)" : ""}`,
  ].join("\n");
