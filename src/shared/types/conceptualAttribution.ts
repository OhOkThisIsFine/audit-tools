// sites-pinned: none - Test-suite reduction removed the bound test.
import { z } from "zod";

const id = z.string().min(1);
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const count = z.number().int().nonnegative();

/** Retained reporting projection; never an authorization or a substitute for adjudication. */
export const ConceptualAttributionSchema = z.strictObject({
  round_id: id,
  contributors: z.array(z.strictObject({
    contributor_id: id,
    role: z.enum(["perspective", "judge"]),
    perspective: id.optional(),
    perspective_instruction_sha256: digest.optional(),
    prompt_sha256: digest.optional(),
    candidates: count,
    rejected: count,
    surviving_final_ids: z.array(id),
    exclusive_final_ids: z.array(id),
    shared_final_ids: z.array(id),
    judge_confirmed_final_ids: z.array(id),
  })),
  candidates: z.array(z.strictObject({
    candidate_id: id,
    contributor_id: id,
    source_finding_id: id,
    title: id.optional(),
    disposition: z.enum(["retained", "merged", "rejected"]),
    target_final_finding_ids: z.array(id),
    verification_status: id,
    rationale: id,
  })),
  finals: z.array(z.strictObject({
    final_finding_id: id,
    title: id.optional(),
    source_candidate_ids: z.array(id),
    perspective_ids: z.array(id),
    judge_added: z.boolean(),
    follow_up_question_id: id.optional(),
    linked_question_finding_ids: z.array(id),
  })),
  overlaps: z.array(z.strictObject({
    perspective_ids: z.tuple([id, id]),
    final_finding_ids: z.array(id).min(1),
  })),
});
export type ConceptualAttribution = z.infer<typeof ConceptualAttributionSchema>;
