// Benchmark runner.
//
//   node scripts/bench.mjs <suite...> [options]
//
// Suites: latency, steal, doorbell, shared-bytes, scale, all
//
// Everything from one run lands in `results/<runId>/`: an `env.json` describing
// the machine, one CSV per suite per runtime, and `resources.csv` for the
// externally-measured costs (CPU, peak RSS, context switches) that a latency
// number cannot show. That directory is the unit you commit, share, or compare
// against later with `scripts/compare.mjs`.

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { captureEnv, describeEnv } from "../src/shared/env.ts";

const SUITES = {
  latency: { script: "src/suites/latency.ts", runtimes: ["node", "deno", "bun"], tokio: "tokio-latency" },
  types: { script: "src/suites/types.ts", runtimes: ["node", "deno", "bun"] },
  batching: { script: "src/suites/batching.ts", runtimes: ["node", "deno", "bun"] },
  transports: { script: "src/suites/transports.ts", runtimes: ["node", "deno", "bun"] },
  steal: { script: "src/suites/steal.ts", runtimes: ["node", "deno", "bun"] },
  doorbell: { script: "src/suites/doorbell.ts", runtimes: ["node", "deno", "bun"] },
  "shared-bytes": { script: "src/suites/shared-bytes.ts", runtimes: ["node", "deno", "bun"] },
  scale: { script: "src/suites/scale.ts", runtimes: ["node", "deno", "bun"], scaling: true },
};

const RUNTIME_COMMANDS = {
  node: (script, args) => ["node", [script, ...args]],
  deno: (script, args) => ["deno", ["run", "-A", script, ...args]],
  bun: (script, args) => ["bun", ["run", script, ...args]],
};

/** `/usr/bin/time` format, parsed back into resources.csv. */
const TIME_FORMAT = [
  "elapsed_seconds=%e",
  "cpu_percent=%P",
  "max_rss_kb=%M",
  "voluntary_context_switches=%w",
  "involuntary_context_switches=%c",
].join("\\n");

// Options that consume the following argument. Everything else that does not
// start with "--" is a suite name; without this list an option *value* like
// `3000` reads as a suite and the run dies on "unknown suite".
const VALUE_OPTIONS = new Set(["--runtimes", "--workers", "--duration-ms"]);

const argv = process.argv.slice(2);
const options = new Map();
const positional = [];
for (let index = 0; index < argv.length; index++) {
  const arg = argv[index];
  if (VALUE_OPTIONS.has(arg)) options.set(arg, argv[++index]);
  else if (arg.startsWith("-")) options.set(arg, true);
  else positional.push(arg);
}

const flag = (name) => options.get(name) === true;
const option = (name, fallback) => options.get(name) ?? fallback;
const list = (name, fallback) => {
  const raw = options.get(name);
  return raw === undefined || raw === true
    ? fallback
    : String(raw).split(",").map((part) => Number.parseInt(part.trim(), 10));
};

const USAGE = `usage: node scripts/bench.mjs [suite...] [options]

suites   ${Object.keys(SUITES).join(", ")}, or "all" (default)

options
  --runtimes <list>    comma-separated: node,deno,bun    (default: all three)
  --workers <list>     worker counts for scaling suites  (default: 1,2,4)
  --duration-ms <n>    per-arm budget for scaling suites (default: 5000)
  --no-tokio           skip the tokio baselines
  --no-baselines       skip the postMessage baselines
  --help               show this

results land in results/<runId>/ — one directory per run, with env.json.`;

if (flag("--help") || flag("-h")) {
  console.log(USAGE);
  process.exit(0);
}

// A typo is worth stopping for rather than silently running the whole matrix.
const unknown = positional.filter((arg) => arg !== "all" && !SUITES[arg]);
if (unknown.length > 0) {
  console.error(`unknown suite(s): ${unknown.join(", ")}\n\n${USAGE}`);
  process.exit(1);
}
const selected = positional.length === 0 || positional.includes("all")
  ? Object.keys(SUITES)
  : positional;

const availableRuntimes = option("--runtimes", "node,deno,bun").split(",").map((name) => name.trim());
const workerCounts = list("--workers", [1, 2, 4]);
const durationMs = Number.parseInt(option("--duration-ms", "5000"), 10);
const skipTokio = flag("--no-tokio");
const skipBaselines = flag("--no-baselines");

const env = captureEnv();
const runId = String(env.capturedAtUnixMs);
const outputDir = join("results", runId);
const hasTime = existsSync("/usr/bin/time");

const childEnv = { ...process.env, BENCH_RUN_ID: runId, BENCH_MACHINE: env.machine };

const run = (command, args, { capture } = {}) =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: capture ? ["ignore", "pipe", "inherit"] : "inherit",
      env: childEnv,
    });
    let output = "";
    if (capture) child.stdout.on("data", (chunk) => { output += chunk; process.stdout.write(chunk); });
    child.on("error", reject);
    child.on("exit", (code, signal) => {
      if (code === 0) return resolve(output);
      reject(new Error(signal ? `${command} terminated with ${signal}` : `${command} exited with ${code}`));
    });
  });

