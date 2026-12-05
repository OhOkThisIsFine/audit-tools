// sites-pinned: none - Test-suite reduction removed the bound test.
// (the prompt-path helpers decide how every written prompt states a path;
// broadening the match corrupts non-path text, narrowing it leaves a
// backslashed path in the body)
import { spawn, spawnSync, type StdioOptions } from "node:child_process";
import { win32 } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { toPosixPath } from "../paths.js";
import { beginOwnedProcessTermination, watchOwnedGroupEmpty, spawnOwnedProcess, type OwnedProcessCleanup } from "./ownedProcessLifecycle.js";

export { resolveExecutableFile, type ExecutableLookupOptions } from "./resolveExecutable.js";

// Single synchronous command runner shared by both orchestrators. Before
// Phase 0 the remediator (`utils/commands.ts`) and the auditor
// (`orchestrator/localCommands.ts`) each carried their own copy of the
// Windows `.cmd`/`.bat` wrapping and quoting logic. `runTracked` is the one
// implementation: argv-only (never `shell: true`), and it reports the argv it
// actually executed for run-log tracing.

export interface RunTrackedOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  encoding?: BufferEncoding;
  timeout?: number;
  input?: string;
  maxBuffer?: number;
  windowsHide?: boolean;
  stdio?: StdioOptions;
  /** Override the platform; for tests. Defaults to `process.platform`. */
  platform?: NodeJS.Platform;
}

/**
 * Options for the SYNC twin. `timeout` is REQUIRED, not optional: a
 * synchronous child blocks the event loop for its whole run, which starves
 * every `setInterval` heartbeat in the process — a held file lock's mtime beat
 * included — so an unbounded sync child lets another process classify a LIVE
 * lock stale and steal it (INV-SSF). The type makes the bound a declared
 * choice at every call site; a long out-of-hold run declares a long bound.
 * Note the bound is per spawn: sequential sync spawns inside one synchronous
 * stretch SUM against the 30s stale window, so fold-reachable work belongs on
 * {@link runTrackedAsync} regardless (legacy tests/shared/sync-spawn-fold-safety.test.ts).
 */
export type RunTrackedSyncOptions = RunTrackedOptions & { timeout: number };

type RunTrackedAsyncOptions = RunTrackedOptions & {
  /** Retain this many UTF-16 code units per stream, from the end. Retention
   * does not terminate the child; maxBuffer remains a separate strict bound. */
  diagnosticTailChars?: number;
};

// sites-pinned: none - Test-suite reduction removed the bound test.
export interface RunTrackedResult {
  /** The owned target really started (as opposed to a resolution or owner failure). */
  started?: boolean;
  status: number | null;
  stdout: string;
  stderr: string;
  /** The argv actually spawned, after platform wrapping. */
  argv: string[];
  /** The cwd passed to runTracked, if any. undefined means the command inherited the process CWD. */
  cwd?: string;
  /** Elapsed wall-clock time in milliseconds for the spawned command. */
  duration_ms: number;
  error?: Error;
  /**
   * The signal that killed the child, or `null` when it exited on its own.
   *
   * Reported, never DISCRIMINATED on by callers that need to know WHY a child
   * died: a deadline miss, a `maxBuffer` overflow and an external `kill` all
   * set it. The `error.code` (`ETIMEDOUT` / `ENOBUFS`) is what separates those
   * three; `signal` is the residue that names an external kill once they are
   * ruled out.
   */
  signal?: string | null;
  /** Present in diagnostic-tail mode: which streams dropped earlier text. */
  outputTruncated?: { stdout: boolean; stderr: boolean };
  /** Observed owned-job cleanup/capture state on a bounded failure. */
  cleanup?: OwnedProcessCleanup;
}

// sites-pinned: none - Test-suite reduction removed the bound test.
const SHELL_SHIM_COMMANDS = new Set(["npm", "npx", "pnpm", "yarn", "mvn"]);

/**
 * Bare command names whose PATH resolution is WRONG on Windows, mapped to their
 * location under the Windows directory.
 *
 * `tar` is the live case (P62, 2026-09-10). Windows ships bsdtar at
 * `%SystemRoot%\System32\tar.exe`, but a shell with Git Bash ahead on PATH —
 * which is what this suite is launched from under Bash, and what an agent
 * session is launched from under many IDE terminals — resolves the bare name to
 * GNU tar first. GNU tar parses a leading `C:` in an argument as a REMOTE HOST,
 * so `tar -xf C:\…\source.tar`, the absolute archive path `git archive` always
 * produces, dies with:
 *
 *     tar: Cannot connect to C: resolve failed
 *
 * Same command, same argument, two different tars on one box. Which one PATH
 * yields is a property of the LAUNCHER, not of the code, so — per *Everything-
 * agnostic by default* — the name is resolved here instead, in the one place
 * that already answers "which executable is the right one on this platform".
 *
 * The system path is named through `%SystemRoot%` rather than a hard-coded
 * `C:\Windows`, so a Windows installed elsewhere still resolves to its own tar.
 *
 * Reach, stated: Windows 10 1803 and older ship no `System32\tar.exe`. There the
 * bare name comes back and behaviour is exactly what it is today — this is not a
 * regression guard, it is a launcher-independent resolution.
 */
const WINDOWS_NATIVE_COMMANDS: ReadonlyMap<string, string> = new Map([
  ["tar", win32.join("System32", "tar.exe")],
]);

