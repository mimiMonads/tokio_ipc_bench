//! Baseline: tokio latency
//!
//! The same round trips as `src/suites/latency.ts`, over `tokio::sync::mpsc`
//! with a `oneshot` reply channel. Benchmark names match the knitting suite so
//! the rows join into one table; the `arm` column names the mechanism.
//!
//! The byte path clones on send *and* on reply. That is deliberate: knitting
//! materializes the payload in both directions, so a tokio reply that moved the
//! `Vec` instead of cloning it would be measuring a cheaper round trip.
//! Submit directly from the host, then await all replies, like the JS suites;
//! spawning a request task per call would add unrelated scheduler overhead.

mod shared;

use std::{
    env, io,
    sync::Arc,
    time::{Duration, Instant},
};

use futures::future::join_all;
use tokio::sync::{mpsc, oneshot};

use shared::csv::write_csv_report;
use shared::display::{fmt_binary_bytes, print_header, print_stats};
use shared::payloads::{make_byte_payloads, power_of_two_sizes, BYTE_FILL_VALUES};
use shared::report::{
    push_record, push_record_with_iterations, summarize_samples, warmup_iters, BenchRecord,
    BATCH_SIZES, ITERATIONS,
};

const SUITE: &str = "latency";
const PAYLOAD_BYTES: usize = 1024 * 1024;
const SWEEP_BATCH: usize = 100;
const SWEEP_MIN_BYTES: usize = 8;
const ARC_SWEEP_MAX_BYTES: usize = 512;
const RUNTIME_LABEL: &str = "tokio 1.49 mpsc";

/// Benchmark names, shared with `src/suites/latency.ts`.
const BENCH_F64: &str = "f64 echo";
const BENCH_BYTES: &str = "bytes echo (1 MiB)";
const BENCH_ZERO_COPY: &str = "zero-copy echo (1 MiB)";
const BENCH_SWEEP: &str = "bytes size sweep (batch=100)";
const BENCH_SMALL_SWEEP: &str = "small sweep (batch=100)";

/// Iterations for one sweep step. Mirrors `sweepIterations` in
/// `src/suites/latency.ts` exactly — both sides must use the same count at the
/// same size or the sweep rows are not comparable.
const SWEEP_BYTE_BUDGET: usize = 4 * 1024 * 1024 * 1024;

fn sweep_iterations(bytes: usize) -> usize {
    (SWEEP_BYTE_BUDGET / (bytes * SWEEP_BATCH)).clamp(50, ITERATIONS)
}

async fn run_f64(records: &mut Vec<BenchRecord>) {
    print_header(BENCH_F64, "batch");

    for &n in BATCH_SIZES {
        let warmup = warmup_iters(n);
        let mut samples: Vec<Duration> = Vec::with_capacity(ITERATIONS + warmup);
        let (req_tx, mut req_rx) = mpsc::channel::<(f64, oneshot::Sender<f64>)>(n * 2);

        tokio::spawn(async move {
            while let Some((message, reply_tx)) = req_rx.recv().await {
                let _ = reply_tx.send(message);
            }
        });

        for i in 0..(ITERATIONS + warmup) {
            let start = Instant::now();
            let mut handles = Vec::with_capacity(n);
            for _ in 0..n {
                let (reply_tx, reply_rx) = oneshot::channel::<f64>();
                req_tx.send((42.0, reply_tx)).await.unwrap();
                handles.push(reply_rx);
            }
            for reply in join_all(handles).await {
                std::hint::black_box(reply.unwrap());
            }
            if i >= warmup {
                samples.push(start.elapsed());
            }
        }

        let stats = summarize_samples(&mut samples);
        let label = format!("n={}", n);
        push_record(
            records, SUITE, RUNTIME_LABEL, BENCH_F64, "mpsc+oneshot", "batch", n,
            label.clone(), warmup, n, stats,
        );
        print_stats(&label, stats, records.last().unwrap().ops_per_second());
    }
}

