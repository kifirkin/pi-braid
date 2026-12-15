/**
 * Worker registry folder facade: re-exports the public surface of the split
 * worker registry modules from one path.
 */

export { GATE_ROW_EXPECTATIONS } from "./worker-types.js";

export type {
  WorkerStatus,
  WorkerOutcome,
  GateRowExpectation,
  WorkerGate,
  WorkerAdmissionRefusal,
  WorkerCheckpointInput,
  WorkerCheckpoint,
  WorkerCloserKind,
  WorkerClosedBy,
  WorkerCloseCaller,
  WorkerEntry,
  WorkerRegistry,
  RegisterWorkerInput,
  RegisterWorkerResult,
  UpdateWorkerPatch,
  WorkerCheckOptions,
  WorkerCheckResult,
  DependencyRefusalReason,
  DependencyRefusal,
  WorkerOrderRow,
  WorkerVerdictStatus,
  WorkerEffectEvidence,
} from "./worker-types.js";

export {
  WORKER_REGISTRY_VERSION,
  WORKER_SPECS,
  WORKER_STATUSES,
  TERMINAL_WORKER_STATUSES,
  isTerminalWorkerStatus,
  isTerminalButUnstamped,
  WORKER_OUTCOMES,
  WORKER_VERDICT_STATUSES,
  RESULT_SCHEMA_STATUSES,
  WORKER_STATUS_LAYERS,
  parseWorkerStatus,
  parseWorkerOutcome,
  normalizePriority,
  normalizeDependsOn,
} from "./worker-vocabulary.js";

export type { WorkerStatusLayerRole, WorkerStatusLayer } from "./worker-vocabulary.js";

export { readWorkers, writeWorkers, locateWorker } from "./worker-store.js";

export type { LocatedWorker } from "./worker-store.js";

export { readFleetWorkers } from "./worker-fleet.js";

export type { FleetRegistryGroup, FleetWorkerRow, FleetRegistry } from "./worker-fleet.js";

export {
  deriveRequestId,
  resolveRequestId,
  decideAdmission,
  recordAdmissionRefusal,
  WORKER_SATISFYING_STATUSES,
  isDependencySatisfied,
  unsatisfiedDependencies,
  validateDependencies,
  orderWorkerRows,
} from "./worker-queue.js";

export type { WorkerAdmissionDecision } from "./worker-queue.js";

export { registerWorker, updateWorker, recordWorkerMerge } from "./worker-crud.js";

export {
  parseGateRowExpectation,
  gateRowExpectation,
  gateRowExpectationMet,
  firstCommandToken,
  findTopLevelDecoration,
  findGateRowViolation,
  closeGateRefusalLogPath,
  logCloseGateRefusal,
} from "./worker-gate-rows.js";

export type {
  GateRowPredicate,
  GateRowViolation,
  GateRowReadOptions,
  CloseGateRefusalRecord,
} from "./worker-gate-rows.js";

export {
  productionWriteClassPath,
  readProductionWriteClass,
  readProductionWrites,
  productionWriteRefusalDetail,
} from "./worker-production-writes.js";

export type {
  ProductionWriteRule,
  ProductionWriteClass,
  ProductionWriteRowRead,
  ProductionWriteRead,
} from "./worker-production-writes.js";

export {
  parsePopulationStamp,
  readPopulationStamps,
  populationRefusalDetail,
} from "./worker-population-stamps.js";

export type {
  PopulationStamp,
  PopulationVerdict,
  PopulationRowRead,
  PopulationRead,
  PopulationCensus,
} from "./worker-population-stamps.js";

export { closeWorker } from "./worker-close.js";

export { locateResultSchema, validateResultSchema } from "./worker-result-schema.js";

export type { ResultSchemaLocation } from "./worker-result-schema.js";

export {
  WORKER_EFFECT_EVIDENCE_FLAG,
  workerEffectEvidence,
  workerEffectEvidenceForEntry,
} from "./worker-effect-evidence.js";

export type { WorkerEffectFacts } from "./worker-effect-evidence.js";

export { evaluateWorker, checkWorker } from "./worker-verdict.js";

export { computeWorkerStats } from "./worker-stats.js";

export type { WorkerLatencySummary, WorkerStats } from "./worker-stats.js";
