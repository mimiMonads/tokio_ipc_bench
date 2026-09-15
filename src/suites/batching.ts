// Suite: batching
//
// What happens to per-call cost as more calls are put in flight together.
// A single call pays the full round trip; a batch amortises the wake and the
// dispatch across every call in it, so the interesting column is `ops/s` rather
// than the latency of the batch.
//
// Both transports run the identical loop, so the rows are directly comparable:
//
//   knitting       pool.call.echo(...) x n, awaited together
//   postmessage    worker.postMessage(...) x n, awaited together
//
// The knitting docs describe this as "latency as calls grow"; this is that
// measurement with the baseline in the same table.

import "../shared/check-node.ts";
import { createPool, isMain, task } from "knitting";

import { summarize } from "../shared/bench.ts";
import { createWorkerPool } from "../baselines/worker-pool.ts";
import { describeEnv } from "../shared/env.ts";
import { fmtBinaryBytes, printHeader, printRow } from "../shared/format.ts";
import { createRun, opsPerSecond, writeRun, type Sample } from "../shared/report.ts";
import { flag, intOption, listOption, nowNs } from "../shared/runtime.ts";

const SUITE = "batching";
const DEFAULT_BATCHES = [1, 10, 50, 100, 500, 1000];
const STRING_BYTES = 64;
const BYTES_PAYLOAD = 1024;
const WARMUP_FRACTION = 10;

/** Large batches are expensive per iteration, so they get proportionally fewer. */
const iterationsFor = (batch: number): number =>
  Math.max(30, Math.min(300, Math.floor(30_000 / batch)));

export const echoString = task({ f: (value: string): string => value });
export const echoBytes = task({ f: (value: Uint8Array): Uint8Array => value });

const makeAscii = (bytes: number): string => "x".repeat(bytes);

if (isMain) {
  const threads = intOption("--threads", 1);
  const batches = listOption("--batches", DEFAULT_BATCHES);
  const report = createRun(SUITE);

  console.log(describeEnv(report.env));
  console.log(`suite:    ${SUITE} (threads=${threads}, batches=${batches.join(",")})`);

  const pool = createPool({ threads })({ echoString, echoBytes });
  const workerPool = createWorkerPool(threads);
  const stringPayload = makeAscii(STRING_BYTES);
  const bytesPayload = new Uint8Array(BYTES_PAYLOAD).fill(0xAB);
  let sink = 0;

  const measure = async (
    benchmark: string,
    arm: string,
    batch: number,
    call: () => Promise<unknown>,
  ): Promise<void> => {
    const iterations = iterationsFor(batch);
    const warmup = Math.max(5, Math.floor(iterations / WARMUP_FRACTION));
    const durations: number[] = [];

    for (let index = 0; index < iterations + warmup; index++) {
      const start = nowNs();
      const jobs = new Array<Promise<unknown>>(batch);
      for (let job = 0; job < batch; job++) jobs[job] = call();
      for (const value of await Promise.all(jobs)) sink ^= value === undefined ? 0 : 1;
      if (index >= warmup) durations.push(Number(nowNs() - start));
    }

    const sample: Sample = {
      suite: SUITE,
      implementation: arm === "knitting" ? "knitting" : "postmessage",
      benchmark, arm,
      axisKind: "batch", axisValue: batch, axisLabel: `n=${batch}`,
      iterations, warmup, opsPerIteration: batch, stats: summarize(durations),
    };
    report.samples.push(sample);
    printRow(`${arm} n=${batch}`, sample.stats, opsPerSecond(sample));
  };

  try {
    await new Promise((resolve) => setTimeout(resolve, 50));

    const stringBenchmark = `string echo (${STRING_BYTES} B) as calls grow`;
    printHeader(`${SUITE}: ${stringBenchmark}`, "arm / batch");
    for (const batch of batches) {
      await measure(stringBenchmark, "knitting", batch, () => pool.call.echoString(stringPayload));
    }
    for (const batch of batches) {
      await measure(stringBenchmark, "postmessage", batch, () => workerPool.call(stringPayload));
    }

    const bytesBenchmark = `bytes echo (${fmtBinaryBytes(BYTES_PAYLOAD)}) as calls grow`;
    printHeader(`${SUITE}: ${bytesBenchmark}`, "arm / batch");
    for (const batch of batches) {
      await measure(bytesBenchmark, "knitting", batch, () => pool.call.echoBytes(bytesPayload));
    }
    for (const batch of batches) {
      await measure(bytesBenchmark, "postmessage", batch, () => workerPool.call(bytesPayload));
    }
  } finally {
    await Promise.all([pool.shutdown(), workerPool.terminate()]);
  }

  if (!flag("--no-write")) console.log(`\nwrote: ${await writeRun(report)}`);
  if (sink === Number.MIN_SAFE_INTEGER) console.log("unreachable", sink);
}
