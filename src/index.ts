// Public API
export type {
  CheckResult,
  CheckStatus,
  CheckContext,
  CheckOptions,
  CheckFunction,
  CheckDefinition,
  CheckProgressEvent,
  CheckProgressStartEvent,
  CheckProgressCompleteEvent,
  RunnerOptions,
  ReportResult,
  CheckDefinitionInfo,
  CategoryInfo,
  AgentDocsConfig,
  DiscoveredFile,
  SizeThresholds,
  SamplingStrategy,
  CuratedPageEntry,
  PageConfigEntry,
  FetchRecord,
  FetchOutcome,
  FetchObserver,
  FetchLedger,
  NetworkContext,
  NetworkContextClass,
  RequestSummary,
} from './types.js';

export {
  DEFAULT_OPTIONS,
  DEFAULT_THRESHOLDS,
  CATEGORIES,
  VALID_SAMPLING_STRATEGIES,
  SPEC_VERSION,
  SCORING_VERSION,
} from './constants.js';
export { AFDOCS_VERSION } from './version.js';
export { validateRunnerOptions } from './validation.js';
export type { ValidationResult, ValidationIssue } from './validation.js';
export { createContext, normalizeUrl, runChecks } from './runner.js';
export { createHttpClient, BodyReadTimeoutError } from './http.js';
export {
  createFetchLedger,
  detectChallengePage,
  summarizeRequests,
} from './helpers/fetch-ledger.js';
export { detectNetworkContext } from './helpers/network-context.js';
export { getAllChecks, getCheck, getChecksSorted, extractMarkdownLinks } from './checks/index.js';

// Scoring
export { computeScore, toGrade } from './scoring/index.js';
export type {
  ScoreResult,
  CheckScore,
  CategoryScore,
  TagScore,
  TagCheckBreakdown,
  ScoreCap,
  Diagnostic,
  DiagnosticSeverity,
  Grade,
  ScoreDisplayMode,
} from './scoring/types.js';
