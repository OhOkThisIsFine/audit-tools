// sites-pinned: none - Test-suite reduction removed the bound test.
import { z } from "zod";
import { analyzerPathMembership } from "../io/analyzerResultScope.js";
import type { ArtifactBundle } from "../io/artifacts.js";
import {
  ExternalAnalyzerResultsSchema,
  type ExternalAnalyzerResults,
  type ValidationIssue,
  pushValidationIssue,
  requireKeys,
} from "audit-tools/shared";
import type { AuditUnit } from "../types.js";
import type { RuntimeValidationTask } from "../types/runtimeValidation.js";

// Admit only the fields the consistency checks read. An optional missing
// collection is normal mid-run; a present collection with bad rows is not.
function indexRows<T>(value: unknown, path: string, shape: z.ZodType<T>, issues: ValidationIssue[]): T[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    pushValidationIssue(issues, path, "Expected an array.");
    return [];
  }
  const rows: T[] = [];
  for (const [index, row] of value.entries()) {
    const parsed = shape.safeParse(row);
    if (parsed.success) rows.push(parsed.data);
    else for (const issue of parsed.error.issues) {
      pushValidationIssue(issues, [path, index, ...issue.path].join("."), issue.message);
    }
  }
  return rows;
}

const str = z.string();
const strings = z.array(str);
const pathRow = z.object({ path: str });
const dispositionRow = pathRow.extend({ status: str });
const unitRow = z.object({ unit_id: str, files: strings, required_lenses: strings });
const flowRow = z.object({ id: str, paths: strings, entrypoints: strings });
const lensFields = { required_lenses: strings, completed_lenses: strings };
const flowCoverageRow = z.object({ flow_id: str, status: str, ...lensFields });
const riskRow = z.object({ unit_id: str });
const surfaceRow = z.object({ id: str, entrypoint: str });
const runtimeTaskRow = z.object({ id: str, target_paths: strings });
const runtimeResultRow = z.object({ task_id: str });
const taskRow = runtimeResultRow.extend({
  line_ranges: z.array(pathRow.extend({ start: z.number(), end: z.number() })).optional(),
});
const coverageRow = pathRow.extend({ unit_ids: strings, audit_status: str, ...lensFields });

// ---------------------------------------------------------------------------
// Per-artifact-type shape validators
// ---------------------------------------------------------------------------

function validateTopLevelShapes(bundle: ArtifactBundle, issues: ValidationIssue[]): void {
  if (bundle.repo_manifest) {
    issues.push(...requireKeys(bundle.repo_manifest, "repo_manifest", ["repository", "generated_at", "files"]));
  }
  if (bundle.unit_manifest) {
    issues.push(...requireKeys(bundle.unit_manifest, "unit_manifest", ["units"]));
  }
  if (bundle.coverage_matrix) {
    issues.push(...requireKeys(bundle.coverage_matrix, "coverage_matrix", ["files"]));
  }
  if (bundle.scope) {
    issues.push(...requireKeys(bundle.scope, "scope", ["mode", "since", "seed_files", "expanded_files", "budget"]));
  }
  if (bundle.intent_checkpoint) {
    issues.push(...requireKeys(bundle.intent_checkpoint, "intent_checkpoint", ["schema_version", "confirmed_at", "confirmed_by", "scope_summary", "intent_summary"]));
  }
  if (bundle.graph_bundle) {
    issues.push(...requireKeys(bundle.graph_bundle, "graph_bundle", ["graphs"]));
  }
  if (bundle.surface_manifest) {
    issues.push(...requireKeys(bundle.surface_manifest, "surface_manifest", ["surfaces"]));
  }
  if (bundle.critical_flows) {
    issues.push(...requireKeys(bundle.critical_flows, "critical_flows", ["flows"]));
  }
  if (bundle.flow_coverage) {
    issues.push(...requireKeys(bundle.flow_coverage, "flow_coverage", ["flows"]));
  }
  if (bundle.risk_register) {
    issues.push(...requireKeys(bundle.risk_register, "risk_register", ["items"]));
  }
  if (bundle.runtime_validation_tasks) {
    issues.push(...requireKeys(bundle.runtime_validation_tasks, "runtime_validation_tasks", ["tasks"]));
  }
  if (bundle.runtime_validation_report) {
    issues.push(...requireKeys(bundle.runtime_validation_report, "runtime_validation_report", ["results"]));
  }
  if (bundle.audit_plan_metrics) {
    issues.push(...requireKeys(bundle.audit_plan_metrics, "audit_plan_metrics", ["generated_at", "task_count", "packet_count"]));
  }
  if (bundle.tooling_manifest) {
    issues.push(...requireKeys(bundle.tooling_manifest, "tooling_manifest", ["generated_at", "package_root", "implementation_hash", "inputs"]));
  }
}

