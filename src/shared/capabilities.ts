// Capability detection.
//
// Pool options are not uniform across knitting versions, and an option a
// version does not know is not always rejected. 0.1.70 resolves
// `host.stealClaim` with `host?.stealClaim ?? env ?? "dekker"` and never
// validates it, so passing `"ticket"` there runs *dekker* under a ticket label.
// 0.1.71 replaced `"cas-mask"` with `"ticket"` and validates the value.
//
// Benchmarking a silently-aliased arm would publish two identical columns under
// two different names, so this module establishes what the installed version
// actually supports before any arm is run, and records how it found out.

import { knittingVersion } from "./env.ts";

export type ClaimDiscipline = "ticket" | "dekker" | "cas-mask";

/** How the supported set was established. Recorded alongside results. */
export type CapabilitySource = "probed" | "version-table";

export type ClaimSupport = {
  disciplines: ClaimDiscipline[];
  source: CapabilitySource;
  /** True when the runtime rejects an unknown discipline, making probing sound. */
  validatesUnknown: boolean;
  notes: string[];
};

const ALL_CLAIMS: ClaimDiscipline[] = ["ticket", "dekker", "cas-mask"];
const UNSUPPORTED_SENTINEL = "__knitting_bench_unsupported__";

export const compareVersions = (left: string, right: string): number => {
  const parse = (value: string) => value.split(/[.-]/).map((part) => Number.parseInt(part, 10) || 0);
  const a = parse(left);
  const b = parse(right);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
};

/**
 * What a version is documented to accept, used only when the installed version
 * does not reject unknown values and probing would therefore prove nothing.
 */
export const claimDisciplinesForVersion = (version: string): ClaimDiscipline[] =>
  compareVersions(version, "0.1.71") >= 0 ? ["ticket", "dekker"] : ["dekker", "cas-mask"];

/**
 * `construct` must build and immediately dispose a pool for the given
 * discipline. The caller supplies it because only a module that exports tasks
 * can create a pool.
 */
export const probeClaimDisciplines = async (
  construct: (claim: string) => Promise<void>,
): Promise<ClaimSupport> => {
  const version = knittingVersion();
  const notes: string[] = [];

  let validatesUnknown = false;
  try {
    await construct(UNSUPPORTED_SENTINEL);
  } catch {
    validatesUnknown = true;
  }

  if (!validatesUnknown) {
    const disciplines = claimDisciplinesForVersion(version);
    notes.push(
      `knitting ${version} accepts any host.stealClaim value without validating it, so unsupported disciplines cannot be detected by probing; the arm list comes from the version table and unlisted disciplines are skipped rather than run under an alias.`,
    );
    return { disciplines, source: "version-table", validatesUnknown, notes };
  }

  const disciplines: ClaimDiscipline[] = [];
  for (const claim of ALL_CLAIMS) {
    try {
      await construct(claim);
      disciplines.push(claim);
    } catch {
      notes.push(`host.stealClaim "${claim}" rejected by knitting ${version}`);
    }
  }
  return { disciplines, source: "probed", validatesUnknown, notes };
};
