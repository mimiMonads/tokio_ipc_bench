// Measurement core: time a repeated operation and summarize the distribution.

import { nowNs } from "./runtime.ts";
import type { Sample, Stats } from "./report.ts";

export const BATCH_SIZES = [1, 10, 100] as const;
export const ITERATIONS = 500;
export const WARMUP = 50;
export const WARMUP_N1 = 200;

/** Single calls are noisier and cheaper, so they get a longer warmup. */
export const warmupIters = (batch: number): number => (batch === 1 ? WARMUP_N1 : WARMUP);

export const summarize = (samples: number[]): Stats => {
  samples.sort((left, right) => left - right);
  const length = samples.length;
  const at = (percentile: number) => samples[Math.min(length - 1, Math.floor((length * percentile) / 100))]!;
  return {
    avgNs: samples.reduce((sum, value) => sum + value, 0) / length,
    minNs: samples[0]!,
    p50Ns: at(50),
    p75Ns: at(75),
    p99Ns: at(99),
    maxNs: samples[length - 1]!,
  };
};

export type TimedOptions = {
  iterations?: number;
  warmup?: number;
  /**
   * Runs before each iteration and is *not* timed. Use it to put the system
   * into the state under test — an idle gap, a cache flush — without charging
   * the setup to the measurement.
   */
  beforeEach?: () => Promise<void>;
};

/** Run `operation` warmup+measured times, returning the measured distribution. */
export const timeOperation = async (
  operation: () => Promise<void>,
  { iterations = ITERATIONS, warmup = WARMUP, beforeEach }: TimedOptions = {},
): Promise<Stats> => {
  const samples: number[] = [];
  for (let index = 0; index < iterations + warmup; index++) {
    if (beforeEach) await beforeEach();
    const start = nowNs();
    await operation();
    const elapsedNs = Number(nowNs() - start);
    if (index >= warmup) samples.push(elapsedNs);
  }
  return summarize(samples);
};

/**
 * Run `operation` for a wall-clock budget instead of a fixed count. Used by the
 * throughput suites, where the interesting quantity is how much work fits in a
 * fixed window; the per-iteration distribution is still recorded.
 */
export const timeForDuration = async (
  operation: () => Promise<void>,
  durationMs: number,
  warmup: number,
): Promise<{ stats: Stats; completedIterations: number; elapsedMs: number }> => {
  for (let index = 0; index < warmup; index++) await operation();

  const samples: number[] = [];
  const startedAt = performance.now();
  while (performance.now() - startedAt < durationMs) {
    const start = nowNs();
    await operation();
    samples.push(Number(nowNs() - start));
  }
  // Stop the measurement window before sorting and reducing the samples.
  const elapsedMs = performance.now() - startedAt;
  return {
    stats: summarize(samples),
    completedIterations: samples.length,
    elapsedMs,
  };
};

export type RecordArgs = Omit<Sample, "stats"> & { stats: Stats };

export const record = (samples: Sample[], sample: RecordArgs): Sample => {
  samples.push(sample);
  return sample;
};
