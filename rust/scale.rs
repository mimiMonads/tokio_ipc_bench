mod shared;

use std::{
    io,
    time::{Duration, Instant},
};

use futures::future::join_all;
use tokio::sync::{mpsc, oneshot};

use shared::csv::write_csv_report;
use shared::display::{print_header, print_stats};
use shared::report::{push_record_with_iterations, summarize_samples, BenchRecord};

const SUITE: &str = "scale";
const RUNTIME_LABEL: &str = "tokio 1.49 mpsc";

const F64_BATCH_PER_WORKER: usize = 256;
const BYTE_BATCH_PER_WORKER: usize = 32;
const PAYLOAD_BYTES: usize = 512;
const WARMUP_BATCHES: usize = 10;
const BYTE_FILL_VALUES: &[u8] = &[0xAB, 0xBC, 0xCD, 0xDE];

struct F64Request {
    value: f64,
    reply_tx: oneshot::Sender<f64>,
}

struct BytesRequest {
    value: Vec<u8>,
    reply_tx: oneshot::Sender<Vec<u8>>,
}

enum WorkerRequest {
    F64(F64Request),
    Bytes(BytesRequest),
}

struct Config {
    workers: usize,
    duration: Duration,
    /// Opt-in, matching tokio-latency: a bare run prints and writes nothing, so
    /// it cannot leave a stray results directory behind.
    write_csv: bool,
}

fn parse_positive_usize(name: &str, value: Option<String>) -> io::Result<usize> {
    value
        .ok_or_else(|| {
            io::Error::new(io::ErrorKind::InvalidInput, format!("missing {name} value"))
        })?
        .parse::<usize>()
        .ok()
        .filter(|value| *value > 0)
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, format!("invalid {name} value")))
}

fn parse_config() -> io::Result<Config> {
    let mut workers = 1usize;
    let mut duration_ms = 10_000usize;
    let mut write_csv = false;
    let mut args = std::env::args().skip(1);

    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--workers" => workers = parse_positive_usize("--workers", args.next())?,
            "--duration-ms" => duration_ms = parse_positive_usize("--duration-ms", args.next())?,
            "--csv" => write_csv = true,
            _ => {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidInput,
                    format!("unknown option: {arg}"),
                ))
            }
        }
    }

    Ok(Config {
        workers,
        duration: Duration::from_millis(duration_ms as u64),
        write_csv,
    })
}

fn make_byte_payloads(bytes: usize) -> Vec<Vec<u8>> {
    BYTE_FILL_VALUES
        .iter()
        .map(|fill_value| vec![*fill_value; bytes])
        .collect()
}

async fn run_batch(
    worker_txs: &[mpsc::Sender<WorkerRequest>],
    payloads: &[Vec<u8>],
    turn: &mut usize,
    sink: &mut usize,
) {
    let workers = worker_txs.len();
    let f64_batch = F64_BATCH_PER_WORKER * workers;
    let byte_batch = BYTE_BATCH_PER_WORKER * workers;
    // Issue requests on the host and collect replies, matching the JS host loop.
    // Only the persistent echo workers need spawned tasks.
    let mut number_handles = Vec::with_capacity(f64_batch);

    for j in 0..f64_batch {
        let tx = &worker_txs[(*turn + j) % workers];
        let value = 42.0 + ((*turn + j) & 255) as f64;
        let (reply_tx, reply_rx) = oneshot::channel::<f64>();
        tx.send(WorkerRequest::F64(F64Request { value, reply_tx }))
            .await
            .unwrap();
        number_handles.push(reply_rx);
    }

    let mut byte_handles = Vec::with_capacity(byte_batch);
    for j in 0..byte_batch {
        let tx = &worker_txs[(*turn + j) % workers];
        let payload = payloads[(*turn + j) % payloads.len()].clone();
        let (reply_tx, reply_rx) = oneshot::channel::<Vec<u8>>();
        tx.send(WorkerRequest::Bytes(BytesRequest {
            value: payload,
            reply_tx,
        }))
        .await
        .unwrap();
        byte_handles.push(reply_rx);
    }

    for task in join_all(number_handles).await {
        *sink ^= task.unwrap() as usize;
    }
    for task in join_all(byte_handles).await {
        *sink ^= task.unwrap().len();
    }
    *turn += 1;
}