/**
 * The absolute Windows path a bare command name must resolve to, or `null` when
 * the plain name is already correct. `win32.join` is used explicitly rather than
 * `join` so the value is the WINDOWS path even when this runs on another host
 * (a test driving the win32 branch from Linux CI).
 */
function windowsNativeCommand(
  command: string,
  systemRoot: string | undefined,
): string | null {
  const relative = WINDOWS_NATIVE_COMMANDS.get(command);
  if (relative === undefined) return null;
  // `C:\Windows` as the last resort matches Node's own `process.env.ComSpec ??
  // "cmd.exe"` idiom below; `SystemRoot` is set on every supported Windows.
  const root = systemRoot ?? process.env.SystemRoot ?? "C:\\Windows";
  return win32.join(root, relative);
}

/**
 * Deadline for one fold-reachable tracked child. These spawns run inside the
 * artifact-tree lock's hold (or the remediation state lock's), always through
 * {@link runTrackedAsync} — the async twin keeps the event loop turning, so the
 * held lock's mtime heartbeat beats through the child's whole run and the
 * deadline may safely exceed the 30s stale-lock window. The bound exists so a
 * child that never exits cannot hang the fold: the miss is classified
 * `ETIMEDOUT` and SIGTERM escalates to SIGKILL, so the deadline is terminal.
 * Matches the artifact-tree waiter window (`ARTIFACT_TREE_LOCK_TIMEOUT_MS`).
 */
export const TRACKED_CHILD_DEADLINE_MS = 120_000;

/**
 * An ABSOLUTE instant (epoch ms) by which an in-flight spawn must be finished.
 *
 * Propagated DOWN a call chain instead of a duration, so no layer has to guess
 * what its caller already spent and no layer can hand a child a longer wait than
 * the process waiting on it will actually wait. A caller that owns a budget
 * converts it once (`{ at: Date.now() + budgetMs }`); every layer below folds it
 * in with {@link resolveSpawnDeadline} rather than re-typing a duration.
 *
 * Why absolute rather than "remaining ms": a remaining-ms parameter is re-typed
 * at every hop and silently RESTARTS the clock, which is the recurrence this
 * type exists to end — five layers each hand-typing a duration, none of them
 * knowing what its caller had left (`ANALYZER_CHILD_DEADLINE_MS` at ten minutes
 * under a vitest file that gives up at five is the measured instance).
 */
export interface SpawnDeadline {
  /** Absolute epoch-ms instant. */
  readonly at: number;
}

/**
 * The deadline handed to a child whose caller's budget has ALREADY expired.
 * Deliberately tiny rather than the caller's own cap: an expired budget must
 * refuse the spawn promptly, never grant a fresh full-length wait. Zero is not
 * used because `runTrackedAsync` reads a non-positive timeout as "no deadline
 * armed at all", which is the opposite of the intent.
 */
const EXPIRED_BUDGET_DEADLINE_MS = 1;

/**
 * THE one place a child's timeout is decided: the smallest of the caller's
 * REMAINING budget (when a {@link SpawnDeadline} was supplied) and this layer's
 * own caps. Every spawn site declares its cap and hands it here; none hand-types
 * a duration into `runTrackedAsync`.
 *
 * Non-finite and non-positive caps are ignored (they express "no cap", not "a
 * cap of zero"). When nothing bounds the child at all the fold child deadline is
 * the floor, so the result is ALWAYS a positive finite number and no spawn is
 * ever unbounded by accident.
 */
export function resolveSpawnDeadline(
  deadline: SpawnDeadline | undefined,
  ...caps: ReadonlyArray<number | undefined>
): number {
  const candidates: number[] = [];
  if (deadline !== undefined && Number.isFinite(deadline.at)) {
    candidates.push(Math.max(EXPIRED_BUDGET_DEADLINE_MS, deadline.at - Date.now()));
  }
  for (const cap of caps) {
    if (typeof cap === "number" && Number.isFinite(cap) && cap > 0) candidates.push(cap);
  }
  if (candidates.length === 0) return TRACKED_CHILD_DEADLINE_MS;
  return Math.max(EXPIRED_BUDGET_DEADLINE_MS, Math.floor(Math.min(...candidates)));
}

/**
 * What was observed at the instant a deadline fired, captured THERE because the
 * `close` handler runs later and can no longer see it.
 */
export interface SpawnDeadlineMiss {
  /** Wall-clock ms elapsed between spawn and the deadline firing. */
  elapsed_ms: number;
  /** Whether the child had already exited when the deadline fired. */
  child_exited: boolean;
  /** Whether owned cleanup remained unsettled at the TERM grace and escalation was requested. */
  survived_grace: boolean;
}

/**
 * The message an over-deadline child ends with. It names the three things a bare
 * "Test timed out in 300000ms" cannot: WHAT was waited on (the argv actually
 * spawned), HOW LONG it actually took, and whether the child was still alive to
 * be killed. A caller that reports only its own timeout leaves the reader with
 * no way to tell a hung child from a slow-but-finished one, which is how a
 * diagnosed red decays into a red the team learns to skip.
 */
