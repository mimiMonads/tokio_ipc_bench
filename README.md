# knitting-bench

Benchmarks for [knitting](https://knittingdocs.netlify.app/) — a shared-memory
IPC worker pool for Node.js, Deno and Bun — measured against `tokio::sync::mpsc`
and against the platform's own `postMessage`.

Every number here comes from one machine on one day. The environment that
produced them is recorded in `results/<runId>/env.json`, and the tables below
are generated from the CSVs in that directory, not transcribed. Re-run with
`npm run bench:all`.

## Suites

| suite | measures | baselines |
| --- | --- | --- |
| `latency` | round-trip latency of an echo call over three payload transports, plus a size sweep | tokio mpsc |
| `types` | what each payload type costs on the round trip | — |
| `batching` | per-call cost as more calls are put in flight together | postMessage |
| `transports` | one round trip over knitting, postMessage, WebSocket and HTTP | postMessage, WebSocket, HTTP |
| `steal` | submit topology: private lanes, shared submit, and each claim discipline | — |
| `doorbell` | how the host learns a result is ready: waiting vs polling | — |
| `shared-bytes` | borrowed returns and arguments from `knitting/unsafe` vs the copy path | — |
| `scale` | sustained throughput and its cost as workers are added | tokio mpsc, postMessage |

```bash
npm run bench:all                 # every suite, every runtime, baselines included
npm run bench:latency             # one suite
node scripts/bench.mjs --help     # options
```

## Results

Full tables are not checked in — the data is. Every run lives in
`results/<runId>/` as one CSV per suite per runtime, and the tables render from
it on demand:

```bash
node scripts/tables.mjs 1789236933381        # the run summarized below
node scripts/tables.mjs                      # the newest run present
```

What this run measured, in numbers:

- **Transports, one 64 B round trip (node, n=50):** knitting 499k/s, worker
  `postMessage` 181k/s, WebSocket 100k/s, HTTP keep-alive 19k/s, HTTP via
  default `fetch` 7k/s.
- **vs `postMessage`, mixed echo, 1 worker:** 2.93M/s vs 266k/s on node,
  3.16M/s vs 339k/s on bun, 2.33M/s vs 83k/s on deno.
- **vs tokio, mixed echo:** knitting ahead at 1 worker (2.93M/s vs 1.75M/s on
  node), behind at 4 (461k/s vs 1.17M/s).
- **Batching (node, 64 B string):** 45k/s at n=1 rising to 1.50M/s at n=100;
  `postMessage` goes 35k/s to 210k/s over the same range.
- **Payload types (node, n=100):** primitives 1.4M–3.6M/s, 1 KiB binary
  0.46M–0.86M/s, `Error` 77k/s — the most expensive type measured by an order of
  magnitude.
- **`sharedBytes` returns, 1 MiB, 16 in flight:** 37.7 µs vs 1.19 ms on node
  when the producer does not write the region; on bun with a producer that fills
  every byte it inverts, 13.82 ms vs 7.99 ms for the plain copy.
- **`steal` vs `private-lanes`:** slower at every worker count measured —
  450k/s vs 1.71M/s on node at 4 workers.
- **`doorbell`:** polling (`doorbell:off`) was faster than waiting on every row
  at 1 worker, in both committed runs — see the caveat on what this suite does
  and does not isolate.
- **Peak RSS, mixed echo:** tokio 3–4 MiB, knitting and postMessage both in the
  hundreds of MiB.

### Environment

| | |
| --- | --- |
| machine | 11th Gen Intel(R) Core(TM) i5-1135G7 @ 2.40GHz (8t) |
| os | linux 7.0.0-31-generic x64 |
| memory | 15.4 GiB |
| knitting | 0.1.70 |
| bench commit | bcd182e (dirty) |
| run id | 1789236933381 |

Recorded by the suites during this run:

- host.nativeDoorbell is a Node thread-worker option (uv_async_t bridge); skipped on bun rather than recorded as a duplicate of doorbell:on.
- host.nativeDoorbell is a Node thread-worker option (uv_async_t bridge); skipped on deno rather than recorded as a duplicate of doorbell:on.
- claim disciplines: dekker, cas-mask (source: version-table, validates unknown values: false)
- knitting 0.1.70 accepts any host.stealClaim value without validating it, so unsupported disciplines cannot be detected by probing; the arm list comes from the version table and unlisted disciplines are skipped rather than run under an alias.

## What each arm does

**`latency`** — `main -> worker -> main`, echoing the value unchanged. Three
transports:

| arm | payload | what crosses the channel |
| --- | --- | --- |
| `inline-header` | `f64` | nothing; the value encodes in the call header |
| `payload-copy` | `Uint8Array` | the bytes, copied in both directions |
| `ProcessSharedBuffer` | 1 MiB in OS shared memory | an fd reference (~40 B) |

The tokio baseline runs the same three shapes: `mpsc+oneshot` for the primitive,
`vec-clone` for the copy path, and `Arc<Vec<u8>>` for the zero-copy path. The
byte arm clones on send **and** on reply, because knitting materializes the
payload in both directions and a moved `Vec` on the reply would be a cheaper
round trip than the thing it is being compared to.

**`types`** — one `(v) => v` call per payload type, at batch 1 and 100, so the
number is the transport's encode/decode cost for that shape. The cases mirror
knitting's own `bench/util/type-payloads.ts`. Three groups matter: primitives
that encode into the call header with no payload buffer at all, small structured
values that fit the header slot, and values large enough to spill to the shared
payload buffer. Every binary type carries the same 1 KiB so the rows compare.

**`batching`** — the same echo issued `n` at a time, with `n` growing. A single
call pays the whole round trip; a batch amortises the wake and the dispatch
across it, so `ops/s` is the column to read. knitting and postMessage run the
identical loop.

**`transports`** — one round trip to another context on the same machine, over
each of the four things a developer picks between. Batch sizes are 1, 25 and 50,
matching the runs published in the knitting docs. The HTTP and WebSocket peers
are a child process, not an in-process server, so those arms are not slowed by
sharing the client's event loop; the worker arms get one worker thread each, so
every arm talks to exactly one other context.

**`steal`** — `private-lanes` is one submit lane per worker with no arbitration.
`shared-no-steal` keeps private submit with the default dispatcher.
`steal:<claim>` is one shared submit region any worker may claim, under the
named claim discipline.

**`doorbell`** — `doorbell:on` waits to be woken (`Atomics.waitAsync` on Node and
Bun, an FFI callback on Deno); `doorbell:off` polls the return mailbox;
`doorbell:native` adds Node's `uv_async_t` bridge. The `idle-wake` row is the
one the setting governs — the gap before the call is untimed, so the number is
the wake itself and not the sleep that provoked it.

**`shared-bytes`** — `sharedBytes(n)` lends the host a region of the worker's
return arena and sends an offset instead of bytes; `pool.sharedArgBytes(n)` does
the same on the submit side. Both are measured against allocating normally, at
each size, with two producers: one that returns the region untouched and one
that writes every byte.

**`scale`** — 256 `f64` calls plus 32 512-byte calls per worker, in flight
together, for a fixed wall-clock budget.

## Running

Requirements: Node 22 or 24 LTS, Deno 2+, Bun 1+, and a stable Rust toolchain
for the tokio baselines. GNU `/usr/bin/time` is used for the cost table and is
skipped if absent.

knitting ships native prebuilds per Node ABI, so an odd-numbered Node has no
addon to load; the suites refuse to start on one rather than failing inside the
loader. See [docs/native-addon-node-support.md](docs/native-addon-node-support.md).

```bash
npm install
npm run bench:all
```

Options:

```
--runtimes <list>    node,deno,bun          (default: all three)
--workers <list>     worker counts          (default: 1,2,4)
--duration-ms <n>    budget per timed arm   (default: 5000)
--no-tokio           skip the tokio baselines
--no-baselines       skip the postMessage baselines
```

## Output

One directory per run, which is the unit to commit or share:

```
results/<runId>/
  env.json                 machine, OS, runtime, engine, knitting version, bench commit
  <suite>-<runtime>.csv    one row per measurement
  <suite>-<runtime>.json   the same rows plus any notes the suite recorded
  resources.csv            CPU, peak RSS, context switches
  <label>.time.txt         raw /usr/bin/time output
```

Every CSV shares one schema, so `cat results/<runId>/*.csv` is a valid combined
table:

```
run_id, suite, implementation, runtime, engine, knitting_version, machine,
benchmark, arm, axis_kind, axis_value, axis_label,
iterations, warmup, ops_per_iteration,
avg_ns, min_ns, p50_ns, p75_ns, p99_ns, max_ns, ops_per_second
```

A row means: one timed iteration performed `ops_per_iteration` round trips, and
these are that iteration's latencies. Throughput is derived
(`ops_per_iteration * 1e9 / avg_ns`) rather than stored separately, so latency
suites and throughput suites stay in one table. `benchmark` is shared across
implementations and `arm` names the mechanism, so knitting rows and tokio rows
join on `benchmark`.

Regenerate the tables in this file from a run:

```bash
node scripts/tables.mjs <runId>
```

## Comparing runs

```bash
node scripts/compare.mjs <baseline-run> [candidate-run] [--metric avg|p50|p99|ops]
```

Rows join on `suite | implementation | runtime | benchmark | arm | axis`, so only
like-for-like measurements are compared and anything present on one side only is
listed as added or removed instead of being dropped. Differences in machine,
runtime or knitting version are printed before the table, because they are
usually the explanation for it.

`results/legacy/` holds runs from before this layout. They are real measurements
but use a different schema with no environment capture, so `compare.mjs` cannot
read them.

## Method

The committed results predate the direct-submit Tokio baseline and reusable
postMessage copy inputs. Rerun before drawing ratios from the updated code.
The small sweep compares copying with Arc sharing; use the regular bytes sweep
for copy/copy comparisons. Execution order is fixed, so server runs should be
repeated with different runtime orders (`--runtimes`); Tokio still runs last.
Reported ops/s excludes between-batch bookkeeping. `elapsed_ms` covers the full
scale measurement window, excluding warmup and statistics processing.

- Latency suites: 500 measured iterations, 50 warmup — 200 when `n=1`, which is
  the noisiest and cheapest case.
- `types`: 300 measured iterations per case after 20,000 warmup calls
  (`ceil(20000 / n)` iterations, `--warmup-calls` to change). At `n=1` the
  per-call cost keeps falling for roughly the first 20k calls, so a fixed
  iteration count timed that ramp at `n=1` and not at `n=100`.
- Size sweeps cap total bytes moved per step rather than fixing the iteration
  count: a step moves `size x 100` per iteration, so 500 iterations at 1 MiB
  would push ~50 GB through the transport without making the row more stable.
  The count actually used is in each row's `iterations` column, and both sides
  of the sweep use the same count at the same size.
- Throughput suites: a fixed wall-clock budget per arm, with the first 10 batches
  discarded.
- Byte payloads rotate through four fill values so no run is served by a single
  warm buffer.
- Timing covers the whole batch: issue every call, then await all of them.
- `min` is included because on a loaded machine it is often the most stable
  number in the row; `p99` and `max` show what the scheduler did to the rest.

## Caveats

These are the things that would otherwise make a number here misleading.

- **One laptop, and run-to-run spread is large.** An i5-1135G7 with thermal and
  frequency scaling, not an isolated benchmark host. Two full runs are committed
  (`1789235297819` and `1789236933381`); comparing them with
  `node scripts/compare.mjs 1789235297819 1789236933381 --metric ops` moves some
  small-payload rows by 50–60%. Ratios between arms measured in the *same* run
  held up far better than absolute values did, which is the way to read all of
  this: compare arms within a table, not numbers across machines. `p99` and
  `max` carry most of the noise.
- **`stealClaim: "ticket"` is not measured on knitting 0.1.70.** It was
  introduced in 0.1.71. 0.1.70 resolves the option as
  `host?.stealClaim ?? env ?? "dekker"` and never validates it, so passing
  `"ticket"` there runs *dekker* under a ticket label. The suite probes for that
  — it sends a deliberately invalid discipline, and only enumerates disciplines
  by probing if the build rejects it — and skips what it cannot prove is
  distinct rather than publishing a duplicate column. The run records which
  disciplines it measured and how it decided, in the suite's `.json` notes.
- **The `doorbell` suite measures latency, and the doorbell is not a latency
  feature.** Polling came out faster on every row at 1 worker, in both runs. That
  is the expected result for this shape: the host here sits in a tight loop with
  nothing else to do, which is precisely the case a spin-then-poll path wins. A
  doorbell exists so an *idle* host is not burning a core on an empty mailbox —
  a CPU cost this suite does not isolate per arm, because `resources.csv` covers
  only the `scale` suite. Read these rows as "polling is not slower", not as
  "the doorbell is not worth enabling".
- **`doorbell:native` is Node-only.** `host.nativeDoorbell` applies to Node
  thread workers; it is skipped on Deno and Bun rather than recorded as a second
  copy of `doorbell:on`.
- **The borrowed paths are verified, not assumed.** `sharedBytes` and
  `sharedArgBytes` both degrade silently to an ordinary `Uint8Array` when
  unavailable, so each arm checks that what it received is backed by a
  `SharedArrayBuffer` and is labelled `(unverified)` if not.
- **The postMessage baseline uses `node:worker_threads` on all three runtimes.**
  Node implements it natively and Deno and Bun both implement it faithfully.
  Branching to `new Worker` on Deno and Bun was tried and abandoned: the
  role-detection signals disagree across runtimes — Bun's main thread also
  defines `self.onmessage`, and neither Node nor Bun preserves a query string on
  the worker URL — and a host that misidentifies itself spawns workers
  recursively.
- **The `steal` workload is uniformly cheap and evenly spread.** Work stealing
  exists to rebalance uneven work; this benchmark gives it nothing to rebalance,
  so it measures the arbitration cost without the benefit that pays for it. The
  knitting docs say as much — `host: { steal: false }` is their advice for
  exactly this shape. Do not read these rows as a verdict on stealing for uneven
  or long-tailed tasks, which is not measured here.
- **4 workers oversubscribes this machine.** It has 4 physical cores, and the
  host thread competes with the workers, so the 4-worker column is a contended
  case rather than a scaling case. tokio holding up better there is consistent
  with that, not independent of it.
- **The WebSocket server is hand-rolled, and that favours WebSocket.** It
  implements RFC 6455 directly — single unfragmented frames, no extensions, no
  permessage-deflate — which is the fast path. A full server (`ws`, say) does
  more per frame, so a real deployment is unlikely to beat this number. The bias
  runs against knitting, which is the right direction for a benchmark in
  knitting's own repo.
- **HTTP is reported twice because connection reuse dominates it.**
  `http:keep-alive` uses a pooled agent, the way a local service is normally
  called. `http:fetch` is the runtime's default `fetch`, which pays a fresh
  connection per call and measured ~8x slower here. Quoting only the second
  would inflate every other arm by that factor.
- **The `transports` peer process is always Node.** The HTTP and WebSocket
  server is the same Node process regardless of which runtime the client is, so
  the client runtime is the only variable in those rows. The knitting and
  postMessage arms use the client runtime's own workers, which is the asymmetry
  inherent in the comparison, not one introduced here.
- **The `f64` and `Uint8Array` arms measure transport, not work.** The task body
  is `(v) => v`. Nothing here says anything about a workload that computes.