/** Indexes for cross-artifact consistency checks. */
interface BundleIndexes {
  repoManifestFiles: Array<{ path: string }>;
  fileDispositionEntries: Array<{ path: string; status: string }>;
  unitManifestUnits: Array<Pick<AuditUnit, "unit_id" | "files" | "required_lenses">>;
  criticalFlows: Array<{ id: string; paths: string[]; entrypoints: string[] }>;
  flowCoverageEntries: Array<{ flow_id: string; status: string; required_lenses: string[]; completed_lenses: string[] }>;
  riskRegisterItems: Array<{ unit_id: string }>;
  surfaceEntries: Array<{ id: string; entrypoint: string }>;
  runtimeValidationTasks: Array<Pick<RuntimeValidationTask, "id" | "target_paths">>;
  runtimeValidationResults: Array<{ task_id: string }>;
  externalAnalyzerResults: Array<{ id: string; path: string }>;
  auditTasks: Array<{ task_id: string; line_ranges?: Array<{ path: string; start: number; end: number }> }>;
  requeueTasks: Array<{ task_id: string; line_ranges?: Array<{ path: string; start: number; end: number }> }>;
  coverageFiles: Array<{ path: string; unit_ids: string[]; audit_status: string; required_lenses: string[]; completed_lenses: string[] }>;
  repoPaths: Set<string>;
  dispositionMap: Map<string, string>;
  unitIds: Set<string>;
  flowIds: Set<string>;
  runtimeTaskIds: Set<string>;
}

function buildIndexes(bundle: ArtifactBundle, analyzerResults: ExternalAnalyzerResults[], issues: ValidationIssue[]): BundleIndexes {
  const repoManifestFiles = indexRows(bundle.repo_manifest?.files, "repo_manifest.files", pathRow, issues);
  const fileDispositionEntries = indexRows(bundle.file_disposition?.files, "file_disposition.files", dispositionRow, issues);
  const unitManifestUnits = indexRows(bundle.unit_manifest?.units, "unit_manifest.units", unitRow, issues);
  const criticalFlows = indexRows(bundle.critical_flows?.flows, "critical_flows.flows", flowRow, issues);
  const flowCoverageEntries = indexRows(bundle.flow_coverage?.flows, "flow_coverage.flows", flowCoverageRow, issues);
  const riskRegisterItems = indexRows(bundle.risk_register?.items, "risk_register.items", riskRow, issues);
  const surfaceEntries = indexRows(bundle.surface_manifest?.surfaces, "surface_manifest.surfaces", surfaceRow, issues);
  const runtimeValidationTasks = indexRows(bundle.runtime_validation_tasks?.tasks, "runtime_validation_tasks.tasks", runtimeTaskRow, issues);
  const runtimeValidationResults = indexRows(bundle.runtime_validation_report?.results, "runtime_validation_report.results", runtimeResultRow, issues);
  const externalAnalyzerResults = analyzerResults.flatMap((tool) => tool.results);
  const auditTasks = indexRows(bundle.audit_tasks, "audit_tasks", taskRow, issues);
  const requeueTasks = indexRows(bundle.requeue_tasks, "requeue_tasks", taskRow, issues);
  const coverageFiles = indexRows(bundle.coverage_matrix?.files, "coverage_matrix.files", coverageRow, issues);

  return {
    repoManifestFiles,
    fileDispositionEntries,
    unitManifestUnits,
    criticalFlows,
    flowCoverageEntries,
    riskRegisterItems,
    surfaceEntries,
    runtimeValidationTasks,
    runtimeValidationResults,
    externalAnalyzerResults,
    auditTasks,
    requeueTasks,
    coverageFiles,
    repoPaths: new Set(repoManifestFiles.map((f) => f.path)),
    dispositionMap: new Map(fileDispositionEntries.map((item) => [item.path, item.status])),
    unitIds: new Set(unitManifestUnits.map((u) => u.unit_id)),
    flowIds: new Set(criticalFlows.map((f) => f.id)),
    runtimeTaskIds: new Set(runtimeValidationTasks.map((t) => t.id)),
  };
}

