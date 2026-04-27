export { Database } from './schema/database.js';
export type { NodeQuery, EdgeQuery, DatabaseOptions } from './schema/database.js';
export { TypeScriptAdapter } from './parser/typescript.js';
export type {
  LanguageAdapter,
  ParsedFile,
  AnnotationArgs,
} from './parser/language-adapter.js';
export { adapterFor, defaultAdapters } from './parser/registry.js';
export {
  isDecoratorFactory,
  isComposesPartial,
  getComposes,
  readEdgeDecoratorName,
} from './parser/typescript-extra.js';
export type { ComposedEntry } from './parser/typescript-extra.js';
export type {
  NodeKind,
  EdgeKind,
  Confidence,
  NodeInsert,
  EdgeInsert,
  NodeRow,
  EdgeRow,
} from './schema/types.js';
export {
  walkFiles,
  hashContent,
  indexRepo,
  DEFAULT_IGNORES,
} from './sync/index.js';
export type { WalkOptions, IndexOptions, IndexResult } from './sync/index.js';
export { toRelativePosix } from './util/paths.js';
export { languageFromPath, nodeLanguage } from './util/language.js';
export type { Language } from './util/language.js';
export { ask } from './query/ask.js';
export type { AskOptions, AskHit, AskResult } from './query/ask.js';
export { derive } from './skills/derive.js';
export { renderYaml as renderSkillsYaml } from './skills/serialize.js';
export {
  candidateToActiveRule,
  renderActiveRulesYaml,
  renderActiveRulesFileHeader,
  renderRuleBlock,
  renderRejectedYaml,
  extractIds as extractSkillIds,
} from './skills/promote.js';
export {
  ACTIVE_RULES_FILENAME,
  ACTIVE_RULES_LOCAL_FILENAME,
  CANDIDATES_FILENAME,
  REJECTED_FILENAME,
  skillsPaths,
  readFileOrNull,
  atomicWrite,
  readActiveRuleIds,
  readRejectedEntries,
  readRejectedIds,
  appendRuleBlock,
  parseRejectedYaml,
} from './skills/files.js';
export type {
  SkillCandidate,
  SkillPrimitive,
  SkillWhen,
  SkillEvidence,
  DeriveOptions,
  DeriveResult,
  DecoratorRequiredCandidate,
  NamingPatternCandidate,
  FolderNamingConventionCandidate,
  ActiveRule,
  RuleScope,
  RejectedEntry,
  SkillConfidence,
  DecoratorRequiredRule,
  NamingPatternRule,
  FolderNamingConventionRule,
} from './skills/types.js';
export { parseActiveRulesYaml } from './skills/parse-rules.js';
export type { ParseRulesResult, ParseRulesIssue } from './skills/parse-rules.js';
export { proposeRuleFromPrompt, proposeRuleFromPromptAsync } from './skills/propose.js';
export type { ProposeResult, ProposeOptions } from './skills/propose.js';
export { proposeViaLlm, isOptedIn as isLlmFallbackOptedIn } from './skills/llm-fallback/index.js';
export type { LlmFallbackOptions, LlmFallbackResult } from './skills/llm-fallback/index.js';
export { SKILL_CANDIDATE_SCHEMA } from './skills/llm-fallback/schema.js';
export {
  deriveWithAgent,
  buildGraphSnapshot,
  buildSystemPrompt as buildAgentSystemPrompt,
  formatSnapshot as formatAgentSnapshot,
} from './skills/derive-agent.js';
export type {
  DeriveWithAgentOptions,
  DeriveWithAgentResult,
  GraphSnapshot,
} from './skills/derive-agent.js';
export {
  validate,
  validateRepo,
  validateDiff,
  applyExceptions,
  nodeView,
} from './validate/index.js';
export type {
  // The legacy engine `Violation` shape (location-based) is re-exported
  // under its original name for now so existing cli/mcp consumers keep
  // compiling. The v0.1.1 rule-engine `Violation` (per spec §4) is
  // exported below as the canonical `Violation`. Migrating cli/mcp to
  // the new shape is the job of Tasks 9–10. — alias added in Task 1.
  Violation as EngineViolation,
  ViolationLocation,
  ViolationSuggestions,
  NodeView,
  ChangedFile,
  ValidateDiffResult,
  ValidateRepoResult,
} from './validate/index.js';
export {
  DECISIONS_FILENAME,
  decisionsPath,
  readDecisions,
  parseDecisionsYaml,
  renderDecisionsYaml,
  activeExceptions,
  activeExceptionKeys,
  exceptionKey,
  locationKey,
} from './decisions/index.js';
export type {
  Decision,
  DecisionLocation,
  Exception,
  Supersession,
  Revoke,
} from './decisions/index.js';
export {
  writeRepoOverview,
  renderRepoOverview,
  collectOverviewData,
  repoOverviewPath,
  REPO_OVERVIEW_FILENAME,
} from './overview/index.js';
export type { OverviewData } from './overview/index.js';
export { loadRules } from './rules/loader.js';
export type { Rule, WhenClause, Violation, Primitive } from './rules/types.js';

export const VERSION = '0.0.0';
