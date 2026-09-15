// Baseline: postMessage
//
// The same mixed workload as `src/suites/scale.ts`, over the platform's own
// worker messaging instead of knitting. This is the baseline a JS reader is
// actually choosing against, so it prints the identical `key=value` protocol
// and is driven by the same harness.
//
// Two modes, because postMessage has two honest shapes:
//
//   copy      structured clone in both directions. This matches the knitting
//             echo semantics, where the payload is materialized on each side.
//   transfer  the ArrayBuffer is transferred both ways, so no bytes are copied
//             — but the sender's buffer is detached, so this arm allocates a fresh one
//             per call (it does not recycle returned buffers). That allocation is part of the cost and is
//             inside the timed region.

import { timeForDuration } from "../shared/bench.ts";
import { describeEnv } from "../shared/env.ts";
import { printHeader, printRow } from "../shared/format.ts";
import { createRun, opsPerSecond, writeRun, type Sample } from "../shared/report.ts";
import { flag, intOption, option } from "../shared/runtime.ts";
import { createWorkerPool, type PostMessageMode } from "./worker-pool.ts";

const F64_PER_WORKER = 256;
const BYTES_PER_WORKER = 32;
const PAYLOAD_BYTES = 512;
const WARMUP_BATCHES = 10;
const BYTE_FILL_VALUES = [0xAB, 0xBC, 0xCD, 0xDE];

const copyPayloads = BYTE_FILL_VALUES.map((fill) => new Uint8Array(PAYLOAD_BYTES).fill(fill));

const workers = intOption("--workers", 1);
const durationMs = intOption("--duration-ms", 5_000);
const mode = (option("--mode") ?? "copy") as PostMessageMode;
if (mode !== "copy" && mode !== "transfer") throw new Error(`invalid --mode value: ${mode}`);

const report = createRun("scale");
console.log(describeEnv(report.env));
console.log(`baseline: postmessage (workers=${workers}, mode=${mode}, duration=${durationMs}ms)`);

const pool = createWorkerPool(workers, mode);
const f64Batch = F64_PER_WORKER * workers;
const byteBatch = BYTES_PER_WORKER * workers;
let sink = 0;
let turn = 0;

const runBatch = async (): Promise<void> => {
  const jobs: Promise<unknown>[] = [];
  for (let index = 0; index < f64Batch; index++) {
    jobs.push(pool.call(42 + ((turn + index) & 255)));
  }
  for (let index = 0; index < byteBatch; index++) {
    // Copy mode reuses four prepared inputs, exactly like knitting.
    // Transfer mode measures fresh inputs; a recycled-buffer workload is separate.
    const payloadIndex = (turn + index) % BYTE_FILL_VALUES.length;
    const payload = mode === "copy"
      ? copyPayloads[payloadIndex]!
      : new Uint8Array(PAYLOAD_BYTES).fill(BYTE_FILL_VALUES[payloadIndex]!);
    jobs.push(pool.call(payload.buffer));
  }
  for (const value of await Promise.all(jobs)) {
    sink ^= typeof value === "number" ? value | 0 : (value as ArrayBuffer).byteLength;
  }
  turn++;
};

try {
  const { stats, completedIterations, elapsedMs } =
    await timeForDuration(runBatch, durationMs, WARMUP_BATCHES);

  // Recorded under the `scale` suite with the same benchmark name as
  // src/suites/scale.ts, so knitting, tokio and postMessage rows join.
  const sample: Sample = {
    suite: "scale", implementation: "postmessage",
    benchmark: `mixed echo (${F64_PER_WORKER} f64 + ${BYTES_PER_WORKER} x ${PAYLOAD_BYTES}B per worker)`,
    arm: `postmessage:${mode}`,
    axisKind: "threads", axisValue: workers, axisLabel: `w=${workers}`,
    iterations: completedIterations, warmup: WARMUP_BATCHES,
    opsPerIteration: f64Batch + byteBatch, stats,
  };
  report.samples.push(sample);

  printHeader(`scale: ${workers} workers`, "baseline");
  printRow(`postmessage:${mode}`, stats, opsPerSecond(sample));

  // Shared protocol — every scale implementation prints exactly these keys.
  console.log(`completed_batches=${completedIterations}`);
  console.log(`f64_messages=${completedIterations * f64Batch}`);
  console.log(`byte_messages=${completedIterations * byteBatch}`);
  console.log(`payload_bytes=${PAYLOAD_BYTES}`);
  console.log(`elapsed_ms=${elapsedMs.toFixed(3)}`);
  console.log(`sink=${sink}`);

  if (!flag("--no-write")) {
    console.log(`wrote: ${await writeRun(report, `postmessage-${mode}-w${workers}`)}`);
  }
} finally {
  await pool.terminate();
}