/**
 * Extracted helper for MNT-176bf609-2: Duplicated consistency-check pattern.
 * Validates that all repo paths have corresponding entries in a target collection.
 */
function validatePathsCoveredBySet(
  idx: BundleIndexes,
  issues: ValidationIssue[],
  artifactName: string,
  pathsToCheck: Set<string>,
  errorMessage: (path: string) => string,
  prerequisites: () => boolean,
): void {
  if (!prerequisites()) return;
  for (const path of idx.repoPaths) {
    if (!pathsToCheck.has(path)) {
      pushValidationIssue(issues, artifactName, errorMessage(path));
    }
  }
}

function validateCoverageMatrixConsistency(bundle: ArtifactBundle, idx: BundleIndexes, issues: ValidationIssue[]): void {
  validatePathsCoveredBySet(
    idx,
    issues,
    "coverage_matrix",
    new Set(idx.coverageFiles.map((f) => f.path)),
    (path) => `Missing coverage entry for ${path}`,
    () => !!bundle.repo_manifest && !!bundle.coverage_matrix,
  );
}

function validateFileDispositionConsistency(bundle: ArtifactBundle, idx: BundleIndexes, issues: ValidationIssue[]): void {
  // Every manifest file must keep a per-file record — downstream consumers
  // treat a missing entry as included, so there is deliberately no aggregated
  // "covered by prefix" tolerance here.
  validatePathsCoveredBySet(
    idx,
    issues,
    "file_disposition",
    new Set(idx.fileDispositionEntries.map((f) => f.path)),
    (path) => `Missing disposition entry for ${path}`,
    () => !!bundle.repo_manifest && !!bundle.file_disposition,
  );
}

function validateUnitManifest(bundle: ArtifactBundle, idx: BundleIndexes, issues: ValidationIssue[]): void {
  if (!bundle.unit_manifest) return;
  for (const unit of idx.unitManifestUnits) {
    if (unit.files.length === 0) {
      pushValidationIssue(issues, `unit_manifest:${unit.unit_id}`, "Unit has no files");
    }
    if (unit.required_lenses.length === 0) {
      pushValidationIssue(issues, `unit_manifest:${unit.unit_id}`, "Unit has no required lenses");
    }
    for (const path of unit.files) {
      if (!idx.repoPaths.has(path)) {
        pushValidationIssue(issues, `unit_manifest:${unit.unit_id}`, `Unit references unknown file ${path}`);
      }
      const disposition = idx.dispositionMap.get(path);
      if (disposition && disposition !== "included") {
        pushValidationIssue(issues, `unit_manifest:${unit.unit_id}`, `Unit includes non-included file ${path} with disposition ${disposition}`);
      }
    }
  }
}

function validateCoverageMatrixEntries(bundle: ArtifactBundle, idx: BundleIndexes, issues: ValidationIssue[]): void {
  if (!bundle.coverage_matrix || !bundle.unit_manifest) return;
  for (const file of idx.coverageFiles) {
    if (!idx.repoPaths.has(file.path)) {
      pushValidationIssue(issues, "coverage_matrix", `Coverage contains unknown file ${file.path}`);
    }
    for (const unitId of file.unit_ids) {
      if (!idx.unitIds.has(unitId)) {
        pushValidationIssue(issues, `coverage_matrix:${file.path}`, `Coverage references unknown unit ${unitId}`);
      }
    }
    const disposition = idx.dispositionMap.get(file.path);
    if (disposition && disposition !== "included" && file.audit_status !== "excluded") {
      pushValidationIssue(issues, `coverage_matrix:${file.path}`, `Non-included file should be excluded in coverage; found status ${file.audit_status}`);
    }
    for (const lens of file.completed_lenses) {
      if (!file.required_lenses.includes(lens) && file.audit_status !== "excluded") {
        pushValidationIssue(issues, `coverage_matrix:${file.path}`, `Completed lens ${lens} is not listed in required_lenses`);
      }
    }
  }
}