async fn run_bytes(records: &mut Vec<BenchRecord>) {
    print_header(BENCH_BYTES, "batch");
    let payloads = make_byte_payloads(PAYLOAD_BYTES);

    for &n in BATCH_SIZES {
        let warmup = warmup_iters(n);
        let mut samples: Vec<Duration> = Vec::with_capacity(ITERATIONS + warmup);
        let (req_tx, mut req_rx) = mpsc::channel::<(Vec<u8>, oneshot::Sender<Vec<u8>>)>(n * 2);

        tokio::spawn(async move {
            while let Some((message, reply_tx)) = req_rx.recv().await {
                // Clone mirrors the knitting transport: materialized both ways.
                let _ = reply_tx.send(message.clone());
            }
        });

        for i in 0..(ITERATIONS + warmup) {
            let start = Instant::now();
            let mut handles = Vec::with_capacity(n);
            for j in 0..n {
                let payload = payloads[(i + j) % payloads.len()].clone();
                let (reply_tx, reply_rx) = oneshot::channel::<Vec<u8>>();
                req_tx.send((payload, reply_tx)).await.unwrap();
                handles.push(reply_rx);
            }
            for reply in join_all(handles).await {
                std::hint::black_box(reply.unwrap());
            }
            if i >= warmup {
                samples.push(start.elapsed());
            }
        }

        let stats = summarize_samples(&mut samples);
        let label = format!("n={}", n);
        push_record(
            records, SUITE, RUNTIME_LABEL, BENCH_BYTES, "vec-clone", "batch", n,
            label.clone(), warmup, n, stats,
        );
        print_stats(&label, stats, records.last().unwrap().ops_per_second());
    }
}

/// `Arc::clone` bumps a refcount and copies nothing — the tokio counterpart to
/// knitting's `ProcessSharedBuffer`, which moves only an fd reference.
async fn run_arc(records: &mut Vec<BenchRecord>) {
    print_header(BENCH_ZERO_COPY, "batch");
    let payloads: Vec<Arc<Vec<u8>>> = BYTE_FILL_VALUES
        .iter()
        .map(|&fill| Arc::new(vec![fill; PAYLOAD_BYTES]))
        .collect();

    for &n in BATCH_SIZES {
        let warmup = warmup_iters(n);
        let mut samples: Vec<Duration> = Vec::with_capacity(ITERATIONS + warmup);
        let (req_tx, mut req_rx) =
            mpsc::channel::<(Arc<Vec<u8>>, oneshot::Sender<Arc<Vec<u8>>>)>(n * 2);

        tokio::spawn(async move {
            while let Some((message, reply_tx)) = req_rx.recv().await {
                let _ = reply_tx.send(message);
            }
        });

        for i in 0..(ITERATIONS + warmup) {
            let start = Instant::now();
            let mut handles = Vec::with_capacity(n);
            for j in 0..n {
                let payload = Arc::clone(&payloads[(i + j) % payloads.len()]);
                let (reply_tx, reply_rx) = oneshot::channel::<Arc<Vec<u8>>>();
                req_tx.send((payload, reply_tx)).await.unwrap();
                handles.push(reply_rx);
            }
            for reply in join_all(handles).await {
                std::hint::black_box(reply.unwrap());
            }
            if i >= warmup {
                samples.push(start.elapsed());
            }
        }

        let stats = summarize_samples(&mut samples);
        let label = format!("n={}", n);
        push_record(
            records, SUITE, RUNTIME_LABEL, BENCH_ZERO_COPY, "Arc<Vec<u8>>", "batch", n,
            label.clone(), warmup, n, stats,
        );
        print_stats(&label, stats, records.last().unwrap().ops_per_second());
    }
}