/** Runs a command under /usr/bin/time and returns the parsed resource counters. */
const runMeasured = async (label, command, args) => {
  if (!hasTime) {
    await run(command, args);
    return null;
  }
  const timePath = join(outputDir, `${label}.time.txt`);
  await run("/usr/bin/time", ["-f", TIME_FORMAT, "-o", timePath, command, ...args]);
  const parsed = {};
  for (const line of (await readFile(timePath, "utf8")).split(/\r?\n/)) {
    const [key, value] = line.split("=", 2);
    if (key && value !== undefined) parsed[key.trim()] = value.trim();
  }
  return parsed;
};

console.log(describeEnv(env));
console.log(`run id:   ${runId}`);
console.log(`suites:   ${selected.join(", ")}`);
console.log(`runtimes: ${availableRuntimes.join(", ")}`);
if (!hasTime) console.log("note:     /usr/bin/time not found — resources.csv will be skipped");

await mkdir(outputDir, { recursive: true });

const resourceRows = [];
const failures = [];

for (const suiteName of selected) {
  const suite = SUITES[suiteName];

  for (const runtime of availableRuntimes) {
    if (!suite.runtimes.includes(runtime)) continue;
    const build = RUNTIME_COMMANDS[runtime];
    if (!build) continue;

    const scalingCounts = suite.scaling ? workerCounts : [null];
    for (const workers of scalingCounts) {
      const args = suite.scaling
        ? ["--workers", String(workers), "--duration-ms", String(durationMs)]
        : [];
      const label = suite.scaling
        ? `${suiteName}-${runtime}-w${workers}`
        : `${suiteName}-${runtime}`;
      const [command, commandArgs] = build(suite.script, args);

      console.log(`\n===== ${label} =====`);
      try {
        const measured = await runMeasured(label, command, commandArgs);
        if (measured) {
          resourceRows.push({ suite: suiteName, implementation: "knitting", runtime, workers: workers ?? "", ...measured });
        }
      } catch (error) {
        console.error(`FAILED ${label}: ${error.message}`);
        failures.push(label);
      }
    }
  }

  // ── Baselines ──
  if (suiteName === "scale" && !skipBaselines) {
    for (const runtime of availableRuntimes) {
      const build = RUNTIME_COMMANDS[runtime];
      if (!build) continue;
      for (const mode of ["copy", "transfer"]) {
        for (const workers of workerCounts) {
          const label = `scale-postmessage-${mode}-${runtime}-w${workers}`;
          const [command, commandArgs] = build("src/baselines/postmessage.ts", [
            "--workers", String(workers), "--duration-ms", String(durationMs), "--mode", mode,
          ]);
          console.log(`\n===== ${label} =====`);
          try {
            const measured = await runMeasured(label, command, commandArgs);
            if (measured) {
              resourceRows.push({ suite: "scale", implementation: `postmessage:${mode}`, runtime, workers, ...measured });
            }
          } catch (error) {
            console.error(`FAILED ${label}: ${error.message}`);
            failures.push(label);
          }
        }
      }
    }
  }

  if (suite.tokio && !skipTokio) {
    console.log(`\n===== ${suiteName}-tokio =====`);
    try {
      await run("cargo", ["build", "--release", "--quiet", "--bin", suite.tokio]);
      const measured = await runMeasured(`${suiteName}-tokio`, join("target", "release", suite.tokio), ["--csv"]);
      if (measured) resourceRows.push({ suite: suiteName, implementation: "tokio", runtime: "native", workers: "", ...measured });
    } catch (error) {
      console.error(`FAILED ${suiteName}-tokio: ${error.message}`);
      failures.push(`${suiteName}-tokio`);
    }
  }
}

if (selected.includes("scale") && !skipTokio) {
  try {
    await run("cargo", ["build", "--release", "--quiet", "--bin", "tokio-scale"]);
    for (const workers of workerCounts) {
      const label = `scale-tokio-w${workers}`;
      console.log(`\n===== ${label} =====`);
      const measured = await runMeasured(label, join("target", "release", "tokio-scale"), [
        "--workers", String(workers), "--duration-ms", String(durationMs), "--csv",
      ]);
      if (measured) resourceRows.push({ suite: "scale", implementation: "tokio", runtime: "native", workers, ...measured });
    }
  } catch (error) {
    console.error(`FAILED scale-tokio: ${error.message}`);
    failures.push("scale-tokio");
  }
}

await writeFile(join(outputDir, "env.json"), `${JSON.stringify(env, null, 2)}\n`, "utf8");

if (resourceRows.length > 0) {
  const columns = [
    "run_id", "suite", "implementation", "runtime", "workers",
    "elapsed_seconds", "cpu_percent", "max_rss_kb",
    "voluntary_context_switches", "involuntary_context_switches",
  ];
  const lines = resourceRows.map((row) => [
    runId, row.suite, row.implementation, row.runtime, row.workers,
    row.elapsed_seconds ?? "", (row.cpu_percent ?? "").replace("%", ""), row.max_rss_kb ?? "",
    row.voluntary_context_switches ?? "", row.involuntary_context_switches ?? "",
  ].join(","));
  await writeFile(join(outputDir, "resources.csv"), `${columns.join(",")}\n${lines.join("\n")}\n`, "utf8");
}

console.log(`\nresults: ${outputDir}`);
if (failures.length > 0) {
  console.error(`\n${failures.length} step(s) failed: ${failures.join(", ")}`);
  process.exitCode = 1;
}
