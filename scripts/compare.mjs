// Compare two benchmark runs.
//
//   node scripts/compare.mjs <baseline-run> [candidate-run] [--metric avg|p50|p99|ops]
//
// Run arguments are either a `results/<runId>` path or a bare run id; the
// candidate defaults to the newest run present. Rows are joined on the columns
// that identify a measurement (suite, implementation, runtime, benchmark, arm,
// axis), so only like-for-like rows are compared and anything that exists on
// one side only is reported as added or removed rather than quietly dropped.
//
// The environment blocks are compared too. A different machine, runtime or
// knitting version does not block the comparison, but it is printed first,
// because it is usually the explanation for whatever the table shows.

import { readdir, readFile, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";

const RESULTS_ROOT = "results";

const VALUE_OPTIONS = new Set(["--metric"]);

const argv = process.argv.slice(2);
const options = new Map();
const positional = [];
for (let index = 0; index < argv.length; index++) {
  const arg = argv[index];
  if (VALUE_OPTIONS.has(arg)) options.set(arg, argv[++index]);
  else if (arg.startsWith("-")) options.set(arg, true);
  else positional.push(arg);
}
const flagValue = (name, fallback) => options.get(name) ?? fallback;

const METRICS = {
  avg: { column: "avg_ns", label: "avg", lowerIsBetter: true },
  p50: { column: "p50_ns", label: "p50", lowerIsBetter: true },
  p99: { column: "p99_ns", label: "p99", lowerIsBetter: true },
  ops: { column: "ops_per_second", label: "ops/s", lowerIsBetter: false },
};
const metricName = flagValue("--metric", "avg");
const metric = METRICS[metricName];
if (!metric) {
  console.error(`unknown --metric ${metricName}; expected one of ${Object.keys(METRICS).join(", ")}`);
  process.exit(1);
}

const listRuns = async () => {
  if (!existsSync(RESULTS_ROOT)) return [];
  const entries = await readdir(RESULTS_ROOT, { withFileTypes: true });
  return entries.filter((entry) => entry.isDirectory() && /^\d+$/.test(entry.name))
    .map((entry) => entry.name)
    .sort((left, right) => Number(left) - Number(right));
};

const resolveRun = async (value) => {
  if (!value) return null;
  const direct = value.includes("/") ? value : join(RESULTS_ROOT, value);
  if (existsSync(direct) && (await stat(direct)).isDirectory()) return direct;
  return null;
};

const parseCsv = (text) => {
  const [headerLine, ...lines] = text.trim().split(/\r?\n/);
  if (!headerLine) return [];
  const columns = headerLine.split(",");
  return lines.filter(Boolean).map((line) => {
    // Values may be quoted and contain commas.
    const values = [];
    let current = "";
    let quoted = false;
    for (let index = 0; index < line.length; index++) {
      const char = line[index];
      if (quoted) {
        if (char === '"' && line[index + 1] === '"') { current += '"'; index++; }
        else if (char === '"') quoted = false;
        else current += char;
      } else if (char === '"') quoted = true;
      else if (char === ",") { values.push(current); current = ""; }
      else current += char;
    }
    values.push(current);
    return Object.fromEntries(columns.map((column, index) => [column, values[index] ?? ""]));
  });
};

const loadRun = async (directory) => {
  const files = (await readdir(directory)).filter((name) => name.endsWith(".csv") && name !== "resources.csv");
  const rows = [];
  for (const file of files) rows.push(...parseCsv(await readFile(join(directory, file), "utf8")));
  let env = null;
  try { env = JSON.parse(await readFile(join(directory, "env.json"), "utf8")); } catch { /* older runs may lack it */ }
  return { directory, rows, env };
};

const key = (row) => [
  row.suite, row.implementation, row.runtime, row.benchmark, row.arm, row.axis_kind, row.axis_value,
].join(" | ");

const runs = await listRuns();
if (runs.length === 0) {
  console.error(`no runs found under ${RESULTS_ROOT}/`);
  process.exit(1);
}

const baselineDir = await resolveRun(positional[0]);
if (!baselineDir) {
  console.error(`usage: node scripts/compare.mjs <baseline-run> [candidate-run] [--metric avg|p50|p99|ops]\n\navailable runs:\n${runs.map((run) => `  ${run}`).join("\n")}`);
  process.exit(1);
}
const candidateDir = (await resolveRun(positional[1])) ?? join(RESULTS_ROOT, runs[runs.length - 1]);

const baseline = await loadRun(baselineDir);
const candidate = await loadRun(candidateDir);

console.log(`baseline:  ${baselineDir}  (${baseline.rows.length} rows)`);
console.log(`candidate: ${candidateDir}  (${candidate.rows.length} rows)`);

// ── Environment drift ──
if (baseline.env && candidate.env) {
  const fields = [
    ["machine", (env) => env.machine],
    ["os", (env) => `${env.os.platform} ${env.os.release}`],
    ["runtime", (env) => `${env.runtime.id} ${env.runtime.version}`],
    ["knitting", (env) => env.knittingVersion],
    ["bench commit", (env) => `${env.benchCommit ?? "unknown"}${env.benchDirty ? " (dirty)" : ""}`],
  ];
  const drift = fields
    .map(([label, read]) => [label, read(baseline.env), read(candidate.env)])
    .filter(([, left, right]) => left !== right);
  if (drift.length > 0) {
    console.log("\nenvironment differs between these runs:");
    for (const [label, left, right] of drift) console.log(`  ${label.padEnd(14)} ${left}  ->  ${right}`);
  }
}

const baselineRows = new Map(baseline.rows.map((row) => [key(row), row]));
const candidateRows = new Map(candidate.rows.map((row) => [key(row), row]));

const compared = [];
for (const [rowKey, candidateRow] of candidateRows) {
  const baselineRow = baselineRows.get(rowKey);
  if (!baselineRow) continue;
  const before = Number(baselineRow[metric.column]);
  const after = Number(candidateRow[metric.column]);
  if (!Number.isFinite(before) || !Number.isFinite(after) || before === 0) continue;
  const change = (after - before) / before;
  // Normalize so a positive number always means "better".
  const improvement = metric.lowerIsBetter ? -change : change;
  // Display puts arm and axis first: they are what differs between rows, and a
  // key truncated from the left renders `doorbell:on` and `doorbell:off`
  // identically.
  const runtime = candidateRow.runtime.split(" ")[0];
  const display = `${candidateRow.arm} @${candidateRow.axis_label} · ${runtime} · ${candidateRow.benchmark}`;
  compared.push({ rowKey, display, before, after, change, improvement });
}

const added = [...candidateRows.keys()].filter((rowKey) => !baselineRows.has(rowKey));
const removed = [...baselineRows.keys()].filter((rowKey) => !candidateRows.has(rowKey));

const fmt = (value) => metric.lowerIsBetter
  ? (value >= 1e6 ? `${(value / 1e6).toFixed(2)}ms` : value >= 1e3 ? `${(value / 1e3).toFixed(2)}µs` : `${value.toFixed(0)}ns`)
  : (value >= 1e6 ? `${(value / 1e6).toFixed(2)}M/s` : `${(value / 1e3).toFixed(1)}k/s`);

compared.sort((left, right) => left.improvement - right.improvement);

console.log(`\nmetric: ${metric.label}  (${compared.length} rows matched)`);
if (compared.length > 0) {
  const width = Math.min(70, Math.max(30, ...compared.map((row) => row.display.length)));
  console.log(`\n${"measurement".padEnd(width + 2)}${"baseline".padStart(11)}${"candidate".padStart(11)}${"change".padStart(10)}`);
  console.log("-".repeat(width + 34));
  for (const row of compared) {
    const sign = row.improvement >= 0 ? "+" : "";
    const marker = Math.abs(row.improvement) < 0.05 ? " " : row.improvement > 0 ? "▲" : "▼";
    const label = row.display.length > width ? `${row.display.slice(0, width - 1)}…` : row.display;
    console.log(
      `${marker} ${label.padEnd(width)}${fmt(row.before).padStart(11)}${fmt(row.after).padStart(11)}${`${sign}${(row.improvement * 100).toFixed(1)}%`.padStart(10)}`,
    );
  }
  const meaningful = compared.filter((row) => Math.abs(row.improvement) >= 0.05);
  const better = meaningful.filter((row) => row.improvement > 0).length;
  const worse = meaningful.length - better;
  console.log(`\n${better} better, ${worse} worse, ${compared.length - meaningful.length} within ±5% (noise on most machines)`);
}

// A partial run (one suite, one runtime) legitimately misses most rows, so the
// full list is only useful when it is short.
const LIST_LIMIT = 12;
const summarizeMissing = (label, keys, sign) => {
  if (keys.length === 0) return;
  const shown = keys.slice(0, LIST_LIMIT).map((row) => `  ${sign} ${row}`).join("\n");
  const rest = keys.length > LIST_LIMIT ? `\n  … and ${keys.length - LIST_LIMIT} more` : "";
  console.log(`\n${keys.length} row(s) only in ${label}:\n${shown}${rest}`);
};
summarizeMissing("candidate", added, "+");
summarizeMissing("baseline", removed, "-");
