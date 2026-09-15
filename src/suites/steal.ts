// Suite: steal
//
// Submit-side topology. A multi-worker pool can hand calls to workers three
// ways, and they differ in how much arbitration the host pays per call:
//
//   private-lanes      host.steal=false, dispatcher="per-thread"
//                      one submit lane per worker, no arbitration, no rebalancing.
//   shared-no-steal    host.steal=false with the default dispatcher.
//   steal:<claim>      host.steal=true — one shared submit region that any
//                      worker may claim, under the named claim discipline.
//
// The claim discipline axis is probed rather than assumed: see
// shared/capabilities.ts for why running an unsupported discipline would
// silently duplicate an existing arm instead of failing.

import "../shared/check-node.ts";
import { createPool, isMain, task } from "knitting";

import { timeForDuration } from "../shared/bench.ts";
import { probeClaimDisciplines, type ClaimDiscipline } from "../shared/capabilities.ts";
import { describeEnv } from "../shared/env.ts";
import { printHeader, printRow } from "../shared/format.ts";
import { makeBytePayloads } from "../shared/payloads.ts";
import { createRun, opsPerSecond, writeRun, type Sample } from "../shared/report.ts";
import { flag, intOption, listOption, option } from "../shared/runtime.ts";

const SUITE = "steal";
const F64_PER_WORKER = 256;
const BYTES_PER_WORKER = 32;
const PAYLOAD_BYTES = 512;
const WARMUP_BATCHES = 10;

export const echoF64 = task({ f: (value: number): number => value });
export const echoBytes = task({ f: (value: Uint8Array): Uint8Array => value });

type Topology =
  | { kind: "private-lanes" }
  | { kind: "shared-no-steal" }
  | { kind: "steal"; claim: ClaimDiscipline; regionLanes?: number };

const topologyArm = (topology: Topology): string => {
  if (topology.kind !== "steal") return topology.kind;
  const lanes = topology.regionLanes === undefined ? "" : `/g${topology.regionLanes}`;
  return `steal:${topology.claim}${lanes}`;
};

/** The `host` option bag, widened so unknown-to-these-types values can be passed. */
type CreatePoolHost = NonNullable<Parameters<typeof createPool>[0]>["host"];

const hostOptions = (topology: Topology): Record<string, unknown> => {
  switch (topology.kind) {
    case "private-lanes":
      return { steal: false, dispatcher: "per-thread" };
    case "shared-no-steal":
      return { steal: false };
    case "steal":
      return {
        steal: true,
        stealClaim: topology.claim,
        ...(topology.regionLanes === undefined ? {} : { stealRegionLanes: topology.regionLanes }),
      };
  }
};

if (isMain) {
  const durationMs = intOption("--duration-ms", 3_000);
  const threadCounts = listOption("--threads", [2, 4]);
  const regionLaneSweep = listOption("--region-lanes", []);
  const report = createRun(SUITE);

  console.log(describeEnv(report.env));
  console.log(`suite:    ${SUITE} (threads=${threadCounts.join(",")}, duration=${durationMs}ms per arm)`);

  // Probe which claim disciplines this knitting build actually honours. The
  // probe builds a real pool per candidate, so a rejected option throws here
  // rather than silently running some other discipline in the matrix below.
  const support = await probeClaimDisciplines(async (claim) => {
    const pool = createPool({
      threads: 2,
      // Deliberately untyped: the probe's job is to try disciplines the
      // *installed* type definitions may not enumerate — a knitting newer than
      // the one these types came from, or the sentinel used to find out whether
      // this build validates the option at all.
      host: { steal: true, stealClaim: claim } as CreatePoolHost,
    })({ echoF64, echoBytes });
    await pool.shutdown();
  });

  report.notes.push(
    `claim disciplines: ${support.disciplines.join(", ")} (source: ${support.source}, validates unknown values: ${support.validatesUnknown})`,
    ...support.notes,
  );
  console.log(`claims:   ${support.disciplines.join(", ")} (${support.source})`);
  for (const note of support.notes) console.log(`note:     ${note}`);

  const topologies: Topology[] = [
    { kind: "private-lanes" },
    { kind: "shared-no-steal" },
    ...support.disciplines.map((claim): Topology => ({ kind: "steal", claim })),
    ...regionLaneSweep.flatMap((regionLanes) =>
      support.disciplines.map((claim): Topology => ({ kind: "steal", claim, regionLanes })),
    ),
  ];

  let sink = 0;

  for (const threads of threadCounts) {
    printHeader(`${SUITE}: ${threads} workers`, "topology");
    const f64Batch = F64_PER_WORKER * threads;
    const byteBatch = BYTES_PER_WORKER * threads;
    const opsPerIteration = f64Batch + byteBatch;
    const payloads = makeBytePayloads(PAYLOAD_BYTES);

    for (const topology of topologies) {
      const pool = createPool({ threads, host: hostOptions(topology) as CreatePoolHost })({ echoF64, echoBytes });
      let turn = 0;

      try {
        const { stats, completedIterations } = await timeForDuration(async () => {
          const numbers = new Array<Promise<number>>(f64Batch);
          for (let index = 0; index < f64Batch; index++) {
            numbers[index] = pool.call.echoF64(42 + ((turn + index) & 255));
          }
          const bytes = new Array<Promise<Uint8Array>>(byteBatch);
          for (let index = 0; index < byteBatch; index++) {
            bytes[index] = pool.call.echoBytes(payloads[(turn + index) % payloads.length]!);
          }
          const [numberResults, byteResults] = await Promise.all([
            Promise.all(numbers),
            Promise.all(bytes),
          ]);
          for (const value of numberResults) sink ^= value | 0;
          for (const value of byteResults) sink ^= value.byteLength;
          turn++;
        }, durationMs, WARMUP_BATCHES);

        const sample: Sample = {
          suite: SUITE, implementation: "knitting",
          benchmark: `mixed echo (${F64_PER_WORKER} f64 + ${BYTES_PER_WORKER} x ${PAYLOAD_BYTES}B per worker)`,
          arm: topologyArm(topology),
          axisKind: "threads", axisValue: threads, axisLabel: `w=${threads}`,
          iterations: completedIterations, warmup: WARMUP_BATCHES,
          opsPerIteration, stats,
        };
        report.samples.push(sample);
        printRow(topologyArm(topology), stats, opsPerSecond(sample));
      } finally {
        await pool.shutdown();
      }
    }
  }

  if (!flag("--no-write")) console.log(`\nwrote: ${await writeRun(report)}`);
  if (sink === Number.MIN_SAFE_INTEGER) console.log("unreachable", sink);
}
