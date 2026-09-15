// Suite: shared-bytes
//
// The opt-in arena paths in `knitting/unsafe`, measured against the ordinary
// copy path they replace.
//
//   returns   `sharedBytes(n)` lends the host a region of the worker's return
//             arena: the result travels as an offset+length instead of bytes.
//   arguments `pool.sharedArgBytes(n)` does the same on the submit side.
//
// Two things decide whether either pays, so both are axes here rather than
// assumptions:
//
//   producer  a task that *writes* its result element-wise pays for byte stores
//             into shared memory, which V8 has no fast path for and JSC does
//             not distinguish. The `fill` arms pay it; the `no-write` arms
//             isolate transport cost alone.
//   size      borrowing trades a copy for a live working set, so it stops
//             paying once outstanding regions fall out of cache.
//
// Both paths degrade silently to a plain `Uint8Array` when unavailable —
// `sharedArgBytes` does so on any pool without the shared submit queue — so
// every arm is verified against the buffer it actually received and reported as
// unavailable rather than recorded as a win it did not earn.

import "../shared/check-node.ts";
import { createPool, isMain, task } from "knitting";
import { sharedBytes } from "knitting/unsafe";

import { timeOperation, WARMUP } from "../shared/bench.ts";
import { describeEnv } from "../shared/env.ts";
import { fmtBinaryBytes, printHeader, printRow } from "../shared/format.ts";
import { createRun, opsPerSecond, writeRun, type Sample } from "../shared/report.ts";
import { flag, intOption, listOption } from "../shared/runtime.ts";

const SUITE = "shared-bytes";
const IN_FLIGHT = 16;
const ITERATIONS = 200;
const DEFAULT_SIZES = [8 * 1024, 64 * 1024, 256 * 1024, 1024 * 1024];

const fillPattern = (out: Uint8Array): Uint8Array => {
  for (let index = 0; index < out.length; index++) out[index] = index & 0xff;
  return out;
};

// Return-path producers. The `shared` pair is identical to the `copy` pair
// except for where the bytes are written.
export const produceCopy = task({ f: (bytes: number): Uint8Array => new Uint8Array(bytes) });
export const produceCopyFilled = task({ f: (bytes: number): Uint8Array => fillPattern(new Uint8Array(bytes)) });
export const produceShared = task({ f: (bytes: number): Uint8Array => sharedBytes(bytes) });
export const produceSharedFilled = task({ f: (bytes: number): Uint8Array => fillPattern(sharedBytes(bytes)) });

/** Argument-path sink: returns a scalar so only the submit direction is timed. */
export const consumeBytes = task({ f: (value: Uint8Array): number => value.byteLength });

type Arm = {
  name: string;
  /** True when the fast path was confirmed live; false means it fell back. */
  verified: boolean;
  run: (bytes: number) => () => Promise<void>;
};

