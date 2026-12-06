---
name: audit-code
description: Conversation-first autonomous code auditing workflow for the /audit-code command.
---

# audit-code skill

The canonical entrypoint is `/audit-code` in conversation.

## Primary contract

Normal usage should:

- run from conversation rather than manual backend commands
- advance automatically until complete or genuinely blocked
- read only the current backend-rendered prompt for each bounded step
- leave provider, model, quota, routing, and launch choices to the host

audit-tools owns deterministic discovery, planning, persisted state, strict
result ingestion, and synthesis. When semantic review is ready it emits a
complete provider-neutral workload. Run those bounded items in separate
contexts when the host can, then return only the bound
result artifacts requested by the current prompt.

Follow the roles in the emitted step. Preserve the operator's pinned scope,
coverage commitment, explicit design questions, and independence choices. Do not
offer routine depth or challenge menus. The lead may
perform explicitly lead-owned work in this conversation. Required independent
work must go to a fresh context with only its bound inputs; report the
assignment as unavailable if no such context exists. Do not replace an
unavailable reviewer with a clean result. Follow the issued continuation to
resume the same assignment.

A partial report is not complete. If the operator explicitly pauses after
review work has begun, use `audit-code next-step --pause-audit` for the same
run to present accepted findings with the outstanding work. An ordinary next
step resumes that work; use the report's explicit coverage-retry command if a
named coverage blocker has been cleared. Neither operation starts a new audit.
Follow checkpoint migration instructions without discarding accepted evidence.

Once an audit completes, an ordinary next step presents its saved report again.
When the operator requests a new audit, start it with `audit-code next-step --start-new`.

## Loader protocol

Bootstrap once, then request one step at a time:

```bash
audit-code ensure --quiet
audit-code next-step
```

The target-directory rule has one full statement in
`skills/audit-code/audit-code.prompt.md` (whose absolute path `audit-code
prompt-path` prints); follow it as written there. Do not add provider, model,
quota, routing, or launch flags.

The command prints a JSON step record. Read the prompt file at its
`prompt_path`, then follow only that prompt. Do not inspect workload, result,
schema, or state files unless the current prompt directs you to them. When it says to continue, call
`next-step` again. Stop when it says to stop.

The package install seeds command and skill assets. Use `audit-code install`
for repair or forced refresh and `audit-code prompt-path` only for hosts that
still require direct prompt import.

## Development rule

Prefer the skill-first conversational contract over lower-level CLI commands.