async fn run(config: Config) -> io::Result<()> {
    let mut worker_txs = Vec::with_capacity(config.workers);
    let queue_capacity = (F64_BATCH_PER_WORKER + BYTE_BATCH_PER_WORKER) * 2;

    for _ in 0..config.workers {
        let (tx, mut rx) = mpsc::channel::<WorkerRequest>(queue_capacity);
        tokio::spawn(async move {
            while let Some(request) = rx.recv().await {
                match request {
                    WorkerRequest::F64(F64Request { value, reply_tx }) => {
                        let _ = reply_tx.send(value);
                    }
                    WorkerRequest::Bytes(BytesRequest { value, reply_tx }) => {
                        let _ = reply_tx.send(value.clone());
                    }
                }
            }
        });
        worker_txs.push(tx);
    }

    let f64_batch = F64_BATCH_PER_WORKER * config.workers;
    let byte_batch = BYTE_BATCH_PER_WORKER * config.workers;
    let payloads = make_byte_payloads(PAYLOAD_BYTES);
    let mut sink = 0usize;
    let mut turn = 0usize;

    println!("baseline: tokio scale (mpsc)");
    println!(
        "workers={} target_duration_ms={} warmup_batches={} f64_batch_per_worker={} bytes_batch_per_worker={} f64_batch={} bytes_batch={} payload_bytes={}",
        config.workers,
        config.duration.as_millis(),
        WARMUP_BATCHES,
        F64_BATCH_PER_WORKER,
        BYTE_BATCH_PER_WORKER,
        f64_batch,
        byte_batch,
        PAYLOAD_BYTES,
    );

    for _ in 0..WARMUP_BATCHES {
        run_batch(&worker_txs, &payloads, &mut turn, &mut sink).await;
    }

    let started_at = Instant::now();
    let mut samples: Vec<Duration> = Vec::new();
    while started_at.elapsed() < config.duration {
        let batch_started = Instant::now();
        run_batch(&worker_txs, &payloads, &mut turn, &mut sink).await;
        samples.push(batch_started.elapsed());
    }
    let completed_batches = samples.len();
    let elapsed_ms = started_at.elapsed().as_secs_f64() * 1_000.0;

    let stats = summarize_samples(&mut samples);
    let mut records: Vec<BenchRecord> = Vec::new();
    push_record_with_iterations(
        &mut records,
        SUITE,
        RUNTIME_LABEL,
        &format!(
            "mixed echo ({F64_BATCH_PER_WORKER} f64 + {BYTE_BATCH_PER_WORKER} x {PAYLOAD_BYTES}B per worker)"
        ),
        "mpsc+oneshot",
        "threads",
        config.workers,
        format!("w={}", config.workers),
        completed_batches,
        WARMUP_BATCHES,
        f64_batch + byte_batch,
        stats,
    );

    print_header(&format!("scale: {} workers", config.workers), "baseline");
    print_stats("tokio", stats, records[0].ops_per_second());

    // Shared protocol — every scale implementation prints exactly these keys.
    println!("completed_batches={completed_batches}");
    println!("f64_messages={}", completed_batches * f64_batch);
    println!("byte_messages={}", completed_batches * byte_batch);
    println!("payload_bytes={PAYLOAD_BYTES}");
    println!("elapsed_ms={elapsed_ms:.3}");
    println!("sink={sink}");

    if config.write_csv {
        println!(
            "wrote: {}",
            write_csv_report(&records, &format!("{SUITE}-w{}", config.workers))?.display()
        );
    }

    Ok(())
}

fn main() -> io::Result<()> {
    let config = parse_config()?;
    tokio::runtime::Builder::new_multi_thread()
        .worker_threads(config.workers)
        .enable_all()
        .build()?
        .block_on(run(config))
}