export function describeDeadlineMiss(
  argv: readonly string[],
  deadlineMs: number,
  miss: SpawnDeadlineMiss,
): string {
  const fate = miss.survived_grace
    ? `${miss.child_exited ? "child exit was already observed; " : ""}owned cleanup did not settle within the SIGTERM grace; SIGKILL requested`
    : miss.child_exited
      ? "child had already exited when the deadline fired; owned cleanup requested (SIGTERM)"
      : "child exit not yet observed; owned cleanup requested (SIGTERM)";
  return (
    `child exceeded the ${String(deadlineMs)}ms deadline after ${String(miss.elapsed_ms)}ms: ` +
    `${argv.join(" ")} — ${fate}`
  );
}

// <!-- comment-citation-exempt: names deliberately-retired symbols; this block records that history -->
// --- cmd.exe quoting helpers ---
//
// There are two distinct contexts in which a token must be quoted for cmd.exe,
// and the correct quoting strategy differs between them:
//
//   • `quoteForCmd`          — for `wrapForWindowsBatch`: each argv token is
//     embedded into the single-string argument passed to `cmd.exe /d /s /c`.
//     This doc used to claim cmd.exe's own *argv parser* alone processed the
//     resulting quoted string, so quote-doubling (`"` → `""`) was "enough".
//     That claim was the exact premise behind CVE-2024-27980 (Node.js
//     improper neutralization of argv when spawning a `.bat`/`.cmd` on
//     Windows): CreateProcess can't launch a batch file directly, so Windows
//     routes it through `cmd.exe`, and cmd.exe scans the *entire* `/c` line
//     for its own metacharacters (`& | < > ^`) as a command-line
//     interpreter — a scan that runs *before* any argv-parser and is NOT
//     blocked by a token's surrounding double quotes. So both layers apply:
//     quote-doubling for the eventual argv split the child sees, *and*
//     caret-escaping the metacharacters so cmd.exe's own line scan can't
//     reinterpret them as `&&`/`|`/redirection/etc. `%` is a separate,
//     effectively unsolved case — see the function doc.
//     Use this when constructing the argv array for `wrapForWindowsBatch`.
//
//   • `quoteForShellInterpreterCmd` — for the opencode launcher
//     (`resolveOpenCodeSpawnCommand`): tokens are embedded into a full
//     command-line *string* that `cmd.exe /c` interprets as a shell command.
//     In this context the cmd.exe *command interpreter* sees metacharacters
//     (`^&|<>%"`) before any argv parser, so caret-escaping them is the correct
//     strategy.  Use this when building the inline string argument for any
//     `cmd.exe /c "<full-command-string>"`. Verified while hardening
//     `quoteForCmd` above: this helper already wraps-then-caret-escapes
//     `" ^ & | < > %` together (including `%`), which is the standard
//     shell-interpreter-string mitigation — it is a different threat model
//     from `quoteForCmd`'s argv-emulation path (the caller here already wants
//     full shell semantics for the rendered string), so it needed no change.
//
// Do NOT mix them up: `quoteForShellInterpreterCmd` is not a substitute for
// `quoteForCmd` in the batch-wrapping path, and vice versa.

// cmd.exe metacharacters that its own line-scan (not the eventual child's
// argv parser) recognizes even inside a double-quoted region, for the
// `quoteForCmd` / `wrapForWindowsBatch` argv-emulation context. `%` is
// deliberately excluded — see `quoteForCmd`'s doc for why it is rejected
// instead of escaped.
const CMD_ARGV_METACHARS = /[&|<>^]/u;

/**
 * Quote a single argv token for embedding into the `cmd.exe /d /s /c "..."`
 * command line used by `wrapForWindowsBatch`.
 *
 * Two layers of neutralization apply — both are required; this is the
 * CVE-2024-27980 lesson (see the block comment above):
 *
 *  1. **argv-parser layer**: wrap the token in double-quotes and double any
 *     embedded `"` — this is what makes the eventual `.cmd`/`.bat` process
 *     see the intended single argv value (doubled double-quotes are a
 *     literal `"` under that parser's rules).
 *  2. **cmd.exe line-scan layer**: caret-escape `& | < > ^` wherever they
 *     appear (even inside the double-quoted region from step 1) — cmd.exe
 *     applies its own metacharacter scan to the *entire* `/d /s /c` line
 *     before the argv-parser layer ever runs, and quotes do not block that
 *     scan (the root cause of CVE-2024-27980).
 *
 * `%` cannot be neutralized this way: cmd.exe's percent-expansion of
 * `%VAR%` runs at yet another stage that caret-escaping does not reliably
 * suppress across cmd.exe's quirky invocation-shape-dependent rules (a
 * documented residual gap in Node core's own upstream fix for the same CVE
 * class). Rather than emit an escape that looks safe but can still be
 * defeated, this throws a clear error for any argument containing `%`
 * destined for a `.cmd`/`.bat` shim — callers must avoid routing a raw `%`
 * through this path (e.g. resolve/expand it before calling, or avoid the
 * shim).
 *
 * **Do not use this for shell-interpreter command strings.**  For that context
 * (where the entire command is a shell string interpreted by cmd.exe before any
 * argv parser runs), use `quoteForShellInterpreterCmd` instead.
 */
