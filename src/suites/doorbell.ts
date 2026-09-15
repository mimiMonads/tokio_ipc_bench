// Suite: doorbell
//
// How the host learns a result is ready. With `host.doorbell` the host waits to
// be woken (Atomics.waitAsync on Node/Bun, an FFI callback on Deno); with it off
// the host polls the return mailbox. The difference only shows up when the host
// has nothing else to do, so the headline arm here is a call issued *after an
// idle gap* — a polling host has backed off by then, and a woken host has not.
//
//   idle-wake     sleep past the spin budget, then time one call.
//   back-to-back  one call with no gap, so the worker is still spinning.
//   batch-100     100 calls in flight, where the wake cost amortises away.
//
// `host.nativeDoorbell` is a Node-thread-worker-only option (the uv_async_t
// bridge) and is skipped elsewhere rather than reported as a duplicate arm.

import "../shared/check-node.ts";
import { createPool, isMain, task } from "knitting";

import { ITERATIONS, timeOperation, WARMUP, WARMUP_N1 } from "../shared/bench.ts";
import { describeEnv } from "../shared/env.ts";
import { printHeader, printRow } from "../shared/format.ts";
import { createRun, opsPerSecond, writeRun, type Sample } from "../shared/report.ts";
import { flag, intOption, runtimeId } from "../shared/runtime.ts";

const SUITE = "doorbell";
const IDLE_GAP_MS = 2;
const BATCH = 100;
/** The idle arm spends most of its time sleeping, so it gets fewer iterations. */
const IDLE_ITERATIONS = 200;

export const echoF64 = task({ f: (value: number): number => value });

type Arm = {
  name: string;
  host: Record<string, unknown>;
};

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

if (isMain) {
  const threads = intOption("--threads", 1);
  const report = createRun(SUITE);

  console.log(describeEnv(report.env));
  console.log(`suite:    ${SUITE} (threads=${threads}, idle gap=${IDLE_GAP_MS}ms)`);

  const arms: Arm[] = [
    { name: "doorbell:on", host: { doorbell: true } },
    { name: "doorbell:off", host: { doorbell: false } },
  ];

  if (runtimeId() === "node") {
    arms.push({ name: "doorbell:native", host: { doorbell: true, nativeDoorbell: true } });
  } else {
    report.notes.push(
      `host.nativeDoorbell is a Node thread-worker option (uv_async_t bridge); skipped on ${runtimeId()} rather than recorded as a duplicate of doorbell:on.`,
    );
  }

  let sink = 0;

  const scenarios: {
    benchmark: string;
    opsPerIteration: number;
    iterations: number;
    warmup: number;
    /** Untimed: puts the pool into the state under test before the clock starts. */
    beforeEach?: () => Promise<void>;
    run: (call: (value: number) => Promise<number>) => () => Promise<void>;
  }[] = [
    {
      // The gap is untimed, so this row is the cost of the wake itself rather
      // than the cost of the sleep that provoked it.
      benchmark: `idle-wake (${IDLE_GAP_MS}ms gap, 1 call)`,
      opsPerIteration: 1,
      iterations: IDLE_ITERATIONS,
      warmup: WARMUP,
      beforeEach: () => sleep(IDLE_GAP_MS),
      run: (call) => async () => {
        sink ^= (await call(42)) | 0;
      },
    },
    {
      benchmark: "back-to-back (1 call)",
      opsPerIteration: 1,
      iterations: ITERATIONS,
      warmup: WARMUP_N1,
      run: (call) => async () => {
        sink ^= (await call(42)) | 0;
      },
    },
    {
      benchmark: `batch (${BATCH} calls)`,
      opsPerIteration: BATCH,
      iterations: ITERATIONS,
      warmup: WARMUP,
      run: (call) => async () => {
        const jobs = new Array<Promise<number>>(BATCH);
        for (let index = 0; index < BATCH; index++) jobs[index] = call(42);
        for (const value of await Promise.all(jobs)) sink ^= value | 0;
      },
    },
  ];

  for (const scenario of scenarios) {
    printHeader(`${SUITE}: ${scenario.benchmark}`, "arm");
    for (const arm of arms) {
      const pool = createPool({ threads, host: arm.host })({ echoF64 });
      try {
        await sleep(50);
        const stats = await timeOperation(scenario.run((value) => pool.call.echoF64(value)), {
          iterations: scenario.iterations,
          warmup: scenario.warmup,
          beforeEach: scenario.beforeEach,
        });

        const sample: Sample = {
          suite: SUITE, implementation: "knitting",
          benchmark: scenario.benchmark, arm: arm.name,
          axisKind: "threads", axisValue: threads, axisLabel: `w=${threads}`,
          iterations: scenario.iterations, warmup: scenario.warmup,
          opsPerIteration: scenario.opsPerIteration, stats,
        };
        report.samples.push(sample);
        printRow(arm.name, stats, opsPerSecond(sample));
      } finally {
        await pool.shutdown();
      }
    }
  }

  if (!flag("--no-write")) console.log(`\nwrote: ${await writeRun(report)}`);
  if (sink === Number.MIN_SAFE_INTEGER) console.log("unreachable", sink);
}
