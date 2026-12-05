// sites-pinned: none - Test-suite reduction removed the bound test.
// Quote-aware shell statement utilities plus the shared bypass-token check
// (splitShellWords, stripQuoted, collapseQuoted, stripHeredocBodies, findLiveBackticks,
// findLiveExpansions, splitShellStatements, bypassEnabled), single-sourced for
// the PreToolUse hooks (shell-trap-guard.mjs, pre-commit-gate.mjs). Plain node
// — no deps.
//
// A quote-BLIND split on `&&`/`||`/`;`/newline breaks statements apart at
// separators INSIDE quoted strings — e.g. a `codex exec "long prompt; with
// semicolons" < /dev/null` splits mid-prompt, detaching the stdin redirect
// from the codex statement and false-blocking a correct command (observed
// live 2026-07-23). Rules that reason about one statement's flags must see
// the whole statement.

// THE statement separators, in ONE place. `splitShellStatements` splits on
// exactly this set and `bypassEnabled` accepts a bypass prefix after exactly
// this set, so the two cannot drift: the guard's advertised inline escape works
// on any statement the splitter can produce. They DID drift — the splitter
// treated a newline as a boundary while the bypass check did not, so a
// destructive-restore statement on line 3 of a multi-line Bash call was refused
// with a remedy that refused identically when applied (measured 2026-09-04).
// The set is a character-class body, not a regex alternation: `&` here also
// admits the LONE `&` background separator, which the splitter does not split on.
export const STATEMENT_SEPARATORS = ';&|\n';

// Split ONE statement into its shell WORDS, the way the shell hands them to the
// program: whitespace outside quotes separates words, and quote characters are
// removed while their content (spaces included) stays in the word. Same escape
// model as stripQuoted. For rules that must read an option's VALUE as one
// argument — `git stash push -m "wip two"` is two arguments after `push`, not
// three — which a whitespace split cannot do.
export function splitShellWords(s) {
  const words = [];
  let word = '';
  let inWord = false;
  let quote = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote === '"' && c === '\\' && i + 1 < s.length) {
      word += s[++i];
    } else if (quote) {
      if (c === quote) quote = null;
      else word += c;
    } else if (c === '\\' && i + 1 < s.length) {
      word += s[++i];
      inWord = true;
    } else if (c === "'" || c === '"') {
      quote = c;
      inWord = true;
    } else if (/\s/.test(c)) {
      if (inWord) words.push(word);
      word = '';
      inWord = false;
    } else {
      word += c;
      inWord = true;
    }
  }
  if (inWord) words.push(word);
  return words;
}

// Blank out single/double-quoted span CONTENT (the quote characters remain,
// and length is preserved) so shell-syntax reasoning is not fooled by quoted
// text. Bash-shaped escape handling: inside DOUBLE quotes a backslash escapes
// the next char (so an embedded `\"` does not close the span and split the
// prompt); inside single quotes there are no escapes; OUTSIDE quotes a
// backslash-escaped char is literal (so `\"` does not OPEN a span).
// PowerShell backtick escapes are not modeled — callers fail open, and
// over-blanking is the safe direction.
export function stripQuoted(s) {
  let out = '';
  let quote = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote === '"' && c === '\\' && i + 1 < s.length) {
      out += '  '; // escaped char inside a double-quoted span — still content
      i++;
    } else if (quote) {
      out += c === quote ? c : ' ';
      if (c === quote) quote = null;
    } else if (c === '\\' && i + 1 < s.length) {
      out += c + s[i + 1]; // escaped literal outside quotes — never opens a span
      i++;
    } else if (c === "'" || c === '"') {
      quote = c;
      out += c;
    } else {
      out += c;
    }
  }
  return out;
}

// Like stripQuoted, but REMOVES quoted span content entirely (quote chars kept
// — NOT length-preserving). For detecting whether a command sits in executable
// position: `echo "git commit"` collapses to `echo ""` (no match), while
// `git -C "path with spaces" commit` collapses to `git -C "" commit` so an
// option-value regex can span the quoted value.
export function collapseQuoted(s) {
  let out = '';
  let quote = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote === '"' && c === '\\' && i + 1 < s.length) {
      i++; // escaped char inside double quotes — dropped with the span content
    } else if (quote) {
      if (c === quote) {
        out += c;
        quote = null;
      }
    } else if (c === '\\' && i + 1 < s.length) {
      out += c + s[i + 1];
      i++;
    } else if (c === "'" || c === '"') {
      quote = c;
      out += c;
    } else {
      out += c;
    }
  }
  return out;
}

