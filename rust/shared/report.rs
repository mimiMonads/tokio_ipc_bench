//! Sample statistics and the result record, kept column-for-column identical to
//! `src/shared/report.ts` so tokio rows and knitting rows land in one table.

pub const ITERATIONS: usize = 500;
pub const WARMUP: usize = 50;
pub const WARMUP_N1: usize = 200;
pub const BATCH_SIZES: &[usize] = &[1, 10, 100];

#[derive(Clone, Copy)]
pub struct BenchStats {
    pub avg_ns: f64,
    pub min_ns: f64,
    pub p50_ns: f64,
    pub p75_ns: f64,
    pub p99_ns: f64,
    pub max_ns: f64,
}

pub struct BenchRecord {
    pub suite: &'static str,
    pub implementation: &'static str,
    pub runtime: String,
    pub benchmark: String,
    pub arm: String,
    pub column_kind: &'static str,
    pub column_value: usize,
    pub column_label: String,
    pub iterations: usize,
    pub warmup: usize,
    pub ops_per_iteration: usize,
    pub stats: BenchStats,
}

impl BenchRecord {
    pub fn ops_per_second(&self) -> f64 {
        if self.stats.avg_ns == 0.0 {
            0.0
        } else {
            (self.ops_per_iteration as f64 * 1e9) / self.stats.avg_ns
        }
    }
}

/// Single calls are noisier and cheaper, so they get a longer warmup.
pub fn warmup_iters(batch: usize) -> usize {
    if batch == 1 {
        WARMUP_N1
    } else {
        WARMUP
    }
}

pub fn summarize_samples(samples: &mut [std::time::Duration]) -> BenchStats {
    samples.sort();
    let len = samples.len();
    let at = |percentile: usize| samples[(len * percentile / 100).min(len - 1)].as_nanos() as f64;
    let total: std::time::Duration = samples.iter().sum();
    BenchStats {
        avg_ns: total.as_nanos() as f64 / len as f64,
        min_ns: samples[0].as_nanos() as f64,
        p50_ns: at(50),
        p75_ns: at(75),
        p99_ns: at(99),
        max_ns: samples[len - 1].as_nanos() as f64,
    }
}

#[allow(clippy::too_many_arguments)]
pub fn push_record(
    records: &mut Vec<BenchRecord>,
    suite: &'static str,
    runtime: &str,
    benchmark: &str,
    arm: &str,
    column_kind: &'static str,
    column_value: usize,
    column_label: String,
    warmup: usize,
    ops_per_iteration: usize,
    stats: BenchStats,
) {
    push_record_with_iterations(
        records, suite, runtime, benchmark, arm, column_kind, column_value, column_label,
        ITERATIONS, warmup, ops_per_iteration, stats,
    );
}

/// Sweep steps run fewer iterations at large payloads; the count is recorded
/// per row so a row always says how many samples produced it.
#[allow(clippy::too_many_arguments)]
pub fn push_record_with_iterations(
    records: &mut Vec<BenchRecord>,
    suite: &'static str,
    runtime: &str,
    benchmark: &str,
    arm: &str,
    column_kind: &'static str,
    column_value: usize,
    column_label: String,
    iterations: usize,
    warmup: usize,
    ops_per_iteration: usize,
    stats: BenchStats,
) {
    records.push(BenchRecord {
        suite,
        implementation: "tokio",
        runtime: runtime.to_string(),
        benchmark: benchmark.to_string(),
        arm: arm.to_string(),
        column_kind,
        column_value,
        column_label,
        iterations,
        warmup,
        ops_per_iteration,
        stats,
    });
}
