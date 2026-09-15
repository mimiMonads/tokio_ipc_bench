// Suite: transports
//
// What one round trip to another execution context on the same machine costs,
// across the four things a developer actually picks between:
//
//   knitting       shared-memory call into a worker thread
//   postmessage    structured clone into a worker thread
//   websocket      one open connection to a local server, binary frames
//   http           one POST per call to a local server
//
// All four echo the same payload and are timed with the same loop and the same
// batch sizes. The knitting docs call this "message overhead"; the batch sizes
// (1, 25, 50) match the runs published there so the numbers are comparable.
//
// The HTTP and WebSocket peers are a child process (`local-server.ts`), not an
// in-process server: a server sharing the client's event loop would make those
// arms slower for a reason that is not the transport. The worker arms get a
// worker thread each, so every arm talks to exactly one other context.

import "../shared/check-node.ts";
import { createPool, isMain, task } from "knitting";
import { spawn } from "node:child_process";
import { Agent, request } from "node:http";

import { summarize } from "../shared/bench.ts";
import { createWorkerPool } from "../baselines/worker-pool.ts";
import { describeEnv } from "../shared/env.ts";
import { fmtBinaryBytes, printHeader, printRow } from "../shared/format.ts";
import { createRun, opsPerSecond, writeRun, type Sample } from "../shared/report.ts";
import { flag, intOption, listOption } from "../shared/runtime.ts";

const SUITE = "transports";
const DEFAULT_BATCHES = [1, 25, 50];
const PAYLOAD_BYTES = 64;
const WARMUP_FRACTION = 10;

const iterationsFor = (batch: number): number =>
  Math.max(50, Math.min(400, Math.floor(8_000 / batch)));

export const echoBytes = task({ f: (value: Uint8Array): Uint8Array => value });

// ── Local server lifecycle ───────────────────────────────────────────────────

type LocalServer = {
  httpPort: number;
  wsPort: number;
  stop: () => void;
};

const startLocalServer = async (): Promise<LocalServer> => {
  const serverPath = new URL("../baselines/local-server.ts", import.meta.url).pathname;
  // Always Node: the server is held constant so the client runtime is the only
  // thing that varies between rows.
  const child = spawn("node", [serverPath], { stdio: ["ignore", "pipe", "inherit"] });

  const ports = await new Promise<{ httpPort: number; wsPort: number }>((resolve, reject) => {
    let buffered = "";
    const timer = setTimeout(() => reject(new Error("local server did not report ports in 10s")), 10_000);
    child.stdout!.on("data", (chunk: Buffer) => {
      buffered += chunk.toString();
      const http = /http_port=(\d+)/.exec(buffered);
      const ws = /ws_port=(\d+)/.exec(buffered);
      if (http && ws) {
        clearTimeout(timer);
        resolve({ httpPort: Number(http[1]), wsPort: Number(ws[1]) });
      }
    });
    child.on("error", reject);
    child.on("exit", (code) => reject(new Error(`local server exited early with ${code}`)));
  });

  return { ...ports, stop: () => void child.kill("SIGTERM") };
};

// ── WebSocket client ─────────────────────────────────────────────────────────

/**
 * One connection, FIFO correlation. A WebSocket delivers in order, so the Nth
 * reply belongs to the Nth request and no per-message id is needed — which also
 * keeps the payload identical to the other arms.
 */
const connectWebSocket = async (port: number) => {
  const socket = new WebSocket(`ws://127.0.0.1:${port}`);
  socket.binaryType = "arraybuffer";
  const waiting: ((value: ArrayBuffer) => void)[] = [];

  await new Promise<void>((resolve, reject) => {
    socket.onopen = () => resolve();
    socket.onerror = () => reject(new Error("websocket failed to open"));
  });

  socket.onmessage = (event: MessageEvent) => {
    waiting.shift()?.(event.data as ArrayBuffer);
  };

  return {
    call: (payload: Uint8Array): Promise<ArrayBuffer> =>
      new Promise((resolve) => {
        waiting.push(resolve);
        socket.send(payload);
      }),
    close: () => socket.close(),
  };
};