async fn run_bytes_sweep(records: &mut Vec<BenchRecord>) {
    print_header(
        &format!(
            "{} ({} -> {})",
            BENCH_SWEEP,
            fmt_binary_bytes(SWEEP_MIN_BYTES),
            fmt_binary_bytes(PAYLOAD_BYTES)
        ),
        "size",
    );

    let warmup = warmup_iters(SWEEP_BATCH);
    for bytes in power_of_two_sizes(SWEEP_MIN_BYTES, PAYLOAD_BYTES) {
        let iterations = sweep_iterations(bytes);
        let mut samples: Vec<Duration> = Vec::with_capacity(iterations + warmup);
        let payloads = make_byte_payloads(bytes);
        let (req_tx, mut req_rx) =
            mpsc::channel::<(Vec<u8>, oneshot::Sender<Vec<u8>>)>(SWEEP_BATCH * 2);

        tokio::spawn(async move {
            while let Some((message, reply_tx)) = req_rx.recv().await {
                let _ = reply_tx.send(message.clone());
            }
        });

        for i in 0..(iterations + warmup) {
            let start = Instant::now();
            let mut handles = Vec::with_capacity(SWEEP_BATCH);
            for j in 0..SWEEP_BATCH {
                let payload = payloads[(i + j) % payloads.len()].clone();
                let (reply_tx, reply_rx) = oneshot::channel::<Vec<u8>>();
                req_tx.send((payload, reply_tx)).await.unwrap();
                handles.push(reply_rx);
            }
            for reply in join_all(handles).await {
                std::hint::black_box(reply.unwrap());
            }
            if i >= warmup {
                samples.push(start.elapsed());
            }
        }

        let stats = summarize_samples(&mut samples);
        let label = fmt_binary_bytes(bytes);
        push_record_with_iterations(
            records, SUITE, RUNTIME_LABEL, BENCH_SWEEP, "vec-clone", "size_bytes", bytes,
            label.clone(), iterations, warmup, SWEEP_BATCH, stats,
        );
        print_stats(&label, stats, records.last().unwrap().ops_per_second());
    }
}

async fn run_arc_sweep(records: &mut Vec<BenchRecord>) {
    print_header(
        &format!(
            "{} ({} -> {})",
            BENCH_SMALL_SWEEP,
            fmt_binary_bytes(SWEEP_MIN_BYTES),
            fmt_binary_bytes(ARC_SWEEP_MAX_BYTES)
        ),
        "size",
    );

    let warmup = warmup_iters(SWEEP_BATCH);
    for bytes in power_of_two_sizes(SWEEP_MIN_BYTES, ARC_SWEEP_MAX_BYTES) {
        let iterations = sweep_iterations(bytes);
        let mut samples: Vec<Duration> = Vec::with_capacity(iterations + warmup);
        let payloads: Vec<Arc<Vec<u8>>> = BYTE_FILL_VALUES
            .iter()
            .map(|&fill| Arc::new(vec![fill; bytes]))
            .collect();
        let (req_tx, mut req_rx) =
            mpsc::channel::<(Arc<Vec<u8>>, oneshot::Sender<Arc<Vec<u8>>>)>(SWEEP_BATCH * 2);

        tokio::spawn(async move {
            while let Some((message, reply_tx)) = req_rx.recv().await {
                let _ = reply_tx.send(message);
            }
        });

        for i in 0..(iterations + warmup) {
            let start = Instant::now();
            let mut handles = Vec::with_capacity(SWEEP_BATCH);
            for j in 0..SWEEP_BATCH {
                let payload = Arc::clone(&payloads[(i + j) % payloads.len()]);
                let (reply_tx, reply_rx) = oneshot::channel::<Arc<Vec<u8>>>();
                req_tx.send((payload, reply_tx)).await.unwrap();
                handles.push(reply_rx);
            }
            for reply in join_all(handles).await {
                std::hint::black_box(reply.unwrap());
            }
            if i >= warmup {
                samples.push(start.elapsed());
            }
        }

        let stats = summarize_samples(&mut samples);
        let label = fmt_binary_bytes(bytes);
        push_record_with_iterations(
            records, SUITE, RUNTIME_LABEL, BENCH_SMALL_SWEEP, "Arc<Vec<u8>>", "size_bytes", bytes,
            label.clone(), iterations, warmup, SWEEP_BATCH, stats,
        );
        print_stats(&label, stats, records.last().unwrap().ops_per_second());
    }
}

#[tokio::main(worker_threads = 1)]
async fn main() -> io::Result<()> {
    let write_csv = env::args().skip(1).any(|arg| arg == "--csv");
    let mut records = Vec::new();

    println!("runtime:  {} (worker_threads = 1)", RUNTIME_LABEL);
    println!("suite:    {} (baseline)", SUITE);

    run_f64(&mut records).await;
    run_bytes(&mut records).await;
    run_arc(&mut records).await;
    run_bytes_sweep(&mut records).await;
    run_arc_sweep(&mut records).await;

    if write_csv {
        println!("\nwrote: {}", write_csv_report(&records, SUITE)?.display());
    }
    Ok(())
}
