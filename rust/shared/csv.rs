//! CSV output. The column list matches `SAMPLE_CSV_COLUMNS` in
//! `src/shared/report.ts` exactly, so one `cat` produces a combined table.
//!
//! Machine identity is not detected here. `scripts/bench.mjs` captures the
//! environment once, in one place, and passes it down as `BENCH_MACHINE` and
//! `BENCH_RUN_ID`; a second detector in Rust would be a second thing to keep
//! true.

use std::{
    env,
    fs::{create_dir_all, write},
    io,
    path::PathBuf,
    time::{SystemTime, UNIX_EPOCH},
};

use crate::shared::report::BenchRecord;

pub const CSV_HEADER: &str = "run_id,suite,implementation,runtime,engine,knitting_version,machine,benchmark,arm,axis_kind,axis_value,axis_label,iterations,warmup,ops_per_iteration,avg_ns,min_ns,p50_ns,p75_ns,p99_ns,max_ns,ops_per_second";

pub fn unix_time_millis() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
}

/// The run this process belongs to. Set by the harness so a tokio row lands in
/// the same `results/<runId>/` directory as the knitting rows it is compared to.
pub fn run_id() -> String {
    env::var("BENCH_RUN_ID").unwrap_or_else(|_| unix_time_millis().to_string())
}

pub fn machine() -> String {
    env::var("BENCH_MACHINE").unwrap_or_else(|_| "unknown".to_string())
}

fn csv_escape(value: &str) -> String {
    if value.contains([',', '"', '\n']) {
        format!("\"{}\"", value.replace('"', "\"\""))
    } else {
        value.to_string()
    }
}

pub fn write_csv_report(records: &[BenchRecord], suite: &str) -> io::Result<PathBuf> {
    let run = run_id();
    let directory = PathBuf::from("results").join(&run);
    create_dir_all(&directory)?;
    let output_path = directory.join(format!("{suite}-tokio.csv"));

    let mut csv = String::from(CSV_HEADER);
    csv.push('\n');
    for record in records {
        csv.push_str(
            &[
                csv_escape(&run),
                csv_escape(record.suite),
                csv_escape(record.implementation),
                csv_escape(&record.runtime),
                csv_escape("native"),
                csv_escape("n/a"),
                csv_escape(&machine()),
                csv_escape(&record.benchmark),
                csv_escape(&record.arm),
                csv_escape(record.column_kind),
                record.column_value.to_string(),
                csv_escape(&record.column_label),
                record.iterations.to_string(),
                record.warmup.to_string(),
                record.ops_per_iteration.to_string(),
                record.stats.avg_ns.to_string(),
                record.stats.min_ns.to_string(),
                record.stats.p50_ns.to_string(),
                record.stats.p75_ns.to_string(),
                record.stats.p99_ns.to_string(),
                record.stats.max_ns.to_string(),
                format!("{:.2}", record.ops_per_second()),
            ]
            .join(","),
        );
        csv.push('\n');
    }

    write(&output_path, csv)?;
    Ok(output_path)
}
