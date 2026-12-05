import { withArtifactTreeHold } from "../../shared/io/artifactTreeHold.js";
// sites-pinned: none - Test-suite reduction removed the bound test.
import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import {
  AGENT_FEEDBACK_FILENAME, AgentReflectionSchema,
  readOptionalJsonFile, readOptionalTextFile, writeTextFile, isJsonParseError, toPromptPathToken,
} from "audit-tools/shared";
import { readRunConsentUnlocked } from "../../shared/analyzerRunConsent.js";
import type { writeCurrentStep } from "./steps.js";
import { nextStepCommand } from "./prompts.js";

const EvidenceSchema = z.object({ available: z.boolean(), evidence: z.string().trim().min(1) }).strict();
export const FunctionalPreflightSchema = z.object({
  contract_version: z.literal("audit-functional-preflight/v1"),
  run_id: z.string().uuid(),
  repository_root: z.string(),
  source_inspection: EvidenceSchema,
  relationship_inspection: EvidenceSchema,
  decision: z.enum(["ready", "degraded", "stop"]),
  operator_approved_degraded: z.boolean().default(false),
  limitation: z.string().trim().optional(),
}).strict().superRefine((report, context) => {
  if (report.decision === "ready" && (!report.source_inspection.available || !report.relationship_inspection.available)) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: "Ready requires working source and relationship inspection." });
  }
  if (report.decision === "degraded" && (!report.source_inspection.available || report.relationship_inspection.available || !report.operator_approved_degraded || !report.limitation)) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: "A degraded audit requires working source inspection, unavailable relationship inspection, explicit operator approval, and a concrete limitation." });
  }
});

export const functionalPreflightPath = (artifactsDir: string): string => join(artifactsDir, "functional-preflight.json");
export type FunctionalPreflightScope = { mode: "ready" } | { mode: "degraded"; limitation: string };
type PreflightResolution = { scope: FunctionalPreflightScope; step?: never } |
  { scope?: never; step: Parameters<typeof writeCurrentStep>[0] };

/** Check requested dials before the ordinary checkpoint reader can salvage invalid fields. */
export function degradedDepthConflict(scope: FunctionalPreflightScope, checkpoint: unknown): string | undefined {
  if (scope.mode !== "degraded" || !checkpoint || typeof checkpoint !== "object" || !("design_review" in checkpoint)) return;
  const settings = checkpoint.design_review;
  if (!settings || typeof settings !== "object") return;
  if (!("conceptual_depth" in settings && settings.conceptual_depth === "deep") && !("perspectives" in settings)) return;
  return `The operator approved shallow review only. Limitation: ${scope.limitation} Reconfirm shallow in intent_checkpoint.json and omit perspectives, or rerun functional preflight with newly observed working source and relationship inspection before confirming deep review.`;
}

/** Read the current operator report without creating consent or recording feedback. */
export async function readFunctionalPreflight(artifactsDir: string, runId: string, canonicalRoot: string) {
  try {
    const raw = await readOptionalJsonFile<unknown>(functionalPreflightPath(artifactsDir));
    if (raw === undefined) return { state: "pending" as const, summary: "No functional capability evidence has been recorded for this audit." };
    const parsed = FunctionalPreflightSchema.safeParse(raw);
    if (!parsed.success) return {
      state: "pending" as const,
      summary: `Correct the preflight report: ${parsed.error.issues.map(issue => issue.message).join("; ")}`,
    };
    if (parsed.data.run_id !== runId || toPromptPathToken(parsed.data.repository_root) !== canonicalRoot) {
      return { state: "pending" as const, summary: "The preflight report belongs to another run or repository. Check this run again." };
    }
    if (parsed.data.decision === "stop") return { state: "stopped" as const, summary: "The operator stopped this audit because required capabilities are unavailable. Do not continue without a new operator decision." };
    return { state: "accepted" as const, report: parsed.data };
  } catch (error) {
    if (!isJsonParseError(error)) throw error;
    return { state: "pending" as const, summary: "The functional preflight report is not valid JSON. Rewrite it using the published preflight contract." };
  }
}

