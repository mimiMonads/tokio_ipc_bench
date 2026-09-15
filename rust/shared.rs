//! Shared pieces of the tokio baselines: sample statistics, the result record
//! shape, CSV output matching the TypeScript suites, and console formatting.

// Each binary uses a different subset of these helpers, so anything unused by
// one of them is not dead code in the crate — only in that binary.
#![allow(dead_code)]

pub mod csv;
pub mod display;
pub mod payloads;
pub mod report;
