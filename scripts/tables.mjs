// Render a run's CSVs as the markdown tables used in README.md.
//
//   node scripts/tables.mjs [runId] > tables.md
//
// The README numbers are generated, not transcribed, so they can be rebuilt
// from the committed CSVs and checked against them.

import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

const RESULTS_ROOT = "results";

const parseCsv = (text) => {
  const [headerLine, ...lines] = text.trim().split(/\r?\n/);
  if (!headerLine) return [];
  const columns = headerLine.split(",");
  return lines.filter(Boolean).map((line) => {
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

const fmtNs = (ns) => {
  const value = Number(ns);
  if (!Number.isFinite(value)) return "—";
  if (value >= 1e9) return `${(value / 1e9).toFixed(2)} s`;
  if (value >= 1e6) return `${(value / 1e6).toFixed(2)} ms`;
  if (value >= 1e3) return `${(value / 1e3).toFixed(1)} µs`;
  return `${value.toFixed(0)} ns`;
};

const fmtRate = (perSecond) => {
  const value = Number(perSecond);
  if (!Number.isFinite(value) || value === 0) return "—";
  if (value >= 1e6) return `${(value / 1e6).toFixed(2)}M/s`;
  if (value >= 1e3) return `${(value / 1e3).toFixed(0)}k/s`;
  return `${value.toFixed(0)}/s`;
};

const table = (headers, rows) => {
  if (rows.length === 0) return "_no rows_\n";
  const lines = [
    `| ${headers.join(" | ")} |`,
    `| ${headers.map(() => "---").join(" | ")} |`,
    ...rows.map((row) => `| ${row.join(" | ")} |`),
  ];
  return `${lines.join("\n")}\n`;
};

const runId = process.argv[2] ?? (await (async () => {
  const entries = await readdir(RESULTS_ROOT, { withFileTypes: true });
  const runs = entries.filter((entry) => entry.isDirectory() && /^\d+$/.test(entry.name)).map((entry) => entry.name);
  runs.sort((left, right) => Number(left) - Number(right));
  return runs.at(-1);
})());

const directory = join(RESULTS_ROOT, runId);
if (!existsSync(directory)) {
  console.error(`no such run: ${directory}`);
  process.exit(1);
}

const files = (await readdir(directory)).filter((name) => name.endsWith(".csv") && name !== "resources.csv");
const rows = [];
for (const file of files) rows.push(...parseCsv(await readFile(join(directory, file), "utf8")));

const env = JSON.parse(await readFile(join(directory, "env.json"), "utf8"));

// Suites record what they skipped and why. Those notes belong next to the
// numbers, not only in the JSON — a skipped arm is part of the result.
const noteFiles = (await readdir(directory)).filter((name) => name.endsWith(".json") && name !== "env.json");
const notes = new Set();
for (const file of noteFiles) {
  try {
    const report = JSON.parse(await readFile(join(directory, file), "utf8"));
    for (const note of report.notes ?? []) notes.add(note);
  } catch { /* a partial run may hold an unfinished file */ }
}

/** Short label for the thing that produced a row. */
const impl = (row) => row.implementation === "tokio"
  ? "tokio"
  : `${row.implementation === "knitting" ? "knitting" : row.implementation}/${row.runtime.split(" ")[0]}`;

const of = (suite, benchmark) => rows.filter((row) => row.suite === suite && row.benchmark === benchmark);
const uniq = (values) => [...new Set(values)];
const bySortedAxis = (subset) => uniq(subset.map((row) => Number(row.axis_value))).sort((a, b) => a - b);

const sections = [];

// ── Machine block ──
sections.push(`### Environment

| | |
| --- | --- |
| machine | ${env.machine} |
| os | ${env.os.platform} ${env.os.release} ${env.os.arch} |
| memory | ${(env.memoryBytes / 1024 ** 3).toFixed(1)} GiB |
| knitting | ${env.knittingVersion} |
| bench commit | ${env.benchCommit ?? "unknown"}${env.benchDirty ? " (dirty)" : ""} |
| run id | ${runId} |
${notes.size === 0 ? "" : `\nRecorded by the suites during this run:\n\n${[...notes].map((note) => `- ${note}`).join("\n")}\n`}`);

// ── Latency: batch benchmarks ──
const latencyBenchmarks = uniq(rows.filter((row) => row.suite === "latency" && row.axis_kind === "batch").map((row) => row.benchmark));
for (const benchmark of latencyBenchmarks) {
  const subset = of("latency", benchmark);
  const batches = bySortedAxis(subset);
  const implementations = uniq(subset.map(impl));
  const body = implementations.map((name) => [
    name,
    ...batches.map((batch) => {
      const row = subset.find((candidate) => impl(candidate) === name && Number(candidate.axis_value) === batch);
      return row ? fmtNs(row.avg_ns) : "—";
    }),
    subset.find((candidate) => impl(candidate) === name)?.arm ?? "",
  ]);
  sections.push(`### ${benchmark}\n\nwhole-batch latency, avg\n\n${table(["", ...batches.map((batch) => `n=${batch}`), "mechanism"], body)}`);
}

// ── Latency: size sweeps ──
for (const benchmark of uniq(rows.filter((row) => row.suite === "latency" && row.axis_kind === "size_bytes").map((row) => row.benchmark))) {
  const subset = of("latency", benchmark);
  const sizes = bySortedAxis(subset);
  const implementations = uniq(subset.map(impl));
  const label = (bytes) => bytes >= 1024 * 1024 ? `${bytes / 1024 ** 2} MiB` : bytes >= 1024 ? `${bytes / 1024} KiB` : `${bytes} B`;
  const body = implementations.map((name) => [
    name,
    ...sizes.map((size) => {
      const row = subset.find((candidate) => impl(candidate) === name && Number(candidate.axis_value) === size);
      return row ? fmtNs(row.avg_ns) : "—";
    }),
  ]);
  for (let index = 0; index < implementations.length; index++) {
    body[index].push(subset.find((row) => impl(row) === implementations[index])?.arm ?? "");
  }
  sections.push(`### ${benchmark}\n\nwhole-batch latency, avg\n\n${table(["", ...sizes.map(label), "mechanism"], body)}`);
}

// ── Types: payload type cost. Types are rows, batch sizes are columns. ──
const typeRows = rows.filter((row) => row.suite === "types");
if (typeRows.length > 0) {
  for (const runtime of uniq(typeRows.map((row) => row.runtime.split(" ")[0]))) {
    const subset = typeRows.filter((row) => row.runtime.startsWith(runtime));
    const batches = bySortedAxis(subset);
    const arms = uniq(subset.map((row) => row.arm));
    const body = arms.map((arm) => [
      `\`${arm}\``,
      ...batches.flatMap((batch) => {
        const row = subset.find((candidate) => candidate.arm === arm && Number(candidate.axis_value) === batch);
        return row ? [fmtNs(row.avg_ns), fmtRate(row.ops_per_second)] : ["—", "—"];
      }),
    ]);
    const headers = ["type", ...batches.flatMap((batch) => [`n=${batch} avg`, `n=${batch} ops/s`])];
    sections.push(`### payload type cost — ${runtime}\n\n${table(headers, body)}`);
  }
}

// ── Batching / transports: arms are rows, batch sizes are columns. ──
for (const suite of ["batching", "transports"]) {
  const suiteRows = rows.filter((row) => row.suite === suite);
  if (suiteRows.length === 0) continue;
  for (const benchmark of uniq(suiteRows.map((row) => row.benchmark))) {
    for (const runtime of uniq(suiteRows.map((row) => row.runtime.split(" ")[0]))) {
      const subset = suiteRows.filter((row) => row.benchmark === benchmark && row.runtime.startsWith(runtime));
      if (subset.length === 0) continue;
      const batches = bySortedAxis(subset);
      const arms = uniq(subset.map((row) => row.arm));
      const body = arms.map((arm) => [
        `\`${arm}\``,
        ...batches.map((batch) => {
          const row = subset.find((candidate) => candidate.arm === arm && Number(candidate.axis_value) === batch);
          return row ? fmtRate(row.ops_per_second) : "—";
        }),
      ]);
      sections.push(`### ${benchmark} — ${runtime}\n\nround trips per second, higher is better\n\n${table(["", ...batches.map((batch) => `n=${batch}`)], body)}`);
    }
  }
}

// ── Steal ──
const stealRows = rows.filter((row) => row.suite === "steal");
if (stealRows.length > 0) {
  const runtimes = uniq(stealRows.map((row) => row.runtime.split(" ")[0]));
  for (const runtime of runtimes) {
    const subset = stealRows.filter((row) => row.runtime.startsWith(runtime));
    const threads = bySortedAxis(subset);
    const arms = uniq(subset.map((row) => row.arm));
    const body = arms.map((arm) => [
      `\`${arm}\``,
      ...threads.map((count) => {
        const row = subset.find((candidate) => candidate.arm === arm && Number(candidate.axis_value) === count);
        return row ? fmtRate(row.ops_per_second) : "—";
      }),
    ]);
    sections.push(`### steal topology — ${runtime}\n\nround trips per second, higher is better\n\n${table(["topology", ...threads.map((count) => `${count} workers`)], body)}`);
  }
}

// ── Doorbell ──
const doorbellRows = rows.filter((row) => row.suite === "doorbell");
if (doorbellRows.length > 0) {
  const benchmarks = uniq(doorbellRows.map((row) => row.benchmark));
  const runtimes = uniq(doorbellRows.map((row) => row.runtime.split(" ")[0]));
  for (const runtime of runtimes) {
    const subset = doorbellRows.filter((row) => row.runtime.startsWith(runtime));
    const arms = uniq(subset.map((row) => row.arm));
    const body = arms.map((arm) => [
      `\`${arm}\``,
      ...benchmarks.map((benchmark) => {
        const row = subset.find((candidate) => candidate.arm === arm && candidate.benchmark === benchmark);
        return row ? fmtNs(row.avg_ns) : "—";
      }),
    ]);
    sections.push(`### doorbell — ${runtime}\n\nlatency, avg\n\n${table(["", ...benchmarks], body)}`);
  }
}

// ── Shared bytes ──
const sharedRows = rows.filter((row) => row.suite === "shared-bytes");
if (sharedRows.length > 0) {
  const benchmarks = uniq(sharedRows.map((row) => row.benchmark));
  const runtimes = uniq(sharedRows.map((row) => row.runtime.split(" ")[0]));
  for (const benchmark of benchmarks) {
    for (const runtime of runtimes) {
      const subset = sharedRows.filter((row) => row.benchmark === benchmark && row.runtime.startsWith(runtime));
      if (subset.length === 0) continue;
      const sizes = bySortedAxis(subset);
      const arms = uniq(subset.map((row) => row.arm));
      const label = (bytes) => bytes >= 1024 * 1024 ? `${bytes / 1024 ** 2} MiB` : `${bytes / 1024} KiB`;
      const body = arms.map((arm) => [
        `\`${arm}\``,
        ...sizes.map((size) => {
          const row = subset.find((candidate) => candidate.arm === arm && Number(candidate.axis_value) === size);
          return row ? fmtNs(row.avg_ns) : "—";
        }),
      ]);
      sections.push(`### ${benchmark} — ${runtime}\n\nlatency for ${subset[0].ops_per_iteration} calls in flight, avg\n\n${table(["", ...sizes.map(label)], body)}`);
    }
  }
}

// ── Scale ──
const scaleRows = rows.filter((row) => row.suite === "scale");
if (scaleRows.length > 0) {
  const workers = bySortedAxis(scaleRows);
  // postMessage runs two modes, so the arm has to be part of the row identity
  // or copy and transfer collapse into whichever was found first.
  const scaleLabel = (row) => row.implementation === "postmessage"
    ? `${row.arm}/${row.runtime.split(" ")[0]}`
    : impl(row);
  const implementations = uniq(scaleRows.map(scaleLabel));
  const body = implementations.map((name) => [
    name,
    ...workers.map((count) => {
      const row = scaleRows.find((candidate) => scaleLabel(candidate) === name && Number(candidate.axis_value) === count);
      return row ? fmtRate(row.ops_per_second) : "—";
    }),
  ]);
  sections.push(`### scale\n\nround trips per second, higher is better\n\n${table(["", ...workers.map((count) => `${count} workers`)], body)}`);
}

// ── Resources ──
const resourcesPath = join(directory, "resources.csv");
if (existsSync(resourcesPath)) {
  const resourceRows = parseCsv(await readFile(resourcesPath, "utf8")).filter((row) => row.suite === "scale");
  if (resourceRows.length > 0) {
    const body = resourceRows.map((row) => [
      `${row.implementation}${row.runtime === "native" ? "" : `/${row.runtime}`}`,
      row.workers,
      `${Number(row.cpu_percent).toFixed(0)}%`,
      `${(Number(row.max_rss_kb) / 1024).toFixed(0)} MiB`,
      row.voluntary_context_switches,
    ]);
    sections.push(`### scale — cost\n\nmeasured by \`/usr/bin/time\` around the whole process\n\n${table(["", "workers", "cpu", "peak rss", "voluntary ctx switches"], body)}`);
  }
}

console.log(sections.join("\n"));
