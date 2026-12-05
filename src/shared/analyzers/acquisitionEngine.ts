// sites-pinned: none - Test-suite reduction removed the bound test.
import { accessSync, chmodSync, constants, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { tmpdir } from "node:os";
import { hashContent } from "../hash.js";
import { resolveWithinRoot } from "../io/pathContainment.js";
import {
  resolveSpawnDeadline,
  runTrackedAsync,
  TRACKED_CHILD_DEADLINE_MS,
  type RunTrackedResult,
  type SpawnDeadline,
} from "../tooling/exec.js";
import type { AnalyzerSetting, AnalyzerConsentDecision } from "../analyzerPolicy.js";
import {
  normalizeGenericExternalResults,
  normalizeGenericExternalEdges,
} from "./normalizeExternal.js";
import {
  readParseOutcome,
  type ExternalAnalyzerParseOutcome,
  type ExternalAnalyzerParsedItem,
  type ExternalAnalyzerResults,
  type ExternalAnalyzerToolStatus,
  type ExternalAnalyzerToolStatusValue,
} from "./types.js";
import {
  resolveBinary,
  type BinaryResolveOptions,
  type BinarySpec,
  type BinaryUnavailableReason,
} from "./binaryAcquisition.js";

/**
 * External analyzer acquisition engine.
 *
 * On-demand acquisition + ephemeral execution of mature, ecosystem-native
 * analyzers (eslint, ruff, cargo-clippy, …). Distinct from the in-tree
 * `LanguageAnalyzer` registry (which enriches the regex floor from a resolved
 * npm package directory): this engine *runs an external tool as a subprocess* and
 * normalizes its native output through the EXISTING adapter seam
 * (`normalizeExternal.ts`) into {@link ExternalAnalyzerResults}, which then
 * re-enters the graph/risk artifacts through the shared
 * CCU-analyzer-merge-helper-seam pair.
 *
 * Design invariants (all enforced here, never by host discretion):
 *  - **No baked-in language→tool / OS→runner table.** Ecosystem is detected
 *    deterministically from repo marker files; the runner (npx/pipx/cargo/bundle)
 *    is capability-probed at RUNTIME (`--version`) before any tool spawn.
 *  - **Single subprocess-SPAWN admission chokepoint** (`admitSpawn`): EVERY
 *    non-DEFAULT candidate is gated on the per-run consent token regardless of
 *    its `AnalyzerSetting` (auto|ephemeral|permanent) — even a `permanent`,
 *    pre-installed tool cannot spawn without consent (CE-005). The small
 *    value-curated DEFAULT set runs without prompting.
 *  - **Own-vs-acquire boundary.** git-history is OWNED in-house and is rejected at
 *    registration — never acquired here. Secret scanning is ACQUIRED (gitleaks).
 *  - **Run-safety gate written once** (`runSafetyGate`): capability-probe, pin
 *    version, read-only/sandboxed argv, degrade-to-empty.
 *  - **Degrade-to-empty + report-skipped-never-silently.** Every candidate
 *    yields exactly one {@link ExternalAnalyzerToolStatus}; a failure never
 *    throws and never silently drops the candidate.
 */

/**
 * This layer's OWN cap for one acquired-analyzer child (capability probe, the
 * real analyzer run, and the runner fetch that precedes it).
 *
 * It is the fold child deadline, NOT a second hand-typed number. The former
 * value here was a literal ten minutes — ten times what the tightest real caller
 * waits (vitest's own 300-second per-file budget, and the one-bounded-step fold)
 * — so an analyzer that never exited held its caller for a bound the caller
 * could not outlive, and the caller's `Test timed out in 300000ms` named neither
 * the child nor the argv. A cap is only meaningful relative to the caller that
 * must outlive it, so this layer declares the same one the rest of the fold
 * does and lets {@link resolveSpawnDeadline} fold in the caller's own remaining
 * budget below.
 *
 * The miss classifies `ETIMEDOUT` and degrades to a reported tool failure
 * (`spawn_error`), never a hang.
 */
export const ANALYZER_CHILD_DEADLINE_MS: number = TRACKED_CHILD_DEADLINE_MS;

/**
 * Tool ids OWNED in-house and never acquired. Only git-history mining is OWNED — it
 * is a truly-agnostic signal with no ecosystem tool. Secret scanning is ACQUIRED
 * (gitleaks), not owned, so it is deliberately NOT listed here.
 */
export const OWNED_TOOL_IDS = new Set<string>([
  "git-history",
  "git-history-mining",
]);

/**
 * Ecosystem runners this engine knows how to drive. `npx`/`pipx`/`cargo`/`bundle` acquire
 * + run a pinned package ephemerally; `binary` runs a standalone release binary
 * resolved (and downloaded-if-absent) by the binary-acquisition seam.
 */
export type EcosystemRunner = "npx" | "pipx" | "cargo" | "bundle" | "binary";

/**
 * Safety properties of an external analyzer. `defaultRun` eligibility derives
 * from these: `config_execution !== "executable" && !network_egress && version_pinning === "pinned"`.
 */
export interface AnalyzerSafetyProfile {
  /** Whether the tool might execute repo code during config loading. */
  config_execution: "none" | "inert-data" | "executable";
  /** Whether the tool might make network requests outside the local repo. */
  network_egress: boolean;
  /** How strictly the tool version is pinned. */
  version_pinning: "pinned" | "toolchain-resolved" | "unpinned";
}

/**
 * One acquirable external analyzer. `defaultRun: true` marks a member of the
 * small value-curated set that may run without a consent token; everything else
 * is gated on the per-run consent token at the spawn chokepoint.
 */
export interface AnalyzerInvocationContext {
  /** Allocated once by the engine, inside this invocation's private directory. */
  readonly reportPath?: string;
  /** Local rules override supported by Semgrep only. */
  readonly localRules?: string;
  /** Root-relative POSIX paths from the candidate's {@link ExternalAnalyzerCandidate.discoverInputs}. */
  readonly inputs?: readonly string[];
}

/** What {@link ExternalAnalyzerCandidate.discoverInputs} established. */
export type AnalyzerInputDiscovery =
  | { ok: true; paths: readonly string[] }
  | { ok: false; reason: string };

export interface ExternalAnalyzerCandidate {
  /** Stable id; also the `analyzers.<id>` session-config key. */
  id: string;
  /** Runner that acquires + executes the tool ephemerally. */
  runner: EcosystemRunner;
  /**
   * Pinned tool spec, e.g. "eslint@9.39.5" / "ruff==0.5.0". A candidate whose
   * `safetyProfile.version_pinning` is `"pinned"` must name an EXACT version, never a
   * range — pinned to a range is a promise the registry cannot keep, and the
   * candidates safety contract test refuses it.
   */
  spec: string;
  /**
   * Exact specs installed ALONGSIDE {@link spec} for one ephemeral run — for a tool
   * whose own peer range is looser than the versions it actually works against. The
   * npx runner then names the tool's executable explicitly, because supplying
   * packages (`-p`) supplies no command. Omit when the tool's own resolution is
   * sound: the peers-free argv is deliberately unchanged.
   */
  peers?: readonly string[];
  /** For npm tools whose transitive graph must be fixed, use this bundled npm lock
   * instead of npx resolution. The entrypoint is relative to the installed tree. */
  npmLock?: {
    lock: { packages: { "": { dependencies: Record<string, string> } } };
    entrypoint: string;
  };
  /**
   * The tool's executable name. Required explicitly for pipx: a distribution
   * spec does not identify its application. For npx with {@link peers}, defaults
   * to the package name parsed off {@link spec}; unused by other runners.
   */
  bin?: string;
  /** Safety profile indicating whether this tool is safe to run by default. */
  safetyProfile: AnalyzerSafetyProfile;
  /**
   * One human line: what this analyzer detects. Rendered into the Item B
   * consent offer so the operator decides from the tool's own words, never a
   * host improvisation. Optional only for test fixtures — every registered
   * candidate carries one (pinned by the candidates safety contract test).
   */
  purpose?: string;
  /**
   * Build the read-only argv for the tool given the resolved runner argv prefix
   * and repo root. MUST NOT request fixes/writes — acquisition is observe-only.
   */
  buildArgv(runnerPrefix: string[], root: string, context?: AnalyzerInvocationContext): string[];
  /**
   * For a tool whose own file discovery cannot be trusted to honour the
   * repository's ignore rules: name the exact inputs instead. The engine awaits
   * it after admission and hands the paths to {@link buildArgv} as
   * `context.inputs`. A failed discovery fails the run (`failed`), never a
   * silent scan of nothing.
   */
  discoverInputs?(root: string): Promise<AnalyzerInputDiscovery>;
  /**
   * Optional negative-evidence receipt: exactly the repo-relative paths this
   * invocation covers and a digest of its effective tool version, rules,
   * options and environment.
   * Omit when any of those inputs cannot be established; a command or version
   * match alone is not authority to say a lead is gone.
   */
  comparisonScope?(root: string, context: AnalyzerInvocationContext, argv?: readonly string[]): {
    paths: readonly string[];
    configurationFingerprint: string;
    /** Nonzero code documented to mean a completed scan with findings. */
    completedFindingsExit?: number;
  } | undefined;
  /** Candidate-specific review completion, not a comparison receipt. */
  assessScanCompletion?(scan: {
    exitCode: number | null;
    version: string | undefined;
    root: string;
    inputPaths: readonly string[] | undefined;
    findingPaths: readonly string[];
    stderr: string;
  }): "complete-findings" | "incomplete" | undefined;
  /** Private, engine-owned file report. Raw output/error snippets are withheld. */
  managedReport?: boolean;
  /** Do not persist raw child stdout/stderr excerpts; retain parsed status and notes. */
  diagnosticSnippets?: false;
  /**
   * Parse the tool's stdout into the generic item shape consumed by
   * `normalizeGenericExternalResults`. NEVER throws — but a degradation must be
   * REPORTED, not swallowed: return the {@link ExternalAnalyzerParseReport} form
   * carrying `parse_failed` / `dropped_rows` so the engine can classify the run,
   * because a bare `[]` is byte-identical to a genuinely clean scan.
   */
  parse(stdout: string, root?: string): ExternalAnalyzerParseOutcome;
  /**
   * For tools that ONLY report to a file (e.g. gitleaks) rather than stdout: the
   * report path the tool was told to write (must match `buildArgv`). When set, the
   * engine reads this file and passes its contents to `parse` instead of stdout.
   * Missing/unreadable reports fail; the legacy file is best-effort removed.
   * Prefer managedReport for private, invocation-owned resources. Omit for stdout tools.
   */
  reportFile?(root: string): string;
  /** Whether this ecosystem is present (marker file detection). */
  detect(root: string): boolean;
  /** Member of the value-curated DEFAULT set (runs without prompting). */
  defaultRun: boolean;
  /**
   * Acquisition spec for a `runner: "binary"` candidate — how to probe PATH and,
   * if absent, download + SHA256-verify the pinned release binary. Resolved ahead
   * of the (synchronous) engine by `resolveBinaryCandidates`; ignored for the
   * package-manager runners.
   */
  binary?: BinarySpec;
}

/** Marker-file ecosystem detection — deterministic, no language→tool table. */
function hasAnyMarker(root: string, markers: string[]): boolean {
  return markers.some((m) => existsSync(join(root, m)));
}

export function detectNodeEcosystem(root: string): boolean {
  return hasAnyMarker(root, ["package.json"]);
}

export function detectPythonEcosystem(root: string): boolean {
  return hasAnyMarker(root, ["pyproject.toml", "setup.py", "setup.cfg", "requirements.txt"]);
}

export function detectRustEcosystem(root: string): boolean {
  return hasAnyMarker(root, ["Cargo.toml"]);
}

export function detectRubyEcosystem(root: string): boolean {
  return hasAnyMarker(root, ["Gemfile", "Gemfile.lock", ".rubocop.yml"]);
}

export function detectDockerEcosystem(root: string): boolean {
  return hasAnyMarker(root, ["Dockerfile"]);
}

/**
 * GitHub Actions workflows live under `.github/workflows/`. actionlint only makes
 * sense when that directory exists, so its presence is the ecosystem marker.
 */
export function detectGithubActionsEcosystem(root: string): boolean {
  return hasAnyMarker(root, [join(".github", "workflows")]);
}

/**
 * Map a runner to the capability-probe argv (`--version`) and the argv prefix
 * used to run a pinned tool ephemerally. No OS→runner assumption is baked in:
 * the probe is what proves the runner exists on THIS machine.
 */
function runnerProbeArgv(runner: EcosystemRunner): string[] {
  switch (runner) {
    case "npx": return ["npx", "--version"];
    case "pipx": return ["pipx", "--version"];
    case "cargo": return ["cargo", "--version"];
    case "bundle": return ["bundle", "--version"];
    // `binary` is resolved (+ checksum-gated) ahead of the engine — no runner probe.
    case "binary": return [];
  }
}

/**
 * The npm package name of a spec, i.e. everything before the version separator.
 * The separator is the LAST `@` past index 0, so a scoped name ("@acme/lint@1.2.3")
 * keeps its scope; a spec with no version is its own package name.
 */
function npmPackageName(spec: string): string {
  const at = spec.lastIndexOf("@");
  return at > 0 ? spec.slice(0, at) : spec;
}

function runnerPrefix(candidate: ExternalAnalyzerCandidate): string[] {
  const { runner, spec, peers } = candidate;
  switch (runner) {
    // `-y` so the ephemeral fetch never blocks on a prompt; pinned spec.
    // With peers, the tool and its pinned peers are supplied as PACKAGES (`-p`)
    // and the executable is named separately — `-p` installs, it does not run.
    case "npx": return peers && peers.length > 0
      ? ["npx", "-y", "-p", spec, ...peers.flatMap((p) => ["-p", p]), candidate.bin ?? npmPackageName(spec)]
      : ["npx", "-y", spec];
    case "pipx": return ["pipx", "run", "--spec", spec, candidate.bin!];
    case "cargo": return ["cargo", spec];
    case "bundle": return ["bundle", "exec", spec];
    // For `binary` the resolved executable path is supplied via
    // options.resolvedBinaries and used directly — this is never called.
    case "binary": return [];
  }
}

/**
 * The async command-runner seam. Analyzer spawns run on
 * {@link runTrackedAsync} (the shared exec boundary's async twin) so a stalled
 * child cannot block the event loop and starve the liveness/file-lock
 * heartbeats; tests inject an async fake at this seam.
 *
 * The third parameter is the RESOLVED timeout for this spawn — already
 * `min(this layer's cap, the caller's remaining budget)` by the time it
 * arrives, computed by {@link resolveSpawnDeadline} at the call site. It is a
 * resolved duration rather than a {@link SpawnDeadline} on purpose: the fake
 * runners tests inject do not spawn anything, so a deadline they cannot act on
 * would be bookkeeping. The default runner is the only consumer.
 */
export interface AcquisitionRunner {
  (argv: string[], cwd: string, timeoutMs: number): Promise<RunTrackedResult>;
}

export type { AnalyzerConsentDecision } from "../analyzerPolicy.js";

/** Current-run declines keyed by candidate id. Grants use scoped admission tokens. */
export type AnalyzerConsentDecisions = Record<string, AnalyzerConsentDecision>;

/**
 * A consent token SCOPED to the analyzers the operator was actually offered. This is
 * THE form a caller issues: the grant names its tools, so a grant obtained by
 * offering one analyzer cannot silently admit an analyzer the operator never saw.
 * The former unscoped bare-string form is retired — a run-wide token is expressed
 * as a grant naming every candidate the run offered.
 */
export interface AnalyzerConsentTokenGrant {
  /** Opaque per-run value; never persisted (pinned by the strict AnalyzerPolicy schema). */
  readonly value: string;
  /** The candidate ids this grant authorizes, and only those. */
  readonly tools: readonly string[];
  /** Granted for existing execution only, not package/release acquisition. */
  readonly existingOnlyTools?: readonly string[];
}

export interface ExistingAnalyzerRuntime {
  executable: string;
  localRules?: string;
}

export interface AcquisitionEngineOptions {
  /** Original checkout for already-installed Node tools, never an acquisition destination. */
  installedRepoRoot?: string;
  /** In a native audit, execution alone never grants package or release acquisition. */
  requireAcquisitionConsent?: boolean;
  /** Explicit candidate-specific installed runtime, never an acquisition fallback. */
  existingRuntimes?: Readonly<Record<string, ExistingAnalyzerRuntime>>;
  /** Invocation-scoped detection/admission decisions, shared with budget counting. */
  admissions?: ReadonlyMap<string, string | null>;
  /**
   * The caller's own remaining budget, as an ABSOLUTE instant. Folded into every
   * spawn this engine issues (runner probe, tool run, gitleaks/jscpd report
   * read) as `min(this layer's cap, caller remaining)`, so a child can never be
   * granted a longer wait than the process awaiting it will actually wait. A
   * caller with no budget of its own omits it and inherits
   * {@link ANALYZER_CHILD_DEADLINE_MS}.
   */
  deadline?: SpawnDeadline;
  /**
   * Per-run, tool-SCOPED consent grant. REQUIRED to spawn any non-DEFAULT candidate
   * (and any candidate whose setting is ephemeral/permanent). It is the ONLY way a
   * grant is expressed — there is no durable granted decision. Absent ⇒ only the
   * DEFAULT set runs; everything else is reported `skipped` with a consent note.
   * A grant admits ONLY the candidates it names — and NEVER overrides a recorded
   * "declined".
   */
  consentToken?: AnalyzerConsentTokenGrant;
  /** Per-analyzer settings (auto|ephemeral|permanent|skip|repo). */
  analyzers?: Record<string, AnalyzerSetting>;
  /**
   * CALLER OBLIGATION (declared here, not left to prose): the durable analyzer
   * policy is loaded and BOTH `analyzers` and `analyzerConsent` are passed on EVERY
   * acquisition call; an unreadable policy blocks the step rather than degrading to
   * an empty one; and a consent token is never synthesized on the operator's behalf.
   * Omitting this map leaves a recorded decline UNREPRESENTABLE at the chokepoint —
   * the decision cannot be enforced because it never arrives.
   */
  analyzerConsent?: AnalyzerConsentDecisions;
  /** Injectable command runner; defaults to the shared runTracked. */
  run?: AcquisitionRunner;
  /** Injectable logger; defaults to a no-op (degrade quietly to status records). */
  log?: (...args: unknown[]) => void;
  /**
   * Resolved executable path per `runner: "binary"` candidate id, produced by
   * `resolveBinaryCandidates`. A binary candidate with no entry here is reported
   * `not_resolved` (acquisition failed / was skipped) and never spawned.
   */
  resolvedBinaries?: Record<string, string>;
}

/**
 * The denial vocabulary. An operator refusal and a tool nobody has decided on are
 * DIFFERENT causes and must be distinguishable in the persisted status record — a
 * single conflated string cannot tell an operator that their own decline was the
 * reason. Every CONSENT-channel reason names "consent"; `setting_skip` deliberately
 * does not, because it comes from the settings channel (`analyzers.<id> = "skip"`)
 * and is not a consent decision at all.
 */
export const ANALYZER_DENIAL_REASONS = {
  /** `analyzers.<id> = "skip"` — the settings channel, not the consent record. */
  setting_skip: "setting=skip",
  /** A recorded, durable operator refusal. Terminal: no token overrides it. */
  consent_declined:
    "consent declined by the operator for this analyzer (recorded decision)",
  /** No decision recorded and no token presented — nobody has said yes OR no. */
  consent_not_decided:
    "consent not recorded for this analyzer (not yet decided; no consent token for this run)",
  /** A token was presented, but it was issued for a different analyzer. */
  consent_token_scope:
    "consent token was not issued for this analyzer (scoped consent covers other tools only)",
} as const;

/**
 * Does this consent grant authorize THIS candidate?
 *
 * A grant authorizes exactly the tools it names — a grant obtained by offering
 * tool A cannot admit tool B. There is deliberately no run-wide form: a caller
 * that was authorized for everything issues a grant naming everything it offered.
 */
function consentTokenAdmits(
  consentToken: AnalyzerConsentTokenGrant | undefined,
  candidateId: string,
): "admit" | "out_of_scope" | "absent" {
  if (consentToken === undefined || consentToken === null) return "absent";
  if (typeof consentToken.value !== "string" || consentToken.value.trim().length === 0) {
    return "absent";
  }
  if (!Array.isArray(consentToken.tools)) return "out_of_scope";
  return consentToken.tools.includes(candidateId) ? "admit" : "out_of_scope";
}

/**
 * Single subprocess-SPAWN admission chokepoint. Returns the reason a spawn is
 * NOT admitted, or `undefined` when admitted.
 *
 * ORDER IS THE CONTRACT. A recorded `"declined"` is consulted FIRST — before the
 * settings channel, before the DEFAULT-set short-circuit, and before any consent
 * token — so an operator refusal is a veto for EVERY candidate, including a
 * default-set member, and no token can override it. It also outranks
 * `setting=skip`: both refuse, but only one of them is the operator's own decision,
 * and the REASON is what tells them so. Only then: `skip`, then the DEFAULT set
 * runs unprompted, and finally a consent token admits the candidate it was
 * issued for. There is deliberately no durable-grant arm: consent that outlives
 * its run is consent an operator never gave.
 */
export function admitSpawn(
  candidate: ExternalAnalyzerCandidate,
  setting: AnalyzerSetting,
  consentToken: AnalyzerConsentTokenGrant | undefined,
  recordedDecision?: AnalyzerConsentDecision,
): string | undefined {
  // A recorded refusal is terminal and is read BEFORE anything else — including the
  // settings channel, which would otherwise mask the operator's own decision behind
  // a reason that names a config value instead of their decline.
  if (recordedDecision === "declined") return ANALYZER_DENIAL_REASONS.consent_declined;
  if (setting === "skip") return ANALYZER_DENIAL_REASONS.setting_skip;
  if (candidate.defaultRun) return undefined;
  const tokenVerdict = consentTokenAdmits(consentToken, candidate.id);
  if (tokenVerdict === "admit") return undefined;
  if (tokenVerdict === "out_of_scope") return ANALYZER_DENIAL_REASONS.consent_token_scope;
  return ANALYZER_DENIAL_REASONS.consent_not_decided;
}

/**
 * Local (non-analyzer) spawn admission for the deterministic executors that run
 * repo tooling in place — formatters, syntax resolvers. The decline-first rule
 * is ONE rule regardless of WHAT spawns: a recorded operator `declined` for a
 * tool id vetoes every spawn of that id, exactly as {@link admitSpawn} does for
 * acquired analyzers, and nothing overrides it. Everything else about a local
 * command (resolution order, fallbacks) stays its executor's own business; this
 * gate adds only the veto, so "the operator said no to this tool" can never
 * resolve into a spawn.
 *
 * Deliberately narrower than {@link admitSpawn}: a formatter is not an acquired
 * analyzer — there is no per-run consent offer and no DEFAULT-set notion, only
 * the operator's own refusal. The FULL argv is passed, not just `command`, so
 * the reduction sees a `process.execPath` invocation's script
 * (`node …/prettier.cjs` is `prettier`, never `node` — keying the executable
 * alone would let a recorded decline of `prettier` sail past the repo-local
 * `node_modules` arm). An arm whose real tool sits deeper in the argv than the
 * script (`python -m black`, `uvx black`, `pipx run black`) cannot be derived
 * — pass its id as `declaredToolId`; a declared id always wins over derivation.
 */
export function admitLocalSpawn(
  argv: readonly string[],
  recordedDecisions: AnalyzerConsentDecisions | undefined,
  declaredToolId?: string,
): string | undefined {
  const id = declaredToolId ?? localToolIdFor(argv);
  if (recordedDecisions?.[id] === "declined") {
    return ANALYZER_DENIAL_REASONS.consent_declined;
  }
  return undefined;
}

function lastPathSegment(pathLike: string): string {
  const segments = pathLike.split(/[\\/]/u);
  return segments[segments.length - 1] ?? pathLike;
}

/**
 * Strip the suffixes a tool id hides behind: the Windows shim extensions
 * (`.cmd`/`.bat`/`.exe`/`.com`) and the JS script extensions a `node <script>`
 * invocation runs through (`.js`/`.cjs`/`.mjs`). `prettier.cjs` — the actual
 * entrypoint inside the prettier package — has to reduce to `prettier`, or a
 * recorded decline of `prettier` never matches the arm that runs it.
 */
function stripLauncherSuffix(executableName: string): string {
  return executableName.replace(/\.(cmd|bat|exe|com|cjs|mjs|js)$/iu, "");
}

/**
 * Reduce a local spawn's ARGV to its registry key: the executable's basename
 * with any launcher suffix stripped. `C:\repo\node_modules\.bin\prettier.cmd`,
 * `/usr/bin/prettier`, and `prettier` all reduce to `prettier`. For a
 * `process.execPath` invocation (`node <script>`) the SCRIPT name is the key,
 * since that is the tool actually running. A runner-prefix arm whose real tool
 * is a later argv token (`python -m black`, `uvx black`, `pipx run black`)
 * deliberately does NOT reduce to that tool — the caller declares its id
 * instead ({@link admitLocalSpawn}), because argv archaeology cannot tell a
 * tool argument from an ordinary flag.
 */
export function localToolIdFor(argv: readonly string[]): string {
  const [first = "", second = ""] = argv;
  if (first === process.execPath && second.length > 0) {
    return stripLauncherSuffix(lastPathSegment(second));
  }
  return stripLauncherSuffix(lastPathSegment(first));
}

/**
 * The run-safety gate, written once: capability-probe the runner, then (if the
 * probe passes) the caller may spawn the pinned, read-only argv. Returns the
 * probe outcome so a missing runner degrades to an empty result + a status.
 */
export async function runSafetyGate(
  candidate: ExternalAnalyzerCandidate,
  run: AcquisitionRunner,
  root: string,
  deadline?: SpawnDeadline,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  // Pinned version is mandatory for reproducibility — a candidate without a
  // pinned tool spec is never executed (degrades to empty + status).
  if (!candidate.spec || candidate.spec.trim().length === 0) {
    return { ok: false, reason: `tool '${candidate.id}' has no pinned version spec` };
  }
  // Validate before even the capability probe: pipx requires an explicit app
  // operand, which cannot safely be guessed from its distribution spec.
  if (candidate.runner === "pipx" && !candidate.bin?.trim()) {
    return { ok: false, reason: `pipx tool '${candidate.id}' has no executable bin` };
  }
  const error = deadlineFailure(deadline);
  if (error) return { ok: false, reason: error };
  const probeArgv = candidate.npmLock ? ["npm", "--version"] : runnerProbeArgv(candidate.runner);
  const probe = await run(
    probeArgv,
    root,
    resolveSpawnDeadline(deadline, ANALYZER_CHILD_DEADLINE_MS),
  );
  const afterProbe = deadlineFailure(deadline);
  if (afterProbe) return { ok: false, reason: afterProbe };
  if (probe.error || probe.status !== 0) {
    return {
      ok: false,
      reason: `runner '${probeArgv[0]}' not available: ${
        probe.error?.message ?? `exit ${probe.status}`
      }`,
    };
  }
  return { ok: true };
}

function emptyResults(tool: string): ExternalAnalyzerResults {
  return { tool, generated_at: new Date().toISOString(), results: [] };
}

export function existingRuntimeRequired(candidate: ExternalAnalyzerCandidate, options: AcquisitionEngineOptions): boolean {
  return options.consentToken?.existingOnlyTools?.includes(candidate.id) === true ||
    (options.requireAcquisitionConsent === true && consentTokenAdmits(options.consentToken, candidate.id) !== "admit");
}

function canonicalLocalPath(input: string): string {
  const local = (value: string) => isAbsolute(value) && !/^[\\/]{2}/u.test(value) &&
    !/[\u0000-\u001F]/u.test(value) &&
    (process.platform !== "win32" || /^[a-z]:[\\/][^:]*$/iu.test(value));
  if (!local(input)) throw new Error("expected an absolute local path");
  const resolved = realpathSync(input);
  if (!local(resolved)) throw new Error("path does not resolve locally");
  return resolved;
}

const INSTALLED_NODE_ENTRYPOINTS: Readonly<Record<string, readonly string[]>> = {
  eslint: ["bin/eslint.js"],
  knip: ["bin/knip.js"],
  jscpd: ["run-jscpd.js", "bin/jscpd.js", "dist/index.js"],
  "type-coverage": ["bin/type-coverage"],
};

/** Use only the registered package, on disk, matching the frozen repo lock. No package-manager invocation. */
function installedNodeAnalyzer(candidate: ExternalAnalyzerCandidate, root: string, installedRoot: string = root) {
  const entrypoints = INSTALLED_NODE_ENTRYPOINTS[candidate.id];
  if (candidate.runner !== "npx" || !entrypoints) return undefined;
  try {
    const frozenLock = readFileSync(join(root, "package-lock.json"), "utf8");
    const checkout = canonicalLocalPath(installedRoot);
    if (frozenLock !== readFileSync(join(checkout, "package-lock.json"), "utf8")) return undefined;
    const lock = JSON.parse(frozenLock) as { packages?: Record<string, { version?: unknown; link?: unknown }> };
    // A worktree can deliberately share the installation via a junction at
    // node_modules or at the registered package. An individual link still
    // has to name that same package in a local node_modules installation.
    const modules = canonicalLocalPath(join(checkout, "node_modules"));
    const directory = canonicalLocalPath(join(modules, candidate.id));
    if (resolveWithinRoot(modules, directory, { allowRoot: false }) === null &&
        (basename(directory) !== candidate.id || basename(dirname(directory)).toLowerCase() !== "node_modules")) return undefined;
    const expected = lock.packages?.["node_modules/" + candidate.id];
    const manifest = JSON.parse(readFileSync(join(directory, "package.json"), "utf8")) as { name?: unknown; version?: unknown; bin?: unknown };
    if (manifest.name !== candidate.id || !expected || expected.link || typeof expected.version !== "string" || manifest.version !== expected.version) return undefined;
    const bin = typeof manifest.bin === "string" ? manifest.bin : (manifest.bin as Record<string, unknown> | undefined)?.[candidate.id];
    if (typeof bin !== "string" || !entrypoints.includes(bin.replace(/^\.\//u, ""))) return undefined;
    const entrypoint = canonicalLocalPath(join(directory, bin));
    if (resolveWithinRoot(directory, entrypoint) === null || !statSync(entrypoint).isFile()) return undefined;
    return { entrypoint, version: expected.version };
  } catch {
    return undefined;
  }
}

function existingRuntimePaths(candidate: ExternalAnalyzerCandidate, root: string, runtime: ExistingAnalyzerRuntime) {
  if (candidate.runner === "cargo") throw new Error("this analyzer requires its cargo subcommand");
  const name = candidate.binary?.binaryName ?? candidate.bin ?? candidate.id;
  const file = basename(runtime.executable);
  const named = process.platform === "win32" ? file.toLowerCase() === name.toLowerCase() + ".exe" : file === name;
  if (!named) throw new Error("expected the analyzer's own native executable name");
  const executable = canonicalLocalPath(runtime.executable);
  if (!statSync(executable).isFile() ||
      (process.platform === "win32" && basename(executable).toLowerCase() !== name.toLowerCase() + ".exe")) {
    throw new Error("not a directly executable file");
  }
  if (resolveWithinRoot(realpathSync(root), executable) !== null) {
    throw new Error("analyzer executable is inside the frozen source");
  }
  accessSync(executable, constants.X_OK);

  if (runtime.localRules === undefined) return { executable };
  if (candidate.id !== "semgrep") throw new Error("local rules override is only supported for Semgrep");
  const localRules = canonicalLocalPath(runtime.localRules);
  const rules = statSync(localRules);
  if (!rules.isDirectory() && !(rules.isFile() && /\.ya?ml$/iu.test(localRules))) {
    throw new Error("local rules must be a YAML file or directory");
  }
  return { executable, localRules };
}

function settingFor(
  analyzers: Record<string, AnalyzerSetting> | undefined,
  id: string,
): AnalyzerSetting {
  return analyzers?.[id] ?? "auto";
}

/** Snapshot admission once so fallback budgeting and execution cannot drift. */
export function prepareAcquisition(
  candidates: ExternalAnalyzerCandidate[],
  root: string,
  options: AcquisitionEngineOptions = {},
): { candidates: ExternalAnalyzerCandidate[]; options: AcquisitionEngineOptions } {
  const registered = registerExternalAnalyzers(candidates);
  const admissions = new Map<string, string | null>();
  for (const candidate of registered) {
    admissions.set(candidate.id, admissionReason(candidate, root, options));
  }
  const admittedCount = [...admissions.values()].filter(reason => reason === null).length;
  return {
    candidates: registered,
    options: {
      ...options,
      admissions,
      deadline: options.deadline ?? { at: Date.now() + admittedCount * ANALYZER_CHILD_DEADLINE_MS },
    },
  };
}

function admissionReason(candidate: ExternalAnalyzerCandidate, root: string, options: AcquisitionEngineOptions): string | null {
  if (options.admissions?.has(candidate.id)) return options.admissions.get(candidate.id)!;
  if (!candidate.detect(root)) return "ecosystem not detected";
  return admitSpawn(candidate, settingFor(options.analyzers, candidate.id), options.consentToken,
    options.analyzerConsent?.[candidate.id]) ?? null;
}

function deadlineFailure(deadline: SpawnDeadline | undefined): string | null {
  if (deadline === undefined) return null;
  if (!Number.isFinite(deadline.at)) return "invalid_budget: acquisition deadline must be finite";
  return Date.now() >= deadline.at ? "deadline_exceeded: acquisition budget exhausted" : null;
}

export interface AcquisitionOutcome {
  results: ExternalAnalyzerResults;
  status: ExternalAnalyzerToolStatus;
}

/**
 * Acquire + run ONE external analyzer candidate ephemerally, normalizing its
 * output through the adapter seam. Never throws; always returns exactly one
 * {@link ExternalAnalyzerToolStatus} alongside the (possibly empty) results.
 */
export async function runExternalAnalyzer(
  candidate: ExternalAnalyzerCandidate,
  root: string,
  options: AcquisitionEngineOptions = {},
): Promise<AcquisitionOutcome> {
  if (OWNED_TOOL_IDS.has(candidate.id)) {
    // Defence in depth — registration already rejects these.
    return {
      results: emptyResults(candidate.id),
      status: {
        tool: candidate.id,
        resolved: false,
        status: "skipped",
        error: "owned in-house (git-history/secret-scan); never acquired",
      },
    };
  }

  // The async shared runner (runTrackedAsync), never the synchronous twin: a
  // synchronous child would block this loop and starve every liveness /
  // file-lock heartbeat in the process for the length of one stalled probe.
  // The deadline is declared, not inherited: without one, runTrackedAsync arms
  // NO timer, and an analyzer that never exits hangs the awaiting fold.
  const run =
    options.run ??
    ((argv, cwd, timeoutMs) => runTrackedAsync(argv, { cwd, timeout: timeoutMs }));
  const log = options.log ?? (() => {});
  const denied = admissionReason(candidate, root, options);
  if (denied) {
    log("[f5] %s spawn not admitted: %s", candidate.id, denied);
    return {
      results: emptyResults(candidate.id),
      status: { tool: candidate.id, resolved: false, status: "skipped", error: denied },
    };
  }
  // A duration calculator does not reject expired budgets. Admission does.
  const deadline = options.deadline ?? { at: Date.now() + ANALYZER_CHILD_DEADLINE_MS };
  const expiredOutcome = (): AcquisitionOutcome | undefined => {
    const error = deadlineFailure(deadline);
    return error ? { results: emptyResults(candidate.id), status: {
      tool: candidate.id, resolved: false, status: "not_resolved", error,
    } } : undefined;
  };
  const beforeProbe = expiredOutcome();
  if (beforeProbe) return beforeProbe;

  // An explicit local executable takes precedence without an acquisition fallback.
  // Otherwise binary candidates arrive resolved; ecosystem launchers need their
  // capability probe before the first real spawn.
  let prefix: string[];
  let localRules: string | undefined;
  let existingVersion: string | undefined;
  const runtime = options.existingRuntimes?.[candidate.id];
  const nodeTool = !runtime && existingRuntimeRequired(candidate, options)
    ? installedNodeAnalyzer(candidate, root, options.installedRepoRoot) : undefined;
  const resolutionFailure = (error: string): AcquisitionOutcome => ({
    results: emptyResults(candidate.id),
    status: { tool: candidate.id, resolved: false, status: "not_resolved", stage: "resolve", error },
  });
  if (runtime) {
    if (candidate.id === "semgrep" && existingRuntimeRequired(candidate, options) && !runtime.localRules) {
      return resolutionFailure("Run-only Semgrep requires approved local rules; registry rules were not requested.");
    }
    try {
      const resolved = existingRuntimePaths(candidate, root, runtime);
      const versionProbe = await run([resolved.executable, ...(candidate.binary?.versionProbeArgs.slice(1) ?? ["--version"])], root,
        resolveSpawnDeadline(deadline, ANALYZER_CHILD_DEADLINE_MS));
      const afterProbe = expiredOutcome();
      if (afterProbe) return afterProbe;
      const output = (versionProbe.stdout + "\n" + versionProbe.stderr).slice(0, 4096);
      const version = candidate.binary?.parseVersion
        ? candidate.binary.parseVersion(output.trim())
        : /\bv?(\d+\.\d+(?:\.\d+)+(?:[-+][a-z0-9.-]+)?)(?![.\d])/iu.exec(output)?.[1];
      if (versionProbe.error || versionProbe.status !== 0 || !version) {
        return resolutionFailure("Existing executable version check failed: " +
          (versionProbe.error?.message ?? (versionProbe.status === 0 ? "no recognizable version" : "exit " + versionProbe.status)) +
          (versionProbe.stderr.trim() ? "; " + versionProbe.stderr.trim().slice(0, 300) : ""));
      }
      prefix = [resolved.executable];
      localRules = resolved.localRules;
      existingVersion = version;
    } catch (error) {
      return resolutionFailure("Existing executable could not be resolved: " +
        (error instanceof Error ? error.message : String(error)));
    }
  } else if (nodeTool) {
    prefix = [process.execPath, nodeTool.entrypoint];
    existingVersion = nodeTool.version;
  } else if (existingRuntimeRequired(candidate, options) && !options.resolvedBinaries?.[candidate.id]) {
    return resolutionFailure("Run-only consent requires a registered lockfile-matched Node package or explicit existing executable; acquisition was not attempted.");
  } else if (candidate.runner === "binary") {
    const resolved = options.resolvedBinaries?.[candidate.id];
    if (!resolved) {
      log("[f5] %s binary not acquired", candidate.id);
      return {
        results: emptyResults(candidate.id),
        status: {
          tool: candidate.id,
          resolved: false,
          status: "not_resolved",
          error: "binary not acquired (PATH probe failed and download unavailable)",
        },
      };
    }
    prefix = [resolved];
  } else {
    const gate = await runSafetyGate(candidate, run, root, deadline);
    if (!gate.ok) {
      log("[f5] %s safety gate failed: %s", candidate.id, gate.reason);
      return {
        results: emptyResults(candidate.id),
        status: { tool: candidate.id, resolved: false, status: "not_resolved", error: gate.reason },
      };
    }
    prefix = candidate.npmLock ? [] : runnerPrefix(candidate);
  }

  const beforeScan = expiredOutcome();
  if (beforeScan) return beforeScan;
  let inputs: readonly string[] | undefined;
  if (candidate.discoverInputs) {
    const discovered = await candidate.discoverInputs(root);
    if (!discovered.ok) {
      log("[f5] %s input discovery failed: %s", candidate.id, discovered.reason);
      return {
        results: emptyResults(candidate.id),
        status: {
          tool: candidate.id,
          resolved: true,
          status: "failed",
          error: `input discovery failed: ${discovered.reason}`,
          ...(existingVersion ? { version: existingVersion } : {}),
          duration_ms: 0,
          stage: "resolve",
          scan_started: false,
        },
      };
    }
    inputs = discovered.paths;
  }
  const acquireLockedPackage = !runtime && !nodeTool && candidate.npmLock;
  let ownedDirectory: string | undefined;
  let reportPath: string | undefined;
  let outcome: AcquisitionOutcome | undefined;
  let legacyReportResolved = false;
  const resolveLegacyReport = (): void => {
    if (!candidate.managedReport && !legacyReportResolved) {
      legacyReportResolved = true;
      reportPath = candidate.reportFile?.(root);
    }
  };
  try {
    if (acquireLockedPackage || candidate.managedReport) {
      // mkdtemp creates an exclusive directory; never alter the process umask.
      // Windows uses the temp location's inherited ACL; POSIX mode is verified.
      ownedDirectory = mkdtempSync(join(tmpdir(), acquireLockedPackage ? "audit-tools-tool-" : "audit-tools-report-"));
      if (process.platform !== "win32") {
        chmodSync(ownedDirectory, 0o700);
        if ((statSync(ownedDirectory).mode & 0o777) !== 0o700) {
          throw new Error("private analyzer directory unavailable");
        }
      }
      if (candidate.managedReport) reportPath = join(ownedDirectory, "report.json");
    }
    if (acquireLockedPackage && ownedDirectory) {
      const { lock, entrypoint } = acquireLockedPackage;
      const dependencies = lock.packages[""].dependencies;
      writeFileSync(join(ownedDirectory, "package.json"), JSON.stringify({ private: true, dependencies }));
      writeFileSync(join(ownedDirectory, "package-lock.json"), JSON.stringify(lock));
      const afterSetup = expiredOutcome();
      if (afterSetup) { outcome = afterSetup; return outcome; }
      const installArgv = ["npm", "ci", "--ignore-scripts", "--no-audit", "--no-fund",
        "--no-global", "--package-lock", "--no-update-notifier", "--install-strategy=hoisted",
        "--cache", join(ownedDirectory, "npm-cache"),
        "--userconfig", join(ownedDirectory, "user.npmrc"),
        "--globalconfig", join(ownedDirectory, "global.npmrc")];
      const install = await run(installArgv, ownedDirectory, resolveSpawnDeadline(deadline, ANALYZER_CHILD_DEADLINE_MS));
      const afterInstall = expiredOutcome();
      if (afterInstall) { outcome = afterInstall; return outcome; }
      if (install.error || install.signal || install.status !== 0) {
        outcome = { results: emptyResults(candidate.id), status: {
          tool: candidate.id, resolved: false, status: "not_resolved",
          command: installArgv.join(" "), exit_code: install.status, duration_ms: install.duration_ms,
          stage: "install",
          error: `locked npm acquisition failed: ${install.error?.message ?? `exit ${install.status}`}`,
          ...(install.stderr.trim() ? { stderr_snippet: install.stderr.slice(0, 500) } : {}),
        } };
        return outcome;
      }
      prefix = [process.execPath, join(ownedDirectory, entrypoint)];
    }
    const context: AnalyzerInvocationContext = { reportPath, inputs, localRules };
    const invoke = async (): Promise<AcquisitionOutcome> => {
      const argv = candidate.buildArgv(prefix, root, context);
      const afterArgv = expiredOutcome();
      if (afterArgv) return afterArgv;
      const command = argv.join(" ");
      const captureComparison = () => {
        try {
          const observed = candidate.comparisonScope?.(root, context, argv);
          if (!observed?.configurationFingerprint || !observed.paths.length) return undefined;
          const paths = [...new Set(observed.paths)].sort();
          return {
            paths: new Set(paths),
            completedFindingsExit: observed.completedFindingsExit,
            fingerprint: hashContent(JSON.stringify([
              candidate.id, candidate.runner, existingVersion ?? candidate.spec, observed.configurationFingerprint, paths,
            ])),
          };
        } catch {
          // Missing comparison authority does not discard real positive leads.
          return undefined;
        }
      };
      const observedComparison = captureComparison();
      let result: RunTrackedResult;
      try {
        result = await run(
          argv,
          root,
          resolveSpawnDeadline(deadline, ANALYZER_CHILD_DEADLINE_MS),
        );
      } catch (error) {
        return {
          results: emptyResults(candidate.id),
          status: {
            tool: candidate.id,
            command,
            resolved: true,
            status: "spawn_error",
            error: candidate.managedReport ? "analyzer operation failed (private report)" : error instanceof Error ? error.message : String(error),
            duration_ms: 0,
          },
        };
      }

      const scanReceipt = { scan_started: result.started ?? (result.status !== null || Boolean(result.signal)) };
      const afterScan = expiredOutcome();
      if (afterScan) return { ...afterScan, status: { ...afterScan.status, command, resolved: true, ...scanReceipt, status: "failed", stage: "scan" } };

      if (result.error) {
        return {
          results: emptyResults(candidate.id),
          status: {
            tool: candidate.id,
            command,
            resolved: true,
            status: "spawn_error",
            exit_code: result.status,
            error: candidate.managedReport ? "analyzer execution failed (private report)" : result.error.message,
            duration_ms: result.duration_ms,
            ...scanReceipt,
          },
        };
      }

      // Legacy callbacks historically run after the runner, and may depend on
      // builder/runner state. Resolve once here (or in finally on an early exit).
      resolveLegacyReport();
      let parseInput = result.stdout;
      if (reportPath) {
        try {
          parseInput = readFileSync(reportPath, "utf8");
        } catch {
          return { results: emptyResults(candidate.id), status: {
            tool: candidate.id, command, resolved: true, status: "parse_error",
            ...scanReceipt,
            error: "expected analyzer report is missing or unreadable",
            exit_code: result.status, duration_ms: result.duration_ms,
          } };
        }
      }

      // A prefix of otherwise valid CSV/NDJSON is not a completed scan.
      if (!reportPath && result.outputTruncated?.stdout && !candidate.assessScanCompletion) return { results: emptyResults(candidate.id), status: {
        tool: candidate.id, command, resolved: true, ...scanReceipt, status: "failed", stage: "scan",
        error: "analyzer stdout was truncated; the complete structured report is unavailable",
        exit_code: result.status, duration_ms: result.duration_ms,
      } };

      const stderrText = typeof result.stderr === "string" ? result.stderr : "";
      const captureSnippets = !candidate.managedReport && candidate.diagnosticSnippets !== false;
      const stderrSnippet = captureSnippets && stderrText.trim().length > 0
        ? { stderr_snippet: stderrText.slice(0, 500) } : {};

      let parsed: ReturnType<typeof readParseOutcome>;
      try {
        parsed = readParseOutcome(candidate.parse(parseInput, root));
      } catch (error) {
        return {
          results: emptyResults(candidate.id),
          status: {
            tool: candidate.id,
            command,
            resolved: true,
            status: "parse_error",
            stage: "parse",
            ...scanReceipt,
            exit_code: result.status,
            error: candidate.managedReport ? "analyzer operation failed (private report)" : error instanceof Error ? error.message : String(error),
            ...(captureSnippets ? { output_snippet: result.stdout.slice(0, 200) } : {}),
            ...stderrSnippet,
            duration_ms: result.duration_ms,
          },
        };
      }
      const items: ExternalAnalyzerParsedItem[] = parsed.items;

      // readSource: content-anchored lead provenance (item C). Paths are normalized to
      // repo-relative FIRST (an absolute-path emitter would otherwise make `join(root,
      // path)` name nothing, silently dropping provenance); a read that still fails is
      // COUNTED onto the status, so a broken read seam is distinguishable from an item
      // that legitimately carries no anchor.
      let sourceReadFailures = 0;
      let normalizerDroppedItems = 0;
      const normalized = normalizeGenericExternalResults(candidate.id, items, {
        repoRoot: root,
        readSource: (path) => {
          try {
            return readFileSync(join(root, path), "utf8");
          } catch {
            return undefined;
          }
        },
        onDiagnostics: (diagnostics) => {
          sourceReadFailures = diagnostics.source_read_failures;
          normalizerDroppedItems = diagnostics.dropped_items;
        },
      });
      const droppedRows = (parsed.dropped_rows ?? 0) + normalizerDroppedItems;
      const completion = candidate.assessScanCompletion?.({
        exitCode: result.status,
        version: existingVersion ?? candidate.spec,
        root,
        inputPaths: context.inputs,
        findingPaths: normalized.results.map(item => item.path),
        stderr: stderrText,
      });
      const abnormalCapture = Boolean(result.signal || result.outputTruncated?.stdout || result.outputTruncated?.stderr);
      const incompleteScan = completion === "incomplete" || abnormalCapture;
      const completeFindingsExit = completion === "complete-findings" && typeof result.status === "number" &&
        result.status !== 0 && !abnormalCapture &&
        !parsed.parse_failed && !parsed.measurement_failed && !parsed.note &&
        droppedRows === 0 && sourceReadFailures === 0 &&
        !parsed.reported_coverage?.skipped.length && normalized.results.length > 0;
      const consistentExit = result.status === 0 || (typeof result.status === "number" && normalized.results.length > 0 &&
        result.status === observedComparison?.completedFindingsExit);
      const comparison = observedComparison && consistentExit && !abnormalCapture && !parsed.parse_failed && !parsed.measurement_failed &&
        droppedRows === 0 && !stderrText.trim() &&
        normalized.results.every(item => observedComparison.paths.has(item.path)) &&
        observedComparison.fingerprint === captureComparison()?.fingerprint
        ? observedComparison
        : undefined;
      if (comparison) {
        const scanned = parsed.reported_coverage && new Set(parsed.reported_coverage.scanned);
        const skipped = parsed.reported_coverage && new Set(parsed.reported_coverage.skipped);
        for (const item of normalized.results) {
          if (item.provenance && comparison.paths.has(item.path) &&
              (!scanned || (scanned.has(item.path) && !skipped?.has(item.path)))) {
            item.provenance.comparison_fingerprint = comparison.fingerprint;
          }
        }
      }
      const edges = normalizeGenericExternalEdges(items);
      if (edges.length > 0) normalized.graph_edges = edges;

      // Rows the PARSER could not use plus items the NORMALIZER discarded (missing path
      // or summary) are the same question to a consumer — "how much did this run fail to
      // report?" — so they land on one field. Counting only the parser's half left a run
      // whose every item was dropped at normalization reading as a clean scan.
      const degradationFields = {
        ...scanReceipt,
        ...(existingVersion ? { version: existingVersion } : {}),
        exit_code: result.status,
        ...(droppedRows > 0 ? { dropped_rows: droppedRows } : {}),
        ...(parsed.reported_coverage ? { reported_coverage: parsed.reported_coverage } : {}),
        ...(comparison ? { comparison_fingerprint: comparison.fingerprint } : {}),
        ...(completeFindingsExit || (comparison && result.status !== 0) ? { findings_exit_is_complete: true as const } : {}),
        ...(sourceReadFailures > 0 ? { source_read_failures: sourceReadFailures } : {}),
        ...stderrSnippet,
        duration_ms: result.duration_ms,
      };

      // AFFIRMATION, never a success-shaped empty. Zero items is only "success" when the
      // run itself was clean: the tool exited 0, said nothing on stderr it did not also
      // say on stdout, parsed, and dropped nothing. Every other zero-item outcome names
      // its cause — the exit code and stderr are in hand right here, which is exactly
      // why leaving them unconsulted made a broken analyzer read as a clean repo.
      // Explicit upstream failure can be reported even with exit code zero.
      if (normalized.results.length === 0 && !parsed.measurement_failed) {
        // A NULL exit status means the child never exited on its own — it was killed by a
        // signal (SIGKILL/OOM). `RunTrackedResult` carries no signal field, so null is the
        // only trace of it, and it is emphatically not "exited cleanly". Treating it as
        // clean also made the classification OS-divergent: win32 surfaces the same kill as
        // a non-zero status, so the identical event would have been failed there and
        // success on POSIX.
        const exitMissing = result.status === null || result.status === undefined;
        const exitedNonZero = exitMissing || result.status !== 0;
        const stderrOnly =
          !exitedNonZero && stderrText.trim().length > 0 && parseInput.trim().length === 0;
        if (exitedNonZero || stderrOnly) {
          return {
            results: emptyResults(candidate.id),
            status: {
              tool: candidate.id,
              command,
              resolved: true,
              status: "failed",
              stage: "scan",
              error: exitMissing
                ? "analyzer terminated without an exit status (killed by a signal) and produced no parsable findings"
                : exitedNonZero
                  ? `analyzer exited ${result.status} with no parsable findings`
                  : "analyzer produced no output other than stderr",
              ...(captureSnippets ? { output_snippet: result.stdout.slice(0, 200) } : {}),
              ...degradationFields,
            },
          };
        }
        if (parsed.parse_failed || droppedRows > 0) {
          return {
            results: emptyResults(candidate.id),
            status: {
              tool: candidate.id,
              command,
              resolved: true,
              status: "parse_error",
              stage: "parse",
              error:
                (candidate.managedReport ? undefined : parsed.note) ??
                (parsed.parse_failed
                  ? "analyzer output could not be parsed"
                  : `analyzer output parsed with ${droppedRows} unusable row(s)`),
              ...(captureSnippets ? { output_snippet: parseInput.slice(0, 200) } : {}),
              ...degradationFields,
            },
          };
        }
      }

      return {
        results: normalized,
        status: {
          tool: candidate.id,
          command,
          resolved: true,
          status: parsed.measurement_failed || incompleteScan ? "failed" : normalized.results.length > 0 ? "findings" : "success",
          ...(parsed.measurement_failed || incompleteScan ? { stage: "scan" as const } : droppedRows > 0 ? { stage: "parse" as const } : {}),
          ...(parsed.measurement_failed && captureSnippets ? { output_snippet: parseInput.slice(0, 200) } : {}),
          ...(parsed.note !== undefined ? { error: candidate.managedReport
            ? "analyzer reported degraded output (private report)" : parsed.note } :
            incompleteScan ? { error: "analyzer scan did not report a complete result" } : {}),
          ...degradationFields,
        },
      };
    };
    outcome = await invoke();
  } catch (error) {
    outcome = { results: emptyResults(candidate.id), status: {
      tool: candidate.id, resolved: true, status: "spawn_error",
      error: candidate.managedReport ? "analyzer operation failed (private report)"
        : error instanceof Error ? error.message : String(error),
    } };
  } finally {
    try {
      resolveLegacyReport();
      if (ownedDirectory) rmSync(ownedDirectory, { recursive: true, force: true });
      else if (reportPath) rmSync(reportPath, { force: true });
    } catch {
      // Do not replace the original diagnostic or expose filesystem error text.
      if (outcome) {
        outcome.status.error = [outcome.status.error, acquireLockedPackage ? "analyzer tool cleanup failed" : "analyzer report cleanup failed"].filter(Boolean).join("; ");
        if (outcome.status.status === "success") outcome.status.status = "failed";
      }
    }
  }
  if (existingVersion) outcome!.status.version = existingVersion;
  return outcome!;
}

/**
 * Register external analyzer candidates, rejecting any whose id is OWNED in-house
 * (git-history/secret-scan). Returns the accepted candidates; the own-vs-acquire
 * boundary is enforced HERE so an owned tool can never enter the engine.
 */
export function registerExternalAnalyzers(
  candidates: ExternalAnalyzerCandidate[],
): ExternalAnalyzerCandidate[] {
  const accepted: ExternalAnalyzerCandidate[] = [];
  const ids = new Set<string>();
  for (const candidate of candidates) {
    if (ids.has(candidate.id)) throw new Error(`duplicate analyzer candidate id: ${candidate.id}`);
    ids.add(candidate.id);
    if (OWNED_TOOL_IDS.has(candidate.id)) continue;
    accepted.push(candidate);
  }
  return accepted;
}

/**
 * The status member a binary-resolution failure is reported under. ONE mapping,
 * consumed by both draws that record a binary outcome (the acquisition engine
 * and its resolver loop) — a second copy would be free to classify the same
 * event differently on the two paths.
 *
 * The two supply-chain-adjacent causes get their OWN members; everything else
 * (offline, no asset for this platform, download failed/empty, no checksum
 * listed, a write that failed) is genuinely "the thing is not here", which is
 * what `not_resolved` says. `extract_failed` and `not_found_in_archive` share
 * one member deliberately: from the operator's side both mean "we resolved this
 * tool and could not make it runnable from the asset", and the free-text note
 * carries which of the two it was.
 */
export function analyzerStatusForBinaryReason(
  reason: BinaryUnavailableReason | undefined,
): ExternalAnalyzerToolStatusValue {
  if (reason === "checksum_mismatch") return "checksum_mismatch";
  if (reason === "extract_failed" || reason === "not_found_in_archive") return "extract_failed";
  return "not_resolved";
}

export interface ResolvedBinaries {
  /** id → resolved executable path/name, for candidates that resolved. */
  resolvedBinaries: Record<string, string>;
  /** One status per `binary` candidate that did NOT resolve (skipped/unavailable). */
  unresolvedStatuses: ExternalAnalyzerToolStatus[];
}

/**
 * Resolve (acquiring if absent) the executable for every `runner: "binary"`
 * candidate, ahead of the analyzer engine. This is where the async network
 * I/O + checksum gate lives. Owned tools and non-binary candidates are skipped.
 * Duplicate ids throw as registry invariant violations; an unresolved binary yields a status so
 * the caller can record the coverage gap (never silently dropped).
 */
export async function resolveBinaryCandidates(
  candidates: ExternalAnalyzerCandidate[],
  root: string,
  options: AcquisitionEngineOptions & BinaryResolveOptions = {},
): Promise<ResolvedBinaries> {
  const prepared = prepareAcquisition(candidates, root, options);
  options = { ...options, ...prepared.options };
  const resolvedBinaries: Record<string, string> = {};
  const unresolvedStatuses: ExternalAnalyzerToolStatus[] = [];
  for (const candidate of prepared.candidates) {
    if (candidate.runner !== "binary" || options.existingRuntimes?.[candidate.id]) continue;
    const installedOnly = existingRuntimeRequired(candidate, options);
    // Network-oriented binaries still need their explicit installed runtime and policy-specific inputs.
    if (installedOnly && candidate.safetyProfile.network_egress) continue;
    const denied = admissionReason(candidate, root, options);
    if (denied) {
      unresolvedStatuses.push({ tool: candidate.id, resolved: false, status: "skipped", error: denied });
      continue;
    }
    const error = deadlineFailure(options.deadline) ?? (!candidate.binary ? "binary candidate has no BinarySpec" : null);
    if (error || !candidate.binary) {
      unresolvedStatuses.push({ tool: candidate.id, resolved: false, status: "not_resolved", error: error! });
      continue;
    }
    const resolution = await resolveBinary(candidate.binary, installedOnly ? { ...options, fetch: undefined } : options);
    if (resolution.command) {
      resolvedBinaries[candidate.id] = resolution.command;
    } else {
      // A supply-chain event gets its OWN status member: "the release asset did not
      // match the pinned checksums" must never be flattened into the same record as
      // "this machine is offline", which is all a shared `not_resolved` could say.
      // `extract_failed` is the second such member — see
      // {@link analyzerStatusForBinaryReason}.
      unresolvedStatuses.push({
        tool: candidate.id,
        resolved: false,
        status: analyzerStatusForBinaryReason(resolution.reason),
        error: resolution.note ?? "binary unavailable",
      });
    }
  }
  return { resolvedBinaries, unresolvedStatuses };
}

export interface RunAllOutcome {
  results: ExternalAnalyzerResults[];
  statuses: ExternalAnalyzerToolStatus[];
}

/**
 * Drive the whole registered candidate set through the engine for one repo,
 * collecting one status per candidate. Owned tools are rejected at registration;
 * each survivor passes through the spawn-admission chokepoint and run-safety gate.
 */
export async function runAcquisitionEngine(
  candidates: ExternalAnalyzerCandidate[],
  root: string,
  options: AcquisitionEngineOptions = {},
): Promise<RunAllOutcome> {
  const prepared = prepareAcquisition(candidates, root, options);
  const registered = prepared.candidates;
  options = prepared.options;
  const results: ExternalAnalyzerResults[] = [];
  const statuses: ExternalAnalyzerToolStatus[] = [];
  for (const candidate of registered) {
    // Sequential by design: one analyzer at a time keeps the spawn set bounded
    // and the status order deterministic (registration order).
    const outcome = await runExternalAnalyzer(candidate, root, options);
    statuses.push(outcome.status);
    if (outcome.results.results.length > 0 || outcome.results.graph_edges?.length) {
      results.push(outcome.results);
    }
  }
  return { results, statuses };
}