// Blank out HEREDOC BODIES (`<<EOF` / `<<-'EOF'` … terminator line), preserving
// line structure. A heredoc body is DATA on stdin — it never becomes argv, so a
// tool name or flag inside one cannot execute. Without this, writing a commit
// message that merely NAMES a trap (`git commit -F -` with a body describing
// `mktemp`, say) is refused as if it were the trap — which is how this function
// came to exist.
//
// Output is a function of the INPUT ALONE. Two over-matches used to break that,
// and both broke it the same way — a rule downstream silently lost reach over the
// rest of the command, so ONE construct was admitted or refused according to
// unrelated text elsewhere in the same call (shell-trap-guard's PowerShell
// here-string rule, 2026-08-27: the same form admitted twice, refused once).
//   (1) The opener was matched on the RAW line, so a QUOTED mention of a heredoc
//       read as an opener and blanked everything after it.
//   (2) A body was blanked whether or not its terminator ever arrived, so an
//       unterminated opener swallowed the remainder of the command.
// Both are fixed: the opener is quote-aware (heredocOpener), and body lines are
// held as CANDIDATES, blanked only once the closing delimiter is actually seen.
// An opener that never closes is not a body — bash rejects that command outright,
// and blanking to end-of-input would hide every later statement from every rule
// in the guard.
//
// Deliberately NOT the same policy as the commit gate's bypass-token scan: a
// genuinely quoted `"--no-verify"` still reaches git, so that scan reads the
// whole command on purpose. A heredoc body reaches nothing.

// The delimiter a heredoc OPENS on this line, or null. Quote-aware: only a `<<`
// in UNQUOTED position opens one (`cat <<'EOF'`, `cat << EOF`, `cat <<-EOF`), so
// a quoted MENTION — `rg "<<EOF" docs/`, prose in a commit message — is not an
// opener. The delimiter may itself be quoted (the most common form) and therefore
// cannot be read off the quote-STRIPPED line, whose blanking eats it; the raw
// text at the operator is parsed instead. `<<<` is a here-STRING, not a heredoc,
// and `<<` is also an arithmetic shift — the delimiter must be a NAME followed by
// a boundary, so neither matches.
/**
 * @param {string} line
 * @returns {string | null}
 */
function heredocOpener(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote === '"' && c === '\\' && i + 1 < line.length) {
      i++;
      continue;
    }
    if (quote) {
      if (c === quote) quote = null;
      continue;
    }
    if (c === '\\' && i + 1 < line.length) {
      i++;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      continue;
    }
    if (c !== '<' || line[i + 1] !== '<') continue;
    const m = /^<<-?\s*(?:'([^']*)'|"([^"]*)"|([A-Za-z_][\w-]*))(?=[\s;&|<>]|$)/.exec(line.slice(i));
    if (m) return m[1] ?? m[2] ?? m[3];
    i++; // `<<<` or a shift — not an opener; step past this `<<`
  }
  return null;
}

export function stripHeredocBodies(cmd) {
  const lines = cmd.split('\n');
  const out = [];
  let terminator = null;
  let bodyStart = -1;
  for (const line of lines) {
    if (terminator !== null && line.trim() !== terminator) {
      out.push(line); // candidate body — blanked only if the delimiter arrives
      continue;
    }
    if (terminator !== null) {
      for (let i = bodyStart; i < out.length; i++) out[i] = '';
      terminator = null;
      bodyStart = -1;
    }
    out.push(line);
    const opener = heredocOpener(line);
    if (opener) {
      terminator = opener;
      bodyStart = out.length;
    }
  }
  return out.join('\n');
}

