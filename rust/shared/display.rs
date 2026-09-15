//! Console formatting, matching `src/shared/format.ts` column for column.

use crate::shared::report::BenchStats;

const LABEL_WIDTH: usize = 22;
const VALUE_WIDTH: usize = 12;

pub fn fmt_ns(ns: f64) -> String {
    if ns >= 1_000_000_000.0 {
        format!("{:.2} s", ns / 1_000_000_000.0)
    } else if ns >= 1_000_000.0 {
        format!("{:.2} ms", ns / 1_000_000.0)
    } else if ns >= 1_000.0 {
        format!("{:.2} \u{00B5}s", ns / 1_000.0)
    } else {
        format!("{:.2} ns", ns)
    }
}

pub fn fmt_binary_bytes(bytes: usize) -> String {
    if bytes >= 1024 * 1024 {
        format!("{} MiB", bytes / (1024 * 1024))
    } else if bytes >= 1024 {
        format!("{} KiB", bytes / 1024)
    } else {
        format!("{} B", bytes)
    }
}

pub fn fmt_rate(per_second: f64) -> String {
    if per_second >= 1e6 {
        format!("{:.2}M/s", per_second / 1e6)
    } else if per_second >= 1e3 {
        format!("{:.1}k/s", per_second / 1e3)
    } else {
        format!("{:.0}/s", per_second)
    }
}

pub fn print_header(title: &str, label: &str) {
    println!("\n--- {} ---", title);
    let mut line = format!("{:<width$}", label, width = LABEL_WIDTH);
    for column in ["avg", "min", "p50", "p99", "max", "ops/s"] {
        line.push_str(&format!("{:>width$}", column, width = VALUE_WIDTH));
    }
    println!("{}", line);
    println!("{}", "-".repeat(LABEL_WIDTH + VALUE_WIDTH * 6));
}

pub fn print_stats(label: &str, stats: BenchStats, per_second: f64) {
    let mut line = format!("{:<width$}", label, width = LABEL_WIDTH);
    for value in [
        fmt_ns(stats.avg_ns),
        fmt_ns(stats.min_ns),
        fmt_ns(stats.p50_ns),
        fmt_ns(stats.p99_ns),
        fmt_ns(stats.max_ns),
        fmt_rate(per_second),
    ] {
        line.push_str(&format!("{:>width$}", value, width = VALUE_WIDTH));
    }
    println!("{}", line);
}
