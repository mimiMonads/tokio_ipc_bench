// Suite: types
//
// What each payload type costs on the round trip. The task is `(v) => v`, so
// the number is the transport's encode/decode cost for that shape and nothing
// else.
//
// The cases mirror knitting's own `bench/util/type-payloads.ts` so the two are
// readable against each other. They fall into three groups, and the groups are
// the point:
//
//   header-only   primitives that encode directly into the call header, with no
//                 payload buffer involved at all.
//   inline        small values that fit the per-call header slot.
//   spilled       values large enough to go to the shared payload buffer.
//
// Sizes are in the arm name wherever the type has one, because a "Uint8Array"
// row means nothing without it.

import "../shared/check-node.ts";
import { createPool, isMain, task } from "knitting";
import { Buffer as NodeBuffer } from "node:buffer";

import { timeOperation } from "../shared/bench.ts";
import { describeEnv } from "../shared/env.ts";
import { printHeader, printRow } from "../shared/format.ts";
import { createRun, opsPerSecond, writeRun, type Sample } from "../shared/report.ts";
import { flag, intOption, listOption } from "../shared/runtime.ts";

const SUITE = "types";
const ITERATIONS = 300;
const DEFAULT_BATCHES = [1, 100];
/**
 * Warmup is counted in calls, not iterations. Per-call cost at batch=1 keeps
 * falling for roughly the first 20k calls, so a fixed iteration warmup (50 calls
 * at n=1, 5000 at n=100) timed that ramp at n=1 only.
 */
const DEFAULT_WARMUP_CALLS = 20_000;

// deno-lint-ignore no-explicit-any
type Payload = any;

export const echo = task({ f: (value: Payload): Payload => value });

const BYTES_1K = 1024;

const makeCases = (): { name: string; payload: Payload }[] => {
  const u8 = new Uint8Array(BYTES_1K);
  for (let index = 0; index < u8.length; index++) u8[index] = index & 0xff;

  const i32 = new Int32Array(256);
  for (let index = 0; index < i32.length; index++) i32[index] = index;

  const f64 = new Float64Array(128);
  for (let index = 0; index < f64.length; index++) f64[index] = index + 0.5;

  const bi64 = new BigInt64Array(128);
  for (let index = 0; index < bi64.length; index++) bi64[index] = BigInt(index) - 32n;

  const bu64 = new BigUint64Array(128);
  for (let index = 0; index < bu64.length; index++) bu64[index] = BigInt(index);

  const view = new DataView(new ArrayBuffer(BYTES_1K));
  for (let index = 0; index < 128; index++) view.setUint32(index * 4, index);

  return [
    // Header-only: no payload buffer is touched.
    { name: "number", payload: 123.456 },
    { name: "boolean", payload: true },
    { name: "null", payload: null },
    { name: "undefined", payload: undefined },
    { name: "bigint (small)", payload: 123n },
    { name: "bigint (2^70)", payload: 1n << 70n },

    // Small structured values.
    { name: "string (10 B)", payload: "helloWorld" },
    { name: "Date", payload: new Date(1_700_000_000_000) },
    { name: "Symbol.for", payload: Symbol.for("knitting.bench") },
    { name: "Error", payload: new Error("bench") },
    {
      name: "json object",
      payload: {
        msg: "hello",
        data: "x".repeat(96),
        nums: Array.from({ length: 16 }, (_, index) => index),
        nested: { ok: true, list: [1, 2, 3, 4] },
      },
    },
    {
      name: "json array (11)",
      payload: Array.from({ length: 11 }, (_, index) => ({ id: index, value: index * 2 })),
    },

    // Binary shapes, all 1 KiB of data so they are comparable to each other.
    { name: "Uint8Array (1 KiB)", payload: u8 },
    { name: "ArrayBuffer (1 KiB)", payload: u8.buffer.slice(0) },
    { name: "Buffer (1 KiB)", payload: NodeBuffer.from(u8) },
    { name: "Int32Array (1 KiB)", payload: i32 },
    { name: "Float64Array (1 KiB)", payload: f64 },
    { name: "BigInt64Array (1 KiB)", payload: bi64 },
    { name: "BigUint64Array (1 KiB)", payload: bu64 },
    { name: "DataView (1 KiB)", payload: view },
    { name: "string (1 KiB)", payload: "x".repeat(BYTES_1K) },

    // Promises are awaited by the transport before dispatch.
    { name: "Promise<number>", payload: Promise.resolve(123.456) },
  ];
};

if (isMain) {
  const threads = intOption("--threads", 1);
  const batches = listOption("--batches", DEFAULT_BATCHES);
  const warmupCalls = intOption("--warmup-calls", DEFAULT_WARMUP_CALLS);
  const report = createRun(SUITE);

  console.log(describeEnv(report.env));
  console.log(`suite:    ${SUITE} (threads=${threads}, batches=${batches.join(",")}, warmup=${warmupCalls} calls)`);

  const pool = createPool({ threads })({ echo });
  const cases = makeCases();
  let sink = 0;

  try {
    await new Promise((resolve) => setTimeout(resolve, 50));

    for (const batch of batches) {
      const warmup = Math.ceil(warmupCalls / batch);
      printHeader(`${SUITE}: batch=${batch}`, "type");
      for (const testCase of cases) {
        // A promise payload resolves once; re-awaiting the same settled promise
        // per call is what the transport actually does, so it is reused rather
        // than rebuilt.
        const stats = await timeOperation(async () => {
          const jobs = new Array<Promise<Payload>>(batch);
          for (let index = 0; index < batch; index++) jobs[index] = pool.call.echo(testCase.payload);
          for (const value of await Promise.all(jobs)) sink ^= value === null || value === undefined ? 0 : 1;
        }, { iterations: ITERATIONS, warmup });

        const sample: Sample = {
          suite: SUITE, implementation: "knitting",
          benchmark: "payload type cost", arm: testCase.name,
          axisKind: "batch", axisValue: batch, axisLabel: `n=${batch}`,
          iterations: ITERATIONS, warmup, opsPerIteration: batch, stats,
        };
        report.samples.push(sample);
        printRow(testCase.name, stats, opsPerSecond(sample));
      }
    }
  } finally {
    await pool.shutdown();
  }

  if (!flag("--no-write")) console.log(`\nwrote: ${await writeRun(report)}`);
  if (sink === Number.MIN_SAFE_INTEGER) console.log("unreachable", sink);
}