function validateCriticalFlows(bundle: ArtifactBundle, idx: BundleIndexes, issues: ValidationIssue[]): void {
  if (!bundle.critical_flows) return;
  for (const flow of idx.criticalFlows) {
    if (flow.paths.length === 0) {
      pushValidationIssue(issues, `critical_flows:${flow.id}`, "Flow has no paths");
    }
    if (flow.entrypoints.length === 0) {
      pushValidationIssue(issues, `critical_flows:${flow.id}`, "Flow has no entrypoints");
    }
    for (const path of flow.paths) {
      if (!idx.repoPaths.has(path)) {
        pushValidationIssue(issues, `critical_flows:${flow.id}`, `Flow references unknown file ${path}`);
      }
      const disposition = idx.dispositionMap.get(path);
      if (disposition && disposition !== "included") {
        pushValidationIssue(issues, `critical_flows:${flow.id}`, `Flow includes non-included file ${path} with disposition ${disposition}`);
      }
    }
  }
}

function validateFlowCoverage(bundle: ArtifactBundle, idx: BundleIndexes, issues: ValidationIssue[]): void {
  if (!bundle.flow_coverage || !bundle.critical_flows) return;
  for (const flow of idx.flowCoverageEntries) {
    if (!idx.flowIds.has(flow.flow_id)) {
      pushValidationIssue(issues, `flow_coverage:${flow.flow_id}`, `Flow coverage references unknown flow ${flow.flow_id}`);
    }
    for (const lens of flow.completed_lenses) {
      if (!flow.required_lenses.includes(lens)) {
        pushValidationIssue(issues, `flow_coverage:${flow.flow_id}`, `Completed lens ${lens} is not in required_lenses`);
      }
    }
    const expectedStatus =
      flow.required_lenses.length > 0 && flow.required_lenses.every((lens) => flow.completed_lenses.includes(lens))
        ? "complete"
        : flow.completed_lenses.length > 0
          ? "partial"
          : "pending";
    if (flow.status !== expectedStatus) {
      pushValidationIssue(issues, `flow_coverage:${flow.flow_id}`, `Flow status ${flow.status} does not match expected ${expectedStatus}`);
    }
  }
}

function validateRiskRegister(bundle: ArtifactBundle, idx: BundleIndexes, issues: ValidationIssue[]): void {
  if (!bundle.risk_register || !bundle.unit_manifest) return;
  const riskUnitIds = new Set(idx.riskRegisterItems.map((item) => item.unit_id));
  for (const unit of idx.unitManifestUnits) {
    if (!riskUnitIds.has(unit.unit_id)) {
      pushValidationIssue(issues, "risk_register", `Missing risk entry for unit ${unit.unit_id}`);
    }
  }
}

function validateSurfaceManifest(bundle: ArtifactBundle, idx: BundleIndexes, issues: ValidationIssue[]): void {
  if (!bundle.surface_manifest) return;
  for (const surface of idx.surfaceEntries) {
    if (!idx.repoPaths.has(surface.entrypoint)) {
      pushValidationIssue(issues, `surface_manifest:${surface.id}`, `Surface references unknown entrypoint ${surface.entrypoint}`);
    }
    const disposition = idx.dispositionMap.get(surface.entrypoint);
    if (disposition && disposition !== "included") {
      pushValidationIssue(issues, `surface_manifest:${surface.id}`, `Surface entrypoint ${surface.entrypoint} is not included`);
    }
  }
}

function validateRuntimeValidationTasks(bundle: ArtifactBundle, idx: BundleIndexes, issues: ValidationIssue[]): void {
  if (!bundle.runtime_validation_tasks) return;
  for (const task of idx.runtimeValidationTasks) {
    if (task.target_paths.length === 0) {
      pushValidationIssue(issues, `runtime_validation_tasks:${task.id}`, "Runtime validation task has no target paths");
    }
    for (const path of task.target_paths) {
      if (!idx.repoPaths.has(path)) {
        pushValidationIssue(issues, `runtime_validation_tasks:${task.id}`, `Runtime validation task references unknown path ${path}`);
      }
    }
  }
}