if (isMain) {
  const threads = intOption("--threads", 2);
  const sizes = listOption("--sizes", DEFAULT_SIZES);
  const report = createRun(SUITE);

  console.log(describeEnv(report.env));
  console.log(`suite:    ${SUITE} (threads=${threads}, ${IN_FLIGHT} calls in flight)`);

  let sink = 0;

  const copyPool = createPool({ threads })({ produceCopy, produceCopyFilled, consumeBytes });
  const sharedPool = createPool({ threads, unsafe: { SharedBytes: true } })({
    produceShared, produceSharedFilled, consumeBytes,
  });
  // Borrowed arguments additionally need the shared submit queue (the stealing
  // dispatcher); without it `sharedArgBytes` hands back an ordinary buffer.
  const argPool = createPool({
    threads,
    unsafe: { SharedArgs: true },
    host: { steal: true },
  })({ consumeBytes });

  try {
    await new Promise((resolve) => setTimeout(resolve, 50));

    // ── Verify the fast paths are actually live before timing them ──
    const probeBytes = 64 * 1024;
    const sharedReturnProbe = await sharedPool.call.produceShared(probeBytes);
    const sharedReturnLive = sharedReturnProbe.buffer instanceof SharedArrayBuffer;
    const sharedArgProbe = argPool.sharedArgBytes(probeBytes);
    const sharedArgLive = sharedArgProbe.buffer instanceof SharedArrayBuffer;

    console.log(`sharedBytes returns:   ${sharedReturnLive ? "borrowed (SharedArrayBuffer)" : "FELL BACK to copy"}`);
    console.log(`sharedArgBytes args:   ${sharedArgLive ? "borrowed (SharedArrayBuffer)" : "FELL BACK to copy"}`);
    if (!sharedReturnLive) {
      report.notes.push("sharedBytes returned a non-shared buffer: borrowed returns were not active, so the shared return arms measure the copy path.");
    }
    if (!sharedArgLive) {
      report.notes.push("sharedArgBytes returned a non-shared buffer: borrowed arguments were not active on this pool, so the shared arg arm measures the copy path.");
    }

    const measure = async (benchmark: string, arms: Arm[]): Promise<void> => {
      printHeader(`${SUITE}: ${benchmark}`, "arm / size");
      for (const arm of arms) {
        for (const bytes of sizes) {
          const stats = await timeOperation(arm.run(bytes), { iterations: ITERATIONS, warmup: WARMUP });
          const sample: Sample = {
            suite: SUITE, implementation: "knitting",
            benchmark, arm: arm.verified ? arm.name : `${arm.name} (unverified)`,
            axisKind: "size_bytes", axisValue: bytes, axisLabel: fmtBinaryBytes(bytes),
            iterations: ITERATIONS, warmup: WARMUP, opsPerIteration: IN_FLIGHT, stats,
          };
          report.samples.push(sample);
          printRow(`${arm.name} ${fmtBinaryBytes(bytes)}`, stats, opsPerSecond(sample));
        }
      }
    };

    const batched = <T>(call: (bytes: number) => Promise<T>, consume: (value: T) => number) =>
      (bytes: number) => async () => {
        const jobs = new Array<Promise<T>>(IN_FLIGHT);
        for (let index = 0; index < IN_FLIGHT; index++) jobs[index] = call(bytes);
        for (const value of await Promise.all(jobs)) sink ^= consume(value);
      };

    const byteLength = (value: Uint8Array) => value.byteLength;

    await measure("return path, producer does not write", [
      { name: "copy", verified: true, run: batched((b) => copyPool.call.produceCopy(b), byteLength) },
      { name: "sharedBytes", verified: sharedReturnLive, run: batched((b) => sharedPool.call.produceShared(b), byteLength) },
    ]);

    await measure("return path, producer fills every byte", [
      { name: "copy", verified: true, run: batched((b) => copyPool.call.produceCopyFilled(b), byteLength) },
      { name: "sharedBytes", verified: sharedReturnLive, run: batched((b) => sharedPool.call.produceSharedFilled(b), byteLength) },
    ]);

    await measure("argument path", [
      {
        name: "fresh buffer",
        verified: true,
        run: (bytes) => async () => {
          const jobs = new Array<Promise<number>>(IN_FLIGHT);
          for (let index = 0; index < IN_FLIGHT; index++) {
            jobs[index] = argPool.call.consumeBytes(new Uint8Array(bytes));
          }
          for (const value of await Promise.all(jobs)) sink ^= value;
        },
      },
      {
        name: "sharedArgBytes",
        verified: sharedArgLive,
        run: (bytes) => async () => {
          const jobs = new Array<Promise<number>>(IN_FLIGHT);
          for (let index = 0; index < IN_FLIGHT; index++) {
            jobs[index] = argPool.call.consumeBytes(argPool.sharedArgBytes(bytes));
          }
          for (const value of await Promise.all(jobs)) sink ^= value;
        },
      },
    ]);
  } finally {
    await Promise.all([copyPool.shutdown(), sharedPool.shutdown(), argPool.shutdown()]);
  }

  if (!flag("--no-write")) console.log(`\nwrote: ${await writeRun(report)}`);
  if (sink === Number.MIN_SAFE_INTEGER) console.log("unreachable", sink);
}
