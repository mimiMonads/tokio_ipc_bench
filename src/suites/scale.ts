// Suite: scale
//
// Sustained throughput of a mixed workload as worker count grows, for knitting.
// Two other implementations run the identical workload so the three can be
// compared directly: `src/baselines/postmessage.ts` (stock worker_threads /
// Web Workers) and `rust/scale.rs` (tokio mpsc).
//
// This suite is normally launched by `scripts/bench.mjs`, which wraps it in
// `/usr/bin/time` to capture CPU, peak RSS and context switches — the costs
// that do not show up in a latency number. The `key=value` lines it prints on
// stdout are that harness's input, and every implementation prints the same set.

import "../shared/check-node.ts";
import { createPool, isMain, task } from "knitting";

import { timeForDuration } from "../shared/bench.ts";
import { describeEnv } from "../shared/env.ts";
import { printHeader, printRow } from "../shared/format.ts";
import { makeBytePayloads } from "../shared/payloads.ts";
import { createRun, opsPerSecond, writeRun, type Sample } from "../shared/report.ts";
import { flag, intOption, option } from "../shared/runtime.ts";

export const SUITE = "scale";
export const F64_PER_WORKER = 256;
export const BYTES_PER_WORKER = 32;
export const PAYLOAD_BYTES = 512;
export const WARMUP_BATCHES = 10;

export const echoF64 = task({ f: (value: number): number => value });
export const echoBytes = task({ f: (value: Uint8Array): Uint8Array => value });

type Topology = "steal" | "private-lanes" | "shared-no-steal" | "default";

const hostOptions = (topology: Topology): Record<string, unknown> | undefined => {
  switch (topology) {
    case "private-lanes": return { steal: false, dispatcher: "per-thread" };
    case "shared-no-steal": return { steal: false };
    case "steal": return { steal: true };
    case "default": return undefined;
  }
};

if (isMain) {
  const workers = intOption("--workers", 1);
  const durationMs = intOption("--duration-ms", 5_000);
  const topology = (option("--topology") ?? "default") as Topology;
  if (!["steal", "private-lanes", "shared-no-steal", "default"].includes(topology)) {
    throw new Error(`invalid --topology value: ${topology}`);
  }

  const report = createRun(SUITE);
  const f64Batch = F64_PER_WORKER * workers;
  const byteBatch = BYTES_PER_WORKER * workers;
  const opsPerIteration = f64Batch + byteBatch;
  const payloads = makeBytePayloads(PAYLOAD_BYTES);

  console.log(describeEnv(report.env));
  console.log(`suite:    ${SUITE} (workers=${workers}, topology=${topology}, duration=${durationMs}ms)`);

  const pool = createPool({ threads: workers, host: hostOptions(topology) })({ echoF64, echoBytes });
  let sink = 0;
  let turn = 0;

  try {
    const { stats, completedIterations, elapsedMs } = await timeForDuration(async () => {
      const numbers = new Array<Promise<number>>(f64Batch);
      for (let index = 0; index < f64Batch; index++) {
        numbers[index] = pool.call.echoF64(42 + ((turn + index) & 255));
      }
      const bytes = new Array<Promise<Uint8Array>>(byteBatch);
      for (let index = 0; index < byteBatch; index++) {
        bytes[index] = pool.call.echoBytes(payloads[(turn + index) % payloads.length]!);
      }
      const [numberResults, byteResults] = await Promise.all([Promise.all(numbers), Promise.all(bytes)]);
      for (const value of numberResults) sink ^= value | 0;
      for (const value of byteResults) sink ^= value.byteLength;
      turn++;
    }, durationMs, WARMUP_BATCHES);

    const sample: Sample = {
      suite: SUITE, implementation: "knitting",
      benchmark: `mixed echo (${F64_PER_WORKER} f64 + ${BYTES_PER_WORKER} x ${PAYLOAD_BYTES}B per worker)`,
      arm: topology,
      axisKind: "threads", axisValue: workers, axisLabel: `w=${workers}`,
      iterations: completedIterations, warmup: WARMUP_BATCHES,
      opsPerIteration, stats,
    };
    report.samples.push(sample);

    printHeader(`${SUITE}: ${workers} workers`, "topology");
    printRow(topology, stats, opsPerSecond(sample));

    // Shared protocol — every scale implementation prints exactly these keys.
    console.log(`completed_batches=${completedIterations}`);
    console.log(`f64_messages=${completedIterations * f64Batch}`);
    console.log(`byte_messages=${completedIterations * byteBatch}`);
    console.log(`payload_bytes=${PAYLOAD_BYTES}`);
    console.log(`elapsed_ms=${elapsedMs.toFixed(3)}`);
    console.log(`sink=${sink}`);
  } finally {
    await pool.shutdown();
  }

  if (!flag("--no-write")) console.log(`wrote: ${await writeRun(report, `w${workers}`)}`);
}