// Find backticks that COMMAND-SUBSTITUTE in a POSIX shell, i.e. every backtick
// except the inert ones. Callers cannot use stripQuoted for this: it blanks the
// content of BOTH quote kinds, so the double-quoted case — the one that actually
// bites — is erased before the scan can see it.
//
// Substituting: bare (outside quotes) and inside DOUBLE quotes. Inert: inside
// SINGLE quotes, and backslash-escaped in either substituting position. Returns
// `[{ index, context: 'double' | 'bare' }]`, empty when the text is inert.
export function findLiveBackticks(s) {
  const hits = [];
  let quote = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote === "'") {
      if (c === "'") quote = null;
      continue; // no escapes inside single quotes; nothing substitutes
    }
    if (c === '\\' && i + 1 < s.length) {
      i++; // escaped char — literal in both remaining positions
      continue;
    }
    if (c === '`') {
      hits.push({ index: i, context: quote === '"' ? 'double' : 'bare' });
      continue;
    }
    if (quote === '"') {
      if (c === '"') quote = null;
      continue;
    }
    if (c === "'" || c === '"') quote = c;
  }
  return hits;
}

// Find EXPANSIONS of the named variables, in positions where the shell actually
// expands them. Sibling of findLiveBackticks above — same three-way quote-context
// walk, different trigger — because the property is the same one: what the WRITER
// reads as text, the shell reads as syntax.
//
// Expanding: bare (outside quotes) and inside DOUBLE quotes. Inert: inside SINGLE
// quotes, and backslash-escaped in either expanding position. Matches both `$NAME`
// and `${NAME}`. Returns `[{ index, name, context: 'double' | 'bare' }]`, empty
// when every occurrence is inert.
//
// This exists because stripQuoted() cannot answer the question: it blanks
// double-quoted spans, and `> "$TMPDIR/x"` — a double-quoted expansion — is the
// exact form the trap takes every time it is hit.
export function findLiveExpansions(s, names) {
  const hits = [];
  if (!Array.isArray(names) || names.length === 0) return hits;
  const wanted = new Set(names);
  let quote = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote === "'") {
      if (c === "'") quote = null;
      continue; // no escapes inside single quotes; nothing expands
    }
    if (c === '\\' && i + 1 < s.length) {
      i++; // escaped char — literal in both remaining positions
      continue;
    }
    if (c === '$') {
      const rest = s.slice(i + 1);
      const m = /^\{([A-Za-z_][A-Za-z0-9_]*)\}|^([A-Za-z_][A-Za-z0-9_]*)/.exec(rest);
      const name = m?.[1] ?? m?.[2];
      if (name && wanted.has(name)) {
        hits.push({ index: i, name, context: quote === '"' ? 'double' : 'bare' });
      }
      if (m) i += m[0].length;
      continue;
    }
    if (quote === '"') {
      if (c === '"') quote = null;
      continue;
    }
    if (c === "'" || c === '"') quote = c;
  }
  return hits;
}

/**
 * Is a named bypass enabled for THIS call?
 *
 * Every bypass used to be read from `process.env` alone — which is the HOOK's
 * environment, not the command's. So the escape each denial text advertises
 * (`re-run with AUDIT_TOOLS_ALLOW_X=1`) did not work in the form a caller
 * actually reaches for: an inline prefix, `AUDIT_TOOLS_ALLOW_X=1 git restore …`,
 * sets the variable for the child process the guard never sees, so the refusal
 * simply repeated. A guard whose stated escape does not work trains the reader to
 * believe the guard is broken, which is worse than having no escape documented.
 *
 * So a bypass is honored when the hook's own env carries it OR the command sets
 * it, as a statement-leading prefix or via `export`. Anchoring to a statement
 * boundary (or `export`) is what keeps a command that merely MENTIONS the
 * variable — `echo "set AUDIT_TOOLS_ALLOW_BACKTICKS=1"` — from enabling it, since
 * there the name is preceded by a quote rather than a separator.
 *
 * `cmd` is the caller's policy text — both consumers pass the heredoc-blanked
 * command, so a heredoc BODY naming the token is data, never a grant.
 *
 * Fixes the CLASS: every bypass routes through here, so the next one added
 * cannot reintroduce the defect. [[fix-the-defect-class-not-the-named-instance]]
 */
