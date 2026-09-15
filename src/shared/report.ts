// Result recording.
//
// One row shape covers every suite: a timed iteration performed
// `opsPerIteration` round trips, and the row carries the latency distribution
// of that iteration. Throughput is derived rather than stored, so latency and
// throughput suites stay comparable and the compare tool has one thing to read.

import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { captureEnv, type BenchEnv } from "./env.ts";
import { envVar, runtimeId } from "./runtime.ts";

export type Stats = {
  avgNs: number;
  minNs: number;
  p50Ns: number;
  p75Ns: number;
  p99Ns: number;
  maxNs: number;
};

export type Sample = {
  suite: string;
  /** What is being measured: the library, or a baseline it is measured against. */
  implementation: "knitting" | "tokio" | "postmessage";
  benchmark: string;
  /** The configuration under test, e.g. `steal:ticket` or `doorbell:off`. */
  arm: string;
  axisKind: "batch" | "size_bytes" | "threads" | "none";
  axisValue: number;
  axisLabel: string;
  iterations: number;
  warmup: number;
  opsPerIteration: number;
  stats: Stats;
};

export type RunReport = {
  schema: 1;
  runId: string;
  suite: string;
  env: BenchEnv;
  /** Anything that limits how the numbers may be read, e.g. skipped arms. */
  notes: string[];
  samples: Sample[];
};

export const SAMPLE_CSV_COLUMNS = [
  "run_id", "suite", "implementation", "runtime", "engine", "knitting_version", "machine",
  "benchmark", "arm", "axis_kind", "axis_value", "axis_label",
  "iterations", "warmup", "ops_per_iteration",
  "avg_ns", "min_ns", "p50_ns", "p75_ns", "p99_ns", "max_ns", "ops_per_second",
] as const;

export const opsPerSecond = (sample: Sample): number =>
  sample.stats.avgNs === 0 ? 0 : (sample.opsPerIteration * 1e9) / sample.stats.avgNs;

const csvEscape = (value: string | number): string => {
  const text = String(value);
  return /[",\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
};

export const serializeSamplesCsv = (report: RunReport): string => {
  const lines = report.samples.map((sample) =>
    [
      report.runId, sample.suite, sample.implementation,
      `${report.env.runtime.id} ${report.env.runtime.version}`, report.env.runtime.engine,
      report.env.knittingVersion, report.env.machine,
      sample.benchmark, sample.arm, sample.axisKind, sample.axisValue, sample.axisLabel,
      sample.iterations, sample.warmup, sample.opsPerIteration,
      sample.stats.avgNs, sample.stats.minNs, sample.stats.p50Ns,
      sample.stats.p75Ns, sample.stats.p99Ns, sample.stats.maxNs,
      opsPerSecond(sample).toFixed(2),
    ].map(csvEscape).join(",")
  );
  return `${SAMPLE_CSV_COLUMNS.join(",")}\n${lines.join("\n")}\n`;
};

/**
 * Results land in `results/<runId>/`, one directory per run, so a run is a
 * single self-describing unit that can be committed and compared later.
 *
 * `BENCH_RUN_ID` is set by `scripts/bench.mjs` so every suite and every runtime
 * in one invocation writes into the same directory. Without it each process
 * would mint its own id from its own clock and a single run would scatter
 * across a directory per suite, which is exactly what compare.mjs cannot read.
 */
export const createRun = (suite: string): RunReport => {
  const env = captureEnv();
  return {
    schema: 1,
    runId: envVar("BENCH_RUN_ID") ?? String(env.capturedAtUnixMs),
    suite,
    env,
    notes: [],
    samples: [],
  };
};

/**
 * `label` distinguishes files a suite writes more than once in a run — the
 * scale suite runs once per worker count, and the postMessage baseline once per
 * mode, so without it each invocation would overwrite the last one's CSV.
 */
export const writeRun = async (
  report: RunReport,
  label?: string,
  outputRoot = "results",
): Promise<string> => {
  const directory = join(outputRoot, report.runId);
  await mkdir(directory, { recursive: true });

  const stem = [report.suite, label, runtimeId()].filter(Boolean).join("-");
  await writeFile(join(directory, "env.json"), `${JSON.stringify(report.env, null, 2)}\n`, "utf8");
  await writeFile(join(directory, `${stem}.json`), `${JSON.stringify(report, null, 2)}\n`, "utf8");
  await writeFile(join(directory, `${stem}.csv`), serializeSamplesCsv(report), "utf8");
  return join(directory, `${stem}.csv`);
};
