// Suite: latency
//
// Round-trip latency of an echo call — main -> worker -> main — for the three
// transport paths a payload can take, plus a size sweep showing where the copy
// path starts to dominate.
//
//   f64                   primitive, encoded inline in the call header: no payload
//                         buffer is touched, so this is scheduling cost alone.
//   Uint8Array            spills into the shared payload buffer and is copied
//                         in both directions.
//   ProcessSharedBuffer   OS shared memory; only the fd reference (~40 B) moves.
//
// Baseline: rust/latency.rs runs the same three shapes over tokio mpsc.

import "../shared/check-node.ts"; // must stay first: gates unsupported Node ABIs before the addon loads
import { createPool, isMain, task } from "knitting";
import { ProcessSharedBuffer } from "knitting/process-shared-buffer";

import { BATCH_SIZES, ITERATIONS, summarize, timeOperation, warmupIters } from "../shared/bench.ts";
import { fmtBinaryBytes, printHeader, printRow } from "../shared/format.ts";
import { makeBytePayloads, makePsbPayloads, powerOfTwoBytes } from "../shared/payloads.ts";
import { createRun, opsPerSecond, writeRun, type Sample } from "../shared/report.ts";
import { describeEnv } from "../shared/env.ts";
import { flag, intOption, nowNs } from "../shared/runtime.ts";

const SUITE = "latency";
const PAYLOAD_BYTES = 1024 * 1024;
const SWEEP_BATCH = 100;
const SWEEP_MIN_BYTES = 8;
const ARC_SWEEP_MAX_BYTES = 512;
const ARC_PAYLOAD_INITIAL_BYTES = 16 * 1024;
const ARC_PAYLOAD_MAX_BYTES = 256 * 1024;

// Benchmark names are shared with rust/latency.rs so knitting rows and tokio
// rows join on `benchmark`; the `arm` column names the mechanism each side used.
const BENCH_F64 = "f64 echo";
const BENCH_BYTES = `bytes echo (${fmtBinaryBytes(PAYLOAD_BYTES)})`;
const BENCH_ZERO_COPY = `zero-copy echo (${fmtBinaryBytes(PAYLOAD_BYTES)})`;
const BENCH_SWEEP = `bytes size sweep (batch=${SWEEP_BATCH})`;
const BENCH_SMALL_SWEEP = `small sweep (batch=${SWEEP_BATCH})`;

/**
 * Iterations for one sweep step. A step moves `bytes * SWEEP_BATCH` per
 * iteration, so a fixed 500 would push ~50 GB through the transport at 1 MiB
 * and dominate the run without making the row any more stable. The budget caps
 * total bytes moved per step instead; the count used is recorded per row.
 */
const SWEEP_BYTE_BUDGET = 4 * 1024 * 1024 * 1024;
const sweepIterations = (bytes: number): number =>
  Math.max(50, Math.min(ITERATIONS, Math.floor(SWEEP_BYTE_BUDGET / (bytes * SWEEP_BATCH))));

export const echoF64 = task({ f: (value: number): number => value });
export const echoBytes = task({ f: (value: Uint8Array): Uint8Array => value });
export const echoProcessSharedBuffer = task({
  f: (value: ProcessSharedBuffer): ProcessSharedBuffer => value,
});

let sink = 0;

