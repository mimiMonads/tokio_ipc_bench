// Console table formatting. Suites print as they go so a long run is readable
// while it is still running; the CSV/JSON files are the durable output.

import type { Stats } from "./report.ts";

const LABEL_WIDTH = 22;
const VALUE_WIDTH = 12;

export const fmtNs = (ns: number): string => {
  if (ns >= 1_000_000_000) return `${(ns / 1_000_000_000).toFixed(2)} s`;
  if (ns >= 1_000_000) return `${(ns / 1_000_000).toFixed(2)} ms`;
  if (ns >= 1_000) return `${(ns / 1_000).toFixed(2)} µs`;
  return `${ns.toFixed(2)} ns`;
};

export const fmtBinaryBytes = (bytes: number): string => {
  if (bytes >= 1024 * 1024) return `${bytes / (1024 * 1024)} MiB`;
  if (bytes >= 1024) return `${bytes / 1024} KiB`;
  return `${bytes} B`;
};

export const fmtRate = (perSecond: number): string => {
  if (perSecond >= 1e6) return `${(perSecond / 1e6).toFixed(2)}M/s`;
  if (perSecond >= 1e3) return `${(perSecond / 1e3).toFixed(1)}k/s`;
  return `${perSecond.toFixed(0)}/s`;
};

export const printHeader = (title: string, label = "arm"): void => {
  console.log(`\n--- ${title} ---`);
  console.log(
    `${label.padEnd(LABEL_WIDTH)}${["avg", "min", "p50", "p99", "max", "ops/s"].map((column) => column.padStart(VALUE_WIDTH)).join("")}`,
  );
  console.log("-".repeat(LABEL_WIDTH + VALUE_WIDTH * 6));
};

export const printRow = (label: string, stats: Stats, perSecond: number): void => {
  console.log(
    label.padEnd(LABEL_WIDTH) +
      [fmtNs(stats.avgNs), fmtNs(stats.minNs), fmtNs(stats.p50Ns), fmtNs(stats.p99Ns), fmtNs(stats.maxNs), fmtRate(perSecond)]
        .map((value) => value.padStart(VALUE_WIDTH))
        .join(""),
  );
};