export function quoteForCmd(arg: string): string {
  if (arg.length === 0) return '""';
  if (arg.includes("%")) {
    throw new Error(
      `quoteForCmd: refusing to quote an argument containing "%" for a ` +
        `.cmd/.bat shim invocation through cmd.exe — cmd.exe's ` +
        `percent-expansion cannot be reliably neutralized by caret-escaping ` +
        `(see CVE-2024-27980 and its documented residual gap). Argument: ` +
        `${JSON.stringify(arg)}`,
    );
  }
  const needsQuoting = /[\s"]/u.test(arg);
  const needsMetaEscape = CMD_ARGV_METACHARS.test(arg);
  if (!needsQuoting && !needsMetaEscape) return arg;
  const quoted = needsQuoting ? `"${arg.replace(/"/g, '""')}"` : arg;
  return needsMetaEscape ? quoted.replace(/([&|<>^])/g, "^$1") : quoted;
}

/**
 * Quote a single argv token for embedding inside a shell command line that is
 * rendered as one string: `cmd.exe`
 * double-quote doubling on Windows, POSIX single-quote escaping elsewhere.
 * Shared by command-rendering consumers in both orchestrators.
 */
export function shellQuote(
  arg: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === "win32") return quoteForCmd(arg);
  return "'" + arg.replace(/'/g, "'\\''") + "'";
}

function isPromptPathToken(value: string): boolean {
  return (
    /^[A-Za-z]:\\/u.test(value) ||
    /^\\\\[^\\]+\\[^\\]+/u.test(value) ||
    /^\.{1,2}\\/u.test(value) ||
    (value.includes("\\") && /(?:^|\\)[^\\]+\.[A-Za-z0-9][A-Za-z0-9_-]*$/u.test(value))
  );
}

export function toPromptPathToken(value: string): string {
  return isPromptPathToken(value) ? toPosixPath(value) : value;
}

/**
 * Every win32 ABSOLUTE path inside a free-text prompt body, forward-slashed.
 *
 * {@link toPromptPathToken} normalizes one whole token, which is what a step
 * contract's path FIELDS are. A prompt body is a free string: a renderer
 * interpolates a path into a sentence, so the same file reaches the reader
 * backslashed in the prose and forward-slashed in the field beside it. A
 * backslashed path breaks in every bash-like shell the reader may paste it
 * into, and the disagreement itself makes the reader guess which form the tool
 * means.
 *
 * ANCHORED ON A DRIVE LETTER OR A UNC ROOT, deliberately. The relative forms
 * `toPromptPathToken` also accepts (`.\x`, `a\b.json`) are not recognized here:
 * inside free text they are indistinguishable from a regular expression, an
 * escape sequence, or a code sample, and rewriting one of those would corrupt
 * prompt content. An absolute path has no such collision.
 *
 * A match ends at whitespace, so a path holding a SPACE is normalized up to
 * that space. The result still agrees with what {@link toPromptPathToken} puts
 * in the path field beside it, because the remainder of such a path holds no
 * further separator to convert. Quoting a path with a space is the reader's
 * problem either way, and free text cannot solve it.
 *
 * A path inside a JSON example is JSON-ESCAPED: each separator is a backslash
 * pair, and a UNC root is four backslashes. Each pair folds to ONE `/` and
 * either UNC root to `//`, so the escaped text comes out as the JSON encoding
 * of the same {@link toPromptPathToken} value — never `C://Users//x`, which a
 * host echoes verbatim and a byte-for-byte binding then refuses.
 */
export function normalizePromptBodyPaths(body: string): string {
  return body.replace(
    /(?:[A-Za-z]:\\|\\\\\\\\[^\\\s"'`]+\\\\|\\\\[^\\\s"'`]+\\)[^\s"'`<>|]*/gu,
    (match) => match.replace(/^\\{2,4}/u, "//").replace(/\\{1,2}/gu, "/"),
  );
}

// Tokens matching this charset need no quoting in any of the three dialects
// `renderPromptCommand` targets (posix sh, PowerShell, cmd.exe). Anything
// outside it — spaces, quotes, and shell metacharacters such as `& | < > ^ %
// ; $ ( ) { } * ? ! ~` — is quoted rather than special-cased per dialect: a
// host-facing rendered command string has no single "current shell" to tailor
// escaping to, so the conservative allowlist-then-quote approach is the one
// that can't silently miss a metacharacter for whichever reader executes it.
const PROMPT_COMMAND_SAFE_CHARS = /^[A-Za-z0-9_\-./:\\=@,+]*$/u;

/**
 * Quote a single argv token for a *rendered command line* that this tool
 * hands a host agent to run verbatim — the host may paste it into posix sh,
 * PowerShell, or cmd.exe, and this function does not know which. Double
 * quotes protect a token containing a space or shell metacharacter in all
 * three dialects, provided embedded double quotes are escaped, so: quote
 * whenever any character falls outside `PROMPT_COMMAND_SAFE_CHARS`, escaping
 * embedded `"` as `\"`.
 *
 * Target: safe to paste into posix sh, PowerShell, and cmd.
 */
export function quotePromptCommandArg(value: string): string {
  return PROMPT_COMMAND_SAFE_CHARS.test(value)
    ? value
    : `"${value.replace(/"/g, '\\"')}"`;
}

/**
 * Render an argv array into a single command-line string safe to paste into
 * posix sh, PowerShell, or cmd.exe — for step prompts and `allowed_commands`
 * a host agent is told to run verbatim, never for actually spawning a
 * process (that path is `runTracked`/`resolveExecArgv`, argv-only).
 * Normalizes path-like Windows tokens to forward slashes first
 * (`toPromptPathToken`) since `\` is an escape character in some of those
 * dialects, then quotes each token per `quotePromptCommandArg`.
 */
export function renderPromptCommand(argv: readonly string[]): string {
  return argv.map((item) => quotePromptCommandArg(toPromptPathToken(item))).join(" ");
}

export function coerceJsonObjectArg<T extends Record<string, unknown>>(
  value: T | string | undefined,
  label: string,
): T {
  if (value === undefined) return {} as T;
  let parsed: unknown = value;
  if (typeof value === "string") {
    try {
      parsed = JSON.parse(value);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new TypeError(`${label} must be an object or JSON object string: ${message}`);
    }
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new TypeError(`${label} must be an object or JSON object string.`);
  }
  return parsed as T;
}

/**
 * On Windows, package/build-tool shims (`npm`/`npx`/`pnpm`/`yarn`/`mvn`) are `.cmd`
 * batch files that `spawn` cannot launch without a shell. Map them to their
 * `.cmd` form so the batch-wrapping path below applies. Anything already
 * carrying an executable extension is returned unchanged.
 *
 * `WINDOWS_NATIVE_COMMANDS` names are resolved to their `%SystemRoot%` path at
 * the same time — a bare name that PATH answers with the WRONG executable
 * (`tar`, P62) rather than with a launcher.
 */
export function platformCommand(
  command: string,
  platform: NodeJS.Platform = process.platform,
  systemRoot?: string,
): string {
  if (platform !== "win32") return command;
  if (/\.(?:cmd|bat|com|exe)$/iu.test(command)) return command;
  if (SHELL_SHIM_COMMANDS.has(command)) return `${command}.cmd`;
  return windowsNativeCommand(command, systemRoot) ?? command;
}

function isWindowsBatch(command: string, platform: NodeJS.Platform): boolean {
  return platform === "win32" && /\.(cmd|bat)$/iu.test(command);
}

function wrapForWindowsBatch(
  command: string,
  args: string[],
  platform: NodeJS.Platform,
): { command: string; args: string[] } {
  if (!isWindowsBatch(command, platform)) return { command, args };
  return {
    command: process.env.ComSpec ?? "cmd.exe",
    args: ["/d", "/s", "/c", [command, ...args].map(quoteForCmd).join(" ")],
  };
}

// <!-- comment-citation-exempt: names deliberately-retired symbols; this block records that history -->
/**
 * Quote a single argv token for embedding in a full command-line *string*
 * that `cmd.exe /c` will interpret as a shell command.
 *
 * **Context:** this is the *shell-interpreter* quoting context — the entire
 * command is one string seen by `cmd.exe` before any argv parser runs.  In
 * this context metacharacters (`^&|<>%"`) must be caret-escaped.  Safe
 * single-token characters pass through unquoted.
 *
 * **Do not confuse with `quoteForCmd`**, which is the *argv-parser* context
 * used by `wrapForWindowsBatch`.  The difference:
 *
 * - `quoteForCmd` (argv-parser): wraps in double-quotes and doubles internal
 *   `"` → `""`.  Used in `cmd.exe /d /s /c "prog arg"` where cmd.exe's own
 *   argv parser processes the quoted string.
 *
 * - `quoteForShellInterpreterCmd` (shell-interpreter): caret-escapes
 *   metacharacters.  Used when building an inline shell command string passed
 *   to `cmd.exe /c`, e.g. the opencode launcher's `cmd.exe /c "<command…>"`.
 *
 * Canonical owner of this charset — the opencode launcher
 * (`resolveOpenCodeSpawnCommand`) imports it instead of carrying its own copy.
 */
export function quoteForShellInterpreterCmd(value: string): string {
  if (/^[A-Za-z0-9_./:=@+-]+$/u.test(value)) return value;
  return `"${value.replace(/(["^&|<>%])/g, "^$1")}"`;
}

/**
 * Resolve a logical argv into the concrete `[command, ...args]` that should be
 * spawned on this platform, applying package-manager shim mapping, the
 * `WINDOWS_NATIVE_COMMANDS` resolution, and Windows batch wrapping. Exposed for
 * callers that spawn asynchronously and only need the resolved argv — and for
 * `spawnSync` callers, which need the same answer without the runner.
 */
export function resolveExecArgv(
  argv: string[],
  options: { platform?: NodeJS.Platform; systemRoot?: string } = {},
): string[] {
  if (argv.length === 0) return [];
  const platform = options.platform ?? process.platform;
  const command = platformCommand(argv[0], platform, options.systemRoot);
  const args = argv.slice(1);
  const wrapped = wrapForWindowsBatch(command, args, platform);
  return [wrapped.command, ...wrapped.args];
}

function toText(value: string | Buffer | null | undefined): string {
  if (value == null) return "";
  return typeof value === "string" ? value : value.toString();
}

/**
 * Strip audit-tools' wrapper-only control variables from a child environment.
 * Always operates on an explicit copy so the original is never mutated. When
 * `base` is undefined, falls back to `process.env`.
 */
export function stripAuditToolsControlEnv(
  base?: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const src = base ?? process.env;
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(src)) {
    // The wrapper-propagated caller-cwd stamp (node-worktree guard) is scoped
    // to one wrapper→CLI hop. A child inheriting the caller's stamp would read
    // the parent's location as its own and bypass the guard.
    if (k === "AUDIT_TOOLS_CALLER_CWD") continue;
    out[k] = v;
  }
  return out;
}

/**
 * Run a command synchronously. argv[0] is the command, the rest are args.
 * The deadline is required — see {@link RunTrackedSyncOptions}.
 */
export function runTracked(
  argv: string[],
  options: RunTrackedSyncOptions,
): RunTrackedResult {
  if (argv.length === 0) {
    return {
      status: null,
      stdout: "",
      stderr: "",
      argv: [],
      cwd: options.cwd,
      duration_ms: 0,
      error: new Error("runTracked requires a non-empty argv"),
    };
  }
  // Runtime half of the REQUIRED deadline: the type carries it for TS callers,
  // but a JS caller (or a cast) can still omit it — and an unbounded sync child
  // is exactly the INV-SSF hazard this twin exists to refuse.
  if (!Number.isFinite(options.timeout) || options.timeout <= 0) {
    return {
      status: null,
      stdout: "",
      stderr: "",
      argv: [...argv],
      cwd: options.cwd,
      duration_ms: 0,
      error: new Error(
        "runTracked requires a positive finite timeout (INV-SSF): an unbounded synchronous child starves every heartbeat in the process",
      ),
    };
  }
  const resolved = resolveExecArgv(argv, {
    platform: options.platform,
  });
  const start = Date.now();
  const result = spawnSync(resolved[0], resolved.slice(1), {
    cwd: options.cwd,
    env: stripAuditToolsControlEnv(options.env),
    encoding: options.encoding ?? "utf8",
    timeout: options.timeout,
    input: options.input,
    maxBuffer: options.maxBuffer,
    windowsHide: options.windowsHide ?? true,
    stdio: options.stdio,
    shell: false,
  });
  return {
    status: result.status,
    stdout: toText(result.stdout),
    stderr: toText(result.stderr),
    argv: resolved,
    cwd: options.cwd,
    duration_ms: Date.now() - start,
    error: result.error,
    signal: result.signal ?? null,
  };
}

/**
 * Async twin of {@link runTracked}: same argv resolution, control-env scrub, and
 * result shape, driven by `spawnOwnedProcess` instead of `spawnSync`. Analyzer
 * acquisition runs HERE rather than on the synchronous runner because a
 * synchronous child blocks the event loop for the whole spawn — which starves
 * every `setInterval` liveness heartbeat in the process (the advance
 * heartbeat, and each held file lock's mtime heartbeat), so one stalled
 * `npx --version` probe classified a LIVE lock stale and stole it mid-flight.
 * Awaited by the acquisition engine, the binary resolver, and every closing /
 * required-test spawn; never mixed with {@link runTracked} in one call path.
 *
 * DEADLINE AND OVERFLOW ARE CLASSIFIED, not left as a bare signal. `spawnSync`
 * reports an over-deadline child as `ETIMEDOUT` and an over-`maxBuffer` child
 * as `ENOBUFS`, and callers discriminate on those codes precisely because
 * `signal` conflates them with an external `kill`. Node's own `timeout` option
 * on the async path would surface both as an ordinary SIGTERM close and throw
 * that distinction away, so this runner enforces BOTH bounds itself and stamps
 * the same two codes — one classification serves both twins, and the bounds
 * themselves are measured the same way (`maxBuffer` PER STREAM, as `spawnSync`
 * measures it) so the two twins cannot disagree about which children overflow.
 */
// sites-pinned: none - Test-suite reduction removed the bound test.
export async function runTrackedAsync(
  argv: string[],
  options: RunTrackedAsyncOptions = {},
): Promise<RunTrackedResult> {
  if (argv.length === 0) {
    return {
      status: null,
      stdout: "",
      stderr: "",
      argv: [],
      cwd: options.cwd,
      duration_ms: 0,
      error: new Error("runTrackedAsync requires a non-empty argv"),
    };
  }
  const resolved = resolveExecArgv(argv, {
    platform: options.platform,
  });
  const start = Date.now();
  return await new Promise<RunTrackedResult>((resolve) => {
    let owned: ReturnType<typeof spawnOwnedProcess>;
    try {
      owned = spawnOwnedProcess(resolved, {
        cwd: options.cwd,
        env: stripAuditToolsControlEnv(options.env),
        ...(options.timeout !== undefined && options.timeout > 0 ? { deadlineAt: start + options.timeout } : {}),
      });
    } catch (error) {
      resolve({ status: null, stdout: "", stderr: "", argv: resolved, cwd: options.cwd, duration_ms: Date.now() - start, error: error instanceof Error ? error : new Error(String(error)), signal: null });
      return;
    }
    const child = owned.child;
    let stdout = "";
    let stderr = "";
    // Pipe data events can split a UTF-8 character. Keep decoding state separate
    // for each stream; other encodings retain their existing per-chunk behavior.
    const encoding = options.encoding ?? "utf8";
    const isUtf8 = /^(?:utf8|utf-8)$/i.test(encoding);
    const stdoutDecoder = isUtf8 ? new StringDecoder("utf8") : null;
    const stderrDecoder = isUtf8 ? new StringDecoder("utf8") : null;
    // Bytes SEEN on each pipe, which is not the same as bytes kept: the counters
    // keep rising after MAX_CAPTURE stops appending. See `capture`.
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    // Which bound killed the child, when one did. Read on `close` to stamp the
    // matching `spawnSync` error code.
    let killedBy: "timeout" | "overflow" | null = null;
    // Captured at the instant the deadline fires, not on `close`: by `close`
    // time neither the elapsed wall-clock at the miss nor the child's state at
    // that moment is still observable. Folded into the message below.
    let deadlineMiss: SpawnDeadlineMiss | null = null;
    // Bounded: a hostile/oversized emitter cannot grow the heap without limit.
    // An explicit `maxBuffer` is the caller's stricter bound and is REPORTED as
    // an overflow; the 10MiB default is a backstop reported as truncation. A caller that
    // DECLARES a larger `maxBuffer` raises the capture bound with it — the
    // sync twin returns everything under the declared bound, and a 10MiB
    // capture ceiling under a 256MiB declaration would silently truncate a
    // legitimate large output (a big repo's `git ls-files -z`) with exit 0,
    // which corrupts the caller where a refusal would have degraded cleanly.
    const MAX_CAPTURE = Math.max(10 * 1024 * 1024, options.maxBuffer ?? 0);
    const overflowLimit = options.maxBuffer;
    const tailLimit = options.diagnosticTailChars;
    const outputTruncated = { stdout: false, stderr: false };
    const appendOutput = (stream: "stdout" | "stderr", previous: string, text: string): string => {
      const combined = previous + text;
      if (tailLimit === undefined || combined.length <= tailLimit) return combined;
      outputTruncated[stream] = true;
      let start = combined.length - tailLimit;
      // A clipped UTF-16 tail must not begin inside a supplementary character.
      const first = combined.charCodeAt(start);
      if (first >= 0xDC00 && first <= 0xDFFF) start++;
      return combined.slice(start);
    };

    let cancelTermination: (() => void) | undefined;
    let stdoutEnded = false;
    let stderrEnded = false;
    let stdioIncomplete = false;
    let cancelGroupWait: (() => void) | undefined;
    child.stdout.on("end", () => { stdoutEnded = true; });
    child.stderr.on("end", () => { stderrEnded = true; });
    /**
     * Terminate the child for a bound this runner owns, and make the
     * termination ACTUALLY terminal.
     *
     * The owner can terminate an ordinary descendant even after its root exits.
     * Neither a failed signal nor an escaped descendant may keep capture open
     * forever. Keep both cleanup timers referenced until exactly-once settlement.
     */
    const killForBound = (): void => {
      if (cancelTermination) return;
      cancelTermination = beginOwnedProcessTermination(owned, () => {
        if (!settled) {
          // Open pipes do not establish that the direct child ignored TERM.
          if (deadlineMiss) deadlineMiss.survived_grace = true;
        }
      }, () => {
        if (settled) return;
        stdioIncomplete = !stdoutEnded || !stderrEnded;
        child.stdout.destroy();
        child.stderr.destroy();
        child.stdin.destroy();
        finishResult(owned.rootStatus(), owned.rootSignal());
      });
      if (settled) cancelTermination();
    };

    const timer =
      options.timeout !== undefined && options.timeout > 0
        ? setTimeout(() => {
            if (killedBy !== null || settled) return;
            killedBy = "timeout";
            deadlineMiss = {
              elapsed_ms: Date.now() - start,
              child_exited: owned.rootExited(),
              survived_grace: false,
            };
            killForBound();
          }, options.timeout)
        : null;
    const finish = (result: RunTrackedResult): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      cancelTermination?.();
      cancelGroupWait?.();
      owned.release();
      // Flush only at terminal settlement (including spawn errors), after the
      // settled guard. Uncaptured chunks must never complete a pending sequence.
      result.stdout = appendOutput("stdout", result.stdout, stdoutDecoder?.end() ?? "");
      result.stderr = appendOutput("stderr", result.stderr, stderrDecoder?.end() ?? "");
      if (tailLimit !== undefined || outputTruncated.stdout || outputTruncated.stderr) result.outputTruncated = outputTruncated;
      result.started = owned.started();
      resolve(result);
    };
    const finishResult = (code: number | null, signal: string | null, spawnError?: Error): void => {
      const cleanup = owned.cleanup(stdioIncomplete);
      let error = spawnError;
      if (killedBy !== null) {
        const bound: NodeJS.ErrnoException = new Error(
          (killedBy === "timeout"
            ? describeDeadlineMiss(resolved, options.timeout as number, deadlineMiss ?? { elapsed_ms: Date.now() - start, child_exited: owned.rootExited(), survived_grace: false })
            : `child exceeded the ${String(overflowLimit)}-byte output bound`) +
          `; owned ${cleanup.scope} cleanup ${cleanup.cleanup_verified ? "verified" : "unverified"}${cleanup.stdio_incomplete ? "; stdio incomplete" : ""}`,
        );
        bound.code = killedBy === "timeout" ? "ETIMEDOUT" : "ENOBUFS";
        error = bound;
      } else if (!error && signal !== null) error = new Error(`child terminated by signal ${signal}`);
      finish({ status: code, stdout, stderr, argv: resolved, cwd: options.cwd, duration_ms: Date.now() - start, ...(error ? { error } : {}), signal, ...(killedBy !== null ? { cleanup } : {}) });
    };
    /**
     * Accumulate one chunk and enforce the overflow bound.
     *
     * The bound is checked PER STREAM and against bytes SEEN, not against what
     * was kept — both deliberate:
     *
     *  - per stream, because `spawnSync`'s `maxBuffer`, which the sync twin
     *    {@link runTracked} still enforces, is per stream. A combined bound
     *    would classify a child emitting 5MiB on each pipe under an 8MiB limit
     *    as an overflow that the sync twin admits verbatim, and this module's
     *    claim that one classification serves both twins would be false.
     *  - against bytes seen, because the MAX_CAPTURE backstop stops APPENDING
     *    (at 10MiB when no `maxBuffer` was declared; a declared `maxBuffer`
     *    raises the capture bound with it). Counting kept characters instead
     *    would under-count once appending stops — the output would silently
     *    truncate where the contract says it refuses.
     */
    const capture = (
      stream: "stdout" | "stderr",
      chunk: Buffer,
      decoder: StringDecoder | null,
      append: (text: string) => void,
      seen: () => number,
      kept: () => number,
    ): void => {
      if (settled) return;
      // Whole-chunk admission uses emitted UTF-16 length, not raw bytes. UTF-8
      // can hold at most three pending bytes, so corrected decoding can admit a
      // chunk the old replacement-character decoding discarded. An admitted
      // chunk (or terminal flush) can overshoot; this is not a strict output cap.
      if (tailLimit !== undefined || kept() < MAX_CAPTURE) {
        append(decoder ? decoder.write(chunk) : chunk.toString(encoding));
      } else {
        outputTruncated[stream] = true;
      }
      if (
        overflowLimit !== undefined &&
        seen() > overflowLimit &&
        killedBy === null
      ) {
        killedBy = "overflow";
        killForBound();
      }
    };
    child.stdout?.on("data", (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      capture(
        "stdout",
        chunk,
        stdoutDecoder,
        (text) => {
          stdout = appendOutput("stdout", stdout, text);
        },
        () => stdoutBytes,
        () => stdout.length,
      );
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrBytes += chunk.length;
      capture(
        "stderr",
        chunk,
        stderrDecoder,
        (text) => {
          stderr = appendOutput("stderr", stderr, text);
        },
        () => stderrBytes,
        () => stderr.length,
      );
    });
    // stdin is CLOSED (optionally after `input`), never left open: a command
    // that reads stdin would otherwise block forever on a pipe nothing writes,
    // turning an ordinary test invocation into a hang.
    //
    // The stream error is SWALLOWED, deliberately: a child that exits before
    // (or while) `input` is written — `git check-ignore --stdin` in a non-repo
    // exits 128 without reading — raises EPIPE on the stdin stream, and an
    // unhandled stream 'error' event crashes the whole process (observed as a
    // worker-killing `write EPIPE` cascade on Linux CI; Windows pipe buffering
    // masks it). The child's own exit code / spawn error on the `close` path
    // is the real outcome and reports the failure.
    child.stdin?.on("error", () => {});
    if (options.input !== undefined) child.stdin?.write(options.input);
    child.stdin?.end();

    child.on("error", (error) => {
      if (killedBy !== null) return;
      if ((error as NodeJS.ErrnoException).code === "ETIMEDOUT") {
        killedBy = "timeout";
        deadlineMiss = { elapsed_ms: Date.now() - start, child_exited: owned.rootExited(), survived_grace: false };
        killForBound();
      } else finishResult(null, null, error);
    });
    child.on("close", (code, signal) => {
      // Capture closure says nothing about descendants which closed their own
      // writers. Do not cancel the remaining owned-group escalation for them.
      const done = () => finishResult(owned.rootExited() ? owned.rootStatus() : code, owned.rootExited() ? owned.rootSignal() : signal ?? null);
      const cleanup = owned.cleanup(false);
      // The Windows helper already waits for the Job to empty before a normal close.
      if (cleanup.scope === "windows_job") {
        if (killedBy === null || cleanup.cleanup_verified) done();
        return;
      }
      if (cleanup.cleanup_verified || !owned.started()) { done(); return; }
      if (!timer && killedBy === null) {
        finishResult(owned.rootStatus(), owned.rootSignal(), new Error("process closed before owned scope cleanup could be verified"));
        return;
      }
      cancelGroupWait = watchOwnedGroupEmpty(owned, done);
    });
  });
}

/**
 * `child_process.spawnSync` with `windowsHide` forced on. A windowless parent
 * (node launched by an IDE/agent) spawning a console child (git, sqlite3, …) pops
 * a console window on win32 unless suppressed — the many direct git spawns across
 * the remediate git-worktree machinery would otherwise each flash one. Thin
 * passthrough otherwise; callers keep their exact args/options and, via the
 * `typeof spawnSync` cast, its full encoding-based overloads (so `.stdout` stays
 * `string` under `{ encoding: "utf8" }`). `windowsHide` is forced last so it
 * always wins (no caller wants a visible window).
 */
export const spawnSyncHidden = ((
  command: string,
  args?: readonly string[],
  options?: Parameters<typeof spawnSync>[2],
) =>
  spawnSync(command, args as string[], {
    ...(options ?? {}),
    windowsHide: true,
  })) as typeof spawnSync;

/**
 * Async twin of {@link spawnSyncHidden}: `child_process.spawn` with `windowsHide`
 * forced on. Same rationale — a windowless parent (node under an IDE/agent)
 * spawning a console child pops a console window on win32 unless suppressed. Thin
 * passthrough otherwise; callers keep their exact args/options and, via the
 * `typeof spawn` cast, its full overload set. `windowsHide` is forced last so it
 * always wins (no caller wants a visible window).
 */
export const spawnHidden = ((
  command: string,
  args?: readonly string[],
  options?: Parameters<typeof spawn>[2],
) =>
  spawn(command, args as string[], {
    ...(options ?? {}),
    windowsHide: true,
  })) as typeof spawn;