if (isMain) {
  const threads = intOption("--threads", 1);
  const report = createRun(SUITE);
  const samples: Sample[] = report.samples;

  const add = (
    benchmark: string,
    arm: string,
    axisKind: Sample["axisKind"],
    axisValue: number,
    axisLabel: string,
    warmup: number,
    opsPerIteration: number,
    stats: Sample["stats"],
    iterations = ITERATIONS,
  ): void => {
    const sample: Sample = {
      suite: SUITE, implementation: "knitting", benchmark, arm,
      axisKind, axisValue, axisLabel,
      iterations, warmup, opsPerIteration, stats,
    };
    samples.push(sample);
    printRow(axisLabel, stats, opsPerSecond(sample));
  };

  console.log(describeEnv(report.env));
  console.log(`suite:    ${SUITE} (threads=${threads})`);

  const pool = createPool({ threads })({ echoF64, echoBytes, echoProcessSharedBuffer });
  // Let the worker threads spawn and settle so the first batch does not pay startup.
  await new Promise((resolve) => setTimeout(resolve, 50));

  const bytePayloads = makeBytePayloads(PAYLOAD_BYTES);
  const psbPayloads = makePsbPayloads(PAYLOAD_BYTES);

  const runBatched = async (
    benchmark: string,
    arm: string,
    makeOperation: (batch: number) => () => Promise<void>,
  ): Promise<void> => {
    printHeader(benchmark, "batch");
    for (const batch of BATCH_SIZES) {
      const warmup = warmupIters(batch);
      const stats = await timeOperation(makeOperation(batch), { iterations: ITERATIONS, warmup });
      add(benchmark, arm, "batch", batch, `n=${batch}`, warmup, batch, stats);
    }
  };

  try {
    await runBatched(BENCH_F64, "inline-header", (batch) => async () => {
      const jobs = new Array<Promise<number>>(batch);
      for (let index = 0; index < batch; index++) jobs[index] = pool.call.echoF64(42);
      for (const value of await Promise.all(jobs)) sink ^= value | 0;
    });

    await runBatched(BENCH_BYTES, "payload-copy", (batch) => {
      let turn = 0;
      return async () => {
        const jobs = new Array<Promise<Uint8Array>>(batch);
        for (let index = 0; index < batch; index++) {
          jobs[index] = pool.call.echoBytes(bytePayloads[(turn + index) % bytePayloads.length]!);
        }
        for (const value of await Promise.all(jobs)) sink ^= value.byteLength;
        turn++;
      };
    });

    await runBatched(BENCH_ZERO_COPY, "ProcessSharedBuffer", (batch) => {
      let turn = 0;
      return async () => {
        const jobs = new Array<Promise<ProcessSharedBuffer>>(batch);
        for (let index = 0; index < batch; index++) {
          jobs[index] = pool.call.echoProcessSharedBuffer(psbPayloads[(turn + index) % psbPayloads.length]!);
        }
        for (const value of await Promise.all(jobs)) sink ^= value.byteLength;
        turn++;
      };
    });

    // Size sweep: where the copy path starts to dominate scheduling cost.
    const sweep = async (
      benchmark: string,
      arm: string,
      call: (payload: Uint8Array) => Promise<Uint8Array>,
      sizes: number[],
    ): Promise<void> => {
      printHeader(benchmark, "size");
      const warmup = warmupIters(SWEEP_BATCH);
      for (const bytes of sizes) {
        const iterations = sweepIterations(bytes);
        const payloads = makeBytePayloads(bytes);
        const durations: number[] = [];
        let turn = 0;
        for (let index = 0; index < iterations + warmup; index++) {
          const start = nowNs();
          const jobs = new Array<Promise<Uint8Array>>(SWEEP_BATCH);
          for (let job = 0; job < SWEEP_BATCH; job++) {
            jobs[job] = call(payloads[(turn + job) % payloads.length]!);
          }
          for (const value of await Promise.all(jobs)) sink ^= value.byteLength;
          if (index >= warmup) durations.push(Number(nowNs() - start));
          turn++;
        }
        add(benchmark, arm, "size_bytes", bytes, fmtBinaryBytes(bytes), warmup, SWEEP_BATCH, summarize(durations), iterations);
      }
    };

    await sweep(
      BENCH_SWEEP,
      "payload-copy",
      (payload) => pool.call.echoBytes(payload),
      powerOfTwoBytes(SWEEP_MIN_BYTES, PAYLOAD_BYTES),
    );

    // Small-payload sweep sized to match the tokio Arc sweep, so the two can be
    // compared by mechanism. This is copy versus Arc sharing, not an isolated
    // scheduler comparison; the regular bytes sweep supplies the copy/copy rows.
    const arcComparePool = createPool({
      threads,
      payload: {
        payloadInitialBytes: ARC_PAYLOAD_INITIAL_BYTES,
        payloadMaxByteLength: ARC_PAYLOAD_MAX_BYTES,
      },
    })({ echoBytes });
    try {
      await sweep(
        BENCH_SMALL_SWEEP,
        "payload-copy-small-arena",
        (payload) => arcComparePool.call.echoBytes(payload),
        powerOfTwoBytes(SWEEP_MIN_BYTES, ARC_SWEEP_MAX_BYTES),
      );
    } finally {
      await arcComparePool.shutdown();
    }
  } finally {
    await pool.shutdown();
  }

  if (!flag("--no-write")) console.log(`\nwrote: ${await writeRun(report)}`);
  if (sink === Number.MIN_SAFE_INTEGER) console.log("unreachable", sink);
}
