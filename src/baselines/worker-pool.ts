// A minimal round-robin worker pool over `node:worker_threads`, used as the
// platform baseline that knitting is measured against.
//
// `node:worker_threads` is used on all three runtimes: Node implements it
// natively, and Deno and Bun both implement it faithfully (`isMainThread`,
// `threadId` and `parentPort` were each verified to report correctly). Using
// one API keeps the baseline identical across runtimes instead of varying with
// each runtime's own worker flavour.

import { Worker } from "node:worker_threads";

type Message = { id: number; value: unknown; transfer: boolean };

export type PostMessageMode = "copy" | "transfer";

export type WorkerPool = {
  /** Round-trip one value through the next worker in rotation. */
  call: (value: unknown) => Promise<unknown>;
  terminate: () => Promise<void>;
};

export const createWorkerPool = (threads: number, mode: PostMessageMode = "copy"): WorkerPool => {
  const transfer = mode === "transfer";
  const workerUrl = new URL("./echo-worker.ts", import.meta.url);
  const workers = Array.from({ length: threads }, () => new Worker(workerUrl));
  const pending = new Map<number, (value: unknown) => void>();
  let nextId = 0;
  let turn = 0;

  for (const worker of workers) {
    worker.on("message", (message: Message) => {
      const resolve = pending.get(message.id);
      if (resolve) {
        pending.delete(message.id);
        resolve(message.value);
      }
    });
  }

  return {
    call: (value) =>
      new Promise((resolve) => {
        const id = nextId++;
        pending.set(id, resolve);
        const message: Message = { id, value, transfer };
        workers[turn++ % workers.length]!.postMessage(
          message,
          transfer && value instanceof ArrayBuffer ? [value] : [],
        );
      }),
    terminate: async () => {
      await Promise.all(workers.map((worker) => worker.terminate()));
    },
  };
};
