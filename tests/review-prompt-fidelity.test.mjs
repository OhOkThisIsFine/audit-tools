import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("review prompts reflect bound intent, chosen lanes, legal lenses and complete citations", async (t) => {
  // tsx reads the repository's source path mappings, including the self-package
  // shared export, so this also works when there is no dist directory.
  const { register } = await import("tsx/esm/api");
  const unregister = register();
  t.after(unregister);
  const { resolveConceptualReviewSettings } = await import("../src/audit/cli/conceptualDispatch.ts");
  const { renderConceptualPerspectivePrompt } = await import("../src/audit/orchestrator/designReviewPrompt.ts");
  const { CONCEPTUAL_PERSPECTIVES, OUTSIDE_IN_PERSPECTIVE_NAME, selectPerspectives } =
    await import("../src/shared/types/conceptualPerspective.ts");
  const { LENSES } = await import("../src/shared/types/lens.ts");
  const { renderSecondOrderAdversaryPrompt } = await import("../src/audit/systemic/secondOrderAdversaryPrompt.ts");
  const { buildCharterFidelityPacket } = await import("../src/audit/orchestrator/charterFidelityPacket.ts");

  await t.test("only matching instants bind the chosen review dials", () => {
    const confirmed = "2026-11-28T12:00:00Z";
    const resolve = (answered, confirmed_at = confirmed) => resolveConceptualReviewSettings({
      intent_checkpoint: {
        confirmed_at,
        design_review: { answered_at: answered, conceptual_depth: "deep", perspectives: 2 },
      },
    });
    const same = resolve("2026-11-28T04:00:00-08:00");
    assert.equal(same.conceptual_depth, "deep");
    assert.equal(same.perspectives, 2);
    assert.equal(same.ignored_review_notice, undefined);

    for (const answered of ["2026-11-27T12:00:00Z", "2026-11-29T12:00:00Z"]) {
      const settings = resolve(answered);
      assert.equal(settings.conceptual_depth, "shallow");
      assert.equal(settings.perspectives, undefined);
      assert.equal(settings.reuse_notice, undefined);
      assert.match(settings.ignored_review_notice, /does not match this confirmation/);
      assert.match(settings.ignored_review_notice, /NOT in force/);
      assert.ok(settings.ignored_review_notice.includes(answered));
      assert.ok(settings.ignored_review_notice.includes(confirmed));
      assert.doesNotMatch(settings.ignored_review_notice, /earlier|later/);
    }
    for (const [settings, field] of [
      [resolve("unreadable"), "answered_at"],
      [resolve(confirmed, "unreadable"), "confirmed_at"],
    ]) {
      assert.ok(settings.ignored_review_notice.includes(field));
      assert.match(settings.ignored_review_notice, /not a readable instant/);
      assert.doesNotMatch(settings.ignored_review_notice, /does not match/);
    }
  });

  await t.test("numeric panels reserve real outside-in and elegance lanes without expanding", () => {
    const elegance = "Mathematician seeking elegance";
    const procedure = "Start outside-in: purpose, alternatives, then implementation";
    for (const count of [2, 4]) {
      const panel = selectPerspectives(count);
      assert.equal(panel.length, count);
      assert.ok(panel.some(({ name }) => name === elegance));
      assert.ok(panel.some(({ name }) => name === OUTSIDE_IN_PERSPECTIVE_NAME));
      assert.ok(!panel.some(({ name }) => name === "Minimalist"));
      const prompts = panel.map((perspective, index) =>
        renderConceptualPerspectivePrompt({}, perspective, index, count));
      assert.equal(prompts.filter((prompt) => prompt.includes(procedure)).length, 1);
      assert.ok(prompts.find((p) => p.includes(procedure)).includes(OUTSIDE_IN_PERSPECTIVE_NAME));
      assert.ok(prompts.some((p) => p.includes(elegance)));
    }
    assert.deepEqual(selectPerspectives(), CONCEPTUAL_PERSPECTIVES);
    assert.deepEqual(selectPerspectives(CONCEPTUAL_PERSPECTIVES.length), CONCEPTUAL_PERSPECTIVES);
    const custom = { name: "Example reader", lens: "Is the explanation readable?" };
    assert.deepEqual(selectPerspectives(["Minimalist", custom]).map(({ name }) => name),
      ["Minimalist", custom.name]);
  });

  await t.test("systemic rounds keep question focus distinct from finding-lens examples", () => {
    for (const followUp of [false, true]) {
      const render = (include) => renderSecondOrderAdversaryPrompt({
        round: followUp ? 2 : 1,
        metrics: { rollups: [], max_fan_out: 0 },
        submissionPath: "synthetic.json",
        evidencePaths: [],
        bundle: {
          intent_checkpoint: { lens_selection: { include } },
          ...(followUp ? { systemic_challenge: { decisions: [] } } : {}),
        },
      });
      const mixed = render(["behavior", "performance", "custom:clarity"]);
      assert.ok(mixed.includes("behavior"));
      assert.ok(mixed.includes("custom:clarity"));
      assert.match(mixed, /"lens":\s*"performance"/);
      for (const lens of ["behavior", "custom:clarity"]) {
        const prompt = render([lens]);
        assert.ok(prompt.includes(`these lenses for this audit: ${lens}.`));
        assert.doesNotMatch(prompt, /"lens":\s*"/);
        assert.ok(prompt.includes(LENSES.join(followUp ? ", " : " | ")));
        assert.match(prompt, followUp ? /true lens/ : /never relabelled/);
        assert.match(prompt, /"findings": \[\]/);
      }
    }
  });

  await t.test("charter packet includes the entire citation and context, with explicit omissions", async () => {
    const root = await mkdtemp(join(tmpdir(), "fidelity-packet-"));
    try {
      const file = "fixture.txt";
      const lines = Array.from({ length: 90 }, (_, i) => `source-${i + 1}`);
      lines[45] = "quoted detail";
      lines[59] = "symbol detail";
      await writeFile(join(root, file), lines.join("\r\n"));
      const packetFor = (ref, quote) => buildCharterFidelityPacket({
        charter_register: {
          differences: [{
            difference_id: "diff-01",
            dimension: "purpose",
            relation: "different",
            gap: "synthetic",
            finding_candidate: true,
            accounts: [{ kind: "stated", claim: "synthetic", provenance: [{ ref, quote }] }],
          }],
        },
      }, root);
      const range = await packetFor(`  ${file}#detail:20-51  `);
      const renderedNumbers = (packet) => [...packet.matchAll(/^\s*(\d+)\| /gm)].map(match => Number(match[1]));
      assert.deepEqual(renderedNumbers(range), Array.from({ length: 56 }, (_, i) => i + 8));
      assert.match(range, /20\| source-20/);
      assert.match(range, /51\| source-51/);
      assert.match(range, /63\| source-63/);
      assert.match(range, /source lines 1-7 omitted/);
      assert.match(range, /source lines 64-90 omitted/);
      for (const [ref, quote, anchor] of [
        [`${file}:40`, undefined, 40],
        [file, "quoted detail", 46],
        [`${file}#symbol detail`, undefined, 60],
      ]) {
        assert.deepEqual(renderedNumbers(await packetFor(ref, quote)),
          Array.from({ length: 25 }, (_, i) => anchor - 12 + i));
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