function validateRuntimeValidationReport(bundle: ArtifactBundle, idx: BundleIndexes, issues: ValidationIssue[]): void {
  if (!bundle.runtime_validation_report) return;
  for (const result of idx.runtimeValidationResults) {
    if (!idx.runtimeTaskIds.has(result.task_id)) {
      pushValidationIssue(issues, `runtime_validation_report:${result.task_id}`, `Runtime validation result references unknown task ${result.task_id}`);
    }
  }
}

function validateExternalAnalyzerResults(bundle: ArtifactBundle, idx: BundleIndexes, issues: ValidationIssue[]): void {
  if (!bundle.external_analyzer_results) return;
  const isAdmitted = analyzerPathMembership(bundle.repo_manifest ? idx.repoPaths : undefined);
  for (const item of idx.externalAnalyzerResults) {
    if (!isAdmitted(item.path)) {
      pushValidationIssue(issues, `external_analyzer_results:${item.id}`, `External analyzer result references unknown path ${item.path}`);
    }
  }
}

// `_bundle` keeps the uniform (bundle, idx, issues) validator-sequence signature.
function validateTaskLineRanges(_bundle: ArtifactBundle, idx: BundleIndexes, issues: ValidationIssue[]): void {
  const taskGroups = [
    { artifactPath: "audit_tasks", tasks: idx.auditTasks },
    { artifactPath: "requeue_tasks", tasks: idx.requeueTasks },
  ];
  for (const { artifactPath, tasks } of taskGroups) {
    for (const task of tasks) {
      for (const [rangeIndex, range] of (task.line_ranges ?? []).entries()) {
        const path = `${artifactPath}:${task.task_id}.line_ranges:${rangeIndex}`;
        if (range.start < 1) {
          pushValidationIssue(issues, path, "Line range start must be a positive 1-based integer");
        }
        if (range.end < 1) {
          pushValidationIssue(issues, path, "Line range end must be a positive 1-based integer");
        }
        if (range.end < range.start) {
          pushValidationIssue(issues, path, "Line range end must be greater than or equal to start");
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

export function validateArtifactBundle(
  bundle: ArtifactBundle,
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];

  // Per-artifact shape checks (required keys).
  validateTopLevelShapes(bundle, issues);

  // The persisted artifact is an array of per-tool records, not a single import.
  // Reuse the analyzer contract and keep malformed records out of path indexes.
  const analyzerResults = ExternalAnalyzerResultsSchema.array().optional().safeParse(bundle.external_analyzer_results);
  if (!analyzerResults.success) {
    for (const issue of analyzerResults.error.issues) {
      pushValidationIssue(issues, ["external_analyzer_results", ...issue.path].join("."), issue.message);
    }
  }

  // Build cross-artifact indexes once; unrelated artifact checks still run.
  const idx = buildIndexes(bundle, analyzerResults.success ? analyzerResults.data ?? [] : [], issues);

  // Cross-artifact consistency checks (one helper per artifact pair).
  validateCoverageMatrixConsistency(bundle, idx, issues);
  validateFileDispositionConsistency(bundle, idx, issues);
  validateUnitManifest(bundle, idx, issues);
  validateCoverageMatrixEntries(bundle, idx, issues);
  validateCriticalFlows(bundle, idx, issues);
  validateFlowCoverage(bundle, idx, issues);
  validateRiskRegister(bundle, idx, issues);
  validateSurfaceManifest(bundle, idx, issues);
  validateRuntimeValidationTasks(bundle, idx, issues);
  validateRuntimeValidationReport(bundle, idx, issues);
  validateExternalAnalyzerResults(bundle, idx, issues);
  validateTaskLineRanges(bundle, idx, issues);

  if (issues.length > 0) {
    process.stderr.write(
      `[artifact-bundle validation] ${issues.length} issue(s)\n`,
    );
  }

  return issues;
}