if (isMain) {
  const threads = intOption("--threads", 1);
  const batches = listOption("--batches", DEFAULT_BATCHES);
  const report = createRun(SUITE);

  console.log(describeEnv(report.env));
  console.log(`suite:    ${SUITE} (threads=${threads}, payload=${fmtBinaryBytes(PAYLOAD_BYTES)}, batches=${batches.join(",")})`);

  const payload = new Uint8Array(PAYLOAD_BYTES).fill(0xAB);
  const benchmark = `echo round trip (${fmtBinaryBytes(PAYLOAD_BYTES)})`;

  const server = await startLocalServer();
  const pool = createPool({ threads })({ echoBytes });
  const workerPool = createWorkerPool(threads);
  const ws = await connectWebSocket(server.wsPort);
  const httpUrl = `http://127.0.0.1:${server.httpPort}/echo`;

  // Two HTTP arms, because connection reuse dominates the number. A local
  // service is normally spoken to over a kept-alive pool; `fetch` without one
  // pays a fresh connection per call and was ~8x slower here. Reporting only
  // the second would overstate every other arm by that factor.
  const keepAliveAgent = new Agent({ keepAlive: true, maxSockets: 64 });
  const httpKeepAlive = (): Promise<number> =>
    new Promise((resolve, reject) => {
      const outgoing = request(
        httpUrl,
        {
          method: "POST",
          agent: keepAliveAgent,
          headers: { "content-length": String(payload.byteLength) },
        },
        (response) => {
          let total = 0;
          response.on("data", (chunk: Buffer) => { total += chunk.length; });
          response.on("end", () => resolve(total));
        },
      );
      outgoing.on("error", reject);
      outgoing.end(payload);
    });

  let sink = 0;

  const arms: { name: string; implementation: Sample["implementation"]; call: () => Promise<unknown> }[] = [
    { name: "knitting", implementation: "knitting", call: () => pool.call.echoBytes(payload) },
    { name: "postmessage", implementation: "postmessage", call: () => workerPool.call(payload) },
    { name: "websocket", implementation: "postmessage", call: () => ws.call(payload) },
    { name: "http:keep-alive", implementation: "postmessage", call: httpKeepAlive },
    {
      name: "http:fetch",
      implementation: "postmessage",
      call: async () => {
        const response = await fetch(httpUrl, { method: "POST", body: payload });
        return response.arrayBuffer();
      },
    },
  ];

  try {
    await new Promise((resolve) => setTimeout(resolve, 100));

    printHeader(`${SUITE}: ${benchmark}`, "transport / batch");
    for (const arm of arms) {
      for (const batch of batches) {
        const iterations = iterationsFor(batch);
        const warmup = Math.max(5, Math.floor(iterations / WARMUP_FRACTION));
        const durations: number[] = [];

        for (let index = 0; index < iterations + warmup; index++) {
          const start = performance.now();
          const jobs = new Array<Promise<unknown>>(batch);
          for (let job = 0; job < batch; job++) jobs[job] = arm.call();
          for (const value of await Promise.all(jobs)) sink ^= value === undefined ? 0 : 1;
          if (index >= warmup) durations.push((performance.now() - start) * 1e6);
        }

        const sample: Sample = {
          suite: SUITE, implementation: arm.implementation,
          benchmark, arm: arm.name,
          axisKind: "batch", axisValue: batch, axisLabel: `n=${batch}`,
          iterations, warmup, opsPerIteration: batch, stats: summarize(durations),
        };
        report.samples.push(sample);
        printRow(`${arm.name} n=${batch}`, sample.stats, opsPerSecond(sample));
      }
    }
  } finally {
    ws.close();
    keepAliveAgent.destroy();
    server.stop();
    await Promise.all([pool.shutdown(), workerPool.terminate()]);
  }

  if (!flag("--no-write")) console.log(`\nwrote: ${await writeRun(report)}`);
  if (sink === Number.MIN_SAFE_INTEGER) console.log("unreachable", sink);
}