export function bypassEnabled(name, cmd) {
  if (process.env[name] === '1') return true;
  const assign = String.raw`${name}=(?:'1'|"1"|1)(?=\s|$|;|&)`;
  // The separator set is STATEMENT_SEPARATORS, shared with splitShellStatements,
  // so the escape works on every statement the splitter can hand a rule — the two
  // used to disagree on the newline, which silently ignored the advertised escape
  // on any statement after the first line of a multi-line call (measured
  // 2026-09-04).
  return new RegExp(String.raw`(?:^|[${STATEMENT_SEPARATORS}]\s*|\bexport\s+)${assign}`).test(cmd);
}

// Split a command into shell statements on `&&`, `||`, `;`, and newlines that
// occur OUTSIDE quoted spans. Line CONTINUATIONS are joined first — `\` +
// newline (POSIX) and backtick + newline (PowerShell) continue the same
// statement, so `git \<newline>commit` is ONE statement and a subcommand
// detector sees "git … commit" (newline-splitting a continuation was a gate
// bypass). stripQuoted is length-preserving over the joined text, so separator
// positions found on the stripped text index directly into the raw text —
// each returned statement keeps its original quoted content intact.
//
// Return shape (string[]) is shared with the pre-commit gate and stays
// untouched; callers that also need the CONNECTIVES use the
// …WithSeparators sibling below, which this delegates to.
export function splitShellStatements(cmd) {
  return splitShellStatementsWithSeparators(cmd).map((p) => p.text);
}

// Like splitShellStatements, but each statement carries the separator that
// CONNECTS it to the previous one — `[{ text, sepBefore }]` with `sepBefore`
// one of '&&' | '||' | ';' | '\n' (null for the first statement). A run of
// separators around EMPTY statements collapses to the run's FIRST separator:
// `A && <newline> B` is a line continuation of the `&&` chain, so B's
// connective is '&&', not '\n' (the inverted orders — a line STARTING with
// `&&`/`||`/`;` — are shell syntax errors, so first-wins is safe). Exists for
// rules that reason about exit-status FLOW: `&&` short-circuits and preserves
// a failure, while `;` / `||` / newline let a trailing statement replace it.
export function splitShellStatementsWithSeparators(cmd) {
  const joined = cmd.replace(/\\\r?\n/g, ' ').replace(/`\r?\n/g, ' ');
  const stripped = stripQuoted(joined);
  const rawParts = [];
  let start = 0;
  const sep = /&&|\|\||;|\n/g;
  let prevSep = null;
  let m;
  while ((m = sep.exec(stripped)) !== null) {
    rawParts.push({ text: joined.slice(start, m.index), sepBefore: prevSep });
    prevSep = m[0];
    start = m.index + m[0].length;
  }
  rawParts.push({ text: joined.slice(start), sepBefore: prevSep });
  const out = [];
  let pendingSep;
  for (const part of rawParts) {
    const sepBefore = pendingSep !== undefined ? pendingSep : part.sepBefore;
    const text = part.text.trim();
    if (!text) {
      pendingSep = sepBefore; // empty statement — carry the run's first separator
      continue;
    }
    out.push({ text, sepBefore });
    pendingSep = undefined;
  }
  return out;
}

// Locate the single/double-quoted spans of a statement on its RAW text —
// `[{ start, end, quote, content }]`, `content` being the text BETWEEN the
// quote characters (`start`/`end` index the quotes themselves; an unterminated
// span runs to end-of-string). stripQuoted is length-preserving, so an index
// found on the stripped text maps directly onto these spans — that is how a
// rule pairs a flag matched OUTSIDE quotes with the quoted argument that
// follows it. Same escape model as stripQuoted: inside DOUBLE quotes a
// backslash escapes the next char (so an embedded `\"` does not close the
// span), single quotes have no escapes, and outside quotes an escaped quote
// never OPENS a span.
export function findQuotedSpans(s) {
  const spans = [];
  let quote = null;
  let open = -1;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote === '"' && c === '\\' && i + 1 < s.length) {
      i++;
      continue;
    }
    if (quote) {
      if (c === quote) {
        spans.push({ start: open, end: i, quote, content: s.slice(open + 1, i) });
        quote = null;
      }
      continue;
    }
    if (c === '\\' && i + 1 < s.length) {
      i++;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      open = i;
    }
  }
  if (quote) spans.push({ start: open, end: s.length, quote, content: s.slice(open + 1) });
  return spans;
}