/** One run-bound functional declaration; never a provider or installed-tool inventory. */
export async function resolveFunctionalPreflight(
  root: string, artifactsDir: string,
): Promise<PreflightResolution> {
  return withArtifactTreeHold(artifactsDir, undefined, async (): Promise<PreflightResolution> => {
    // The host echoes the root it was shown, and writeStepContract forward-slashes every
    // win32 path in the prompt body: emit and bind the prompt-path token form, or a raw
    // backslashed root reaches the host rewritten and the report never matches this run.
    const canonicalRoot = toPromptPathToken(await realpath(root));
    const run = await readRunConsentUnlocked(root, artifactsDir);
    const reportPath = functionalPreflightPath(artifactsDir);
    const observation = await readFunctionalPreflight(artifactsDir, run.run_id, canonicalRoot);
    if (observation.state === "accepted") {
      if (observation.report.decision === "degraded") {
        const reflection = AgentReflectionSchema.parse({
          task_id: "audit-capability-preflight", instruction_clarity: "clear", severity: "high",
          tool_friction: [observation.report.limitation],
          ambiguities: ["The operator approved a degraded, non-comprehensive audit."],
        });
        const feedbackPath = join(artifactsDir, AGENT_FEEDBACK_FILENAME);
        const prior = await readOptionalTextFile(feedbackPath) ?? "";
        const line = JSON.stringify(reflection);
        // Preserve every other line, including malformed feedback; never silently repair another writer's data.
        if (!prior.split(/\r?\n/).includes(line)) await writeTextFile(feedbackPath, prior + (prior && !prior.endsWith("\n") ? "\n" : "") + line + "\n");
        const scope = { mode: "degraded", limitation: observation.report.limitation! } as const;
        const intentPath = join(artifactsDir, "intent_checkpoint.json");
        const checkpoint = await readOptionalJsonFile<unknown>(intentPath).catch(error => {
          // Malformed JSON remains the ordinary intent gate's responsibility.
          if (!isJsonParseError(error)) throw error;
        });
        const conflict = degradedDepthConflict(scope, checkpoint);
        if (conflict) {
          const next = nextStepCommand(root, artifactsDir);
          return { step: {
            artifactsDir, repoRoot: root, runId: run.run_id, stepKind: "confirm_intent", status: "blocked",
            allowedCommands: [next], artifactPaths: { intent_checkpoint: intentPath, functional_preflight: reportPath },
            access: { read_paths: [intentPath, reportPath], write_paths: [intentPath, reportPath] },
            progress: { summary: conflict }, stopCondition: conflict,
            prompt: `# Resolve incompatible conceptual depth\n\n${conflict}\n\nThen run: ${next}`,
          } };
        }
        return { scope };
      }
      return { scope: { mode: "ready" } };
    }
    const problem = observation.summary;
    const next = nextStepCommand(root, artifactsDir);
    const example = {
      contract_version: "audit-functional-preflight/v1", run_id: run.run_id, repository_root: canonicalRoot,
      source_inspection: { available: false, evidence: "Describe a source inspection actually performed, or the concrete failure." },
      relationship_inspection: { available: false, evidence: "Describe a dependency/call/structural relationship actually inspected, or the concrete failure." },
      decision: "stop", operator_approved_degraded: false, limitation: "State missing coverage, if any.",
    };
    return { step: {
      artifactsDir, repoRoot: root, runId: run.run_id, stepKind: "functional_preflight",
      status: observation.state === "stopped" ? "blocked" : "ready", allowedCommands: [next],
      artifactPaths: { functional_preflight: reportPath },
      access: { read_paths: [root], write_paths: [reportPath] },
      progress: { summary: problem },
      stopCondition: "Record observed functional evidence. Continue only when ready or after explicit operator approval of the degraded scope; a stop decision remains stopped.",
      prompt: [
        "# Check the host's audit capabilities", "", problem, "",
        "Actor: the host coordinating this audit. Use currently available read-only tools to inspect source and a real structural relationship in this repository. An installed tool name is not evidence. Do not install tools or change settings for this check.",
        "Record what you actually inspected and the observed result for both capabilities. Do not report provider names, model inventories or routing settings.",
        "Set each `available` from what you observed, then set `decision`:",
        "- `ready` when both inspections worked.",
        "- `degraded` only when source inspection worked, relationship inspection did not, and the operator, after you explained the limitation, explicitly approved a quick/shallow audit. Then also set `operator_approved_degraded` to true and state the missing coverage in `limitation`.",
        "- `stop` in every other case: source inspection failed, or the operator did not approve a degraded audit.",
        "The example below shows field shapes, not answers: replace its placeholder values. Do not perform semantic audit work while stopped.",
        `Write the complete JSON report to ${reportPath}:`, "```json", JSON.stringify(example, null, 2), "```", "",
        `After a ready or approved degraded report, run ${next}. If the decision is stop, stop and preserve the work until the operator changes it.`,
      ].join("\n"),
    } };
  });
}

/** Compatibility view for callers that only need the blocking step. */
export async function functionalPreflightStep(root: string, artifactsDir: string) {
  return (await resolveFunctionalPreflight(root, artifactsDir)).step;
}

/** Direct semantic CLI actions cannot skip the same entry requirement. */
export async function requireFunctionalPreflight(root: string, artifactsDir: string): Promise<void> {
  const pending = await functionalPreflightStep(root, artifactsDir);
  if (pending) {
    const instruction = pending.stepKind === "functional_preflight" ? "Complete functional preflight first" : "Resolve the incompatible intent first";
    throw new Error(`${pending.progress?.summary} ${instruction}: ${nextStepCommand(root, artifactsDir)}`);
  }
}
