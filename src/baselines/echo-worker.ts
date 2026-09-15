// Worker half of the postMessage baseline: echo whatever arrives, unchanged.
//
// This is a separate file from the pool that spawns it, so the host code can
// never run inside a worker. The earlier single-file version decided its role
// from globals and, when it guessed wrong, the worker ran the host half and
// spawned workers of its own.

import { parentPort } from "node:worker_threads";

type Message = { id: number; value: unknown; transfer: boolean };

parentPort?.on("message", (message: Message) => {
  parentPort!.postMessage(
    message,
    message.transfer && message.value instanceof ArrayBuffer ? [message.value] : [],
  );
});
