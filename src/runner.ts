import type {
  CategoryInfo,
  CheckContext,
  CheckDefinitionInfo,
  CheckResult,
  RunnerOptions,
  ReportResult,
} from './types.js';
import {
  CATEGORIES,
  DEFAULT_OPTIONS,
  SPEC_BASE_URL,
  SPEC_VERSION,
  specCheckUrl,
} from './constants.js';
import { AFDOCS_VERSION } from './version.js';
import { createHttpClient } from './http.js';
import { getChecksSorted } from './checks/registry.js';
import { validateRunnerOptions } from './validation.js';
import { getBlockedPort, blockedPortMessage } from './helpers/blocked-ports.js';
import { createFetchLedger, summarizeRequests } from './helpers/fetch-ledger.js';
import { detectNetworkContext } from './helpers/network-context.js';

/**
 * Normalize dependsOn to the internal format: array of OR-groups.
 * - `['a', 'b']` means a AND b (each is its own OR-group of 1)
 * - `[['a', 'b']]` means a OR b (single OR-group with 2 options)
 */
function normalizeDeps(deps: string[][] | string[]): string[][] {
  if (deps.length === 0) return [];
  if (typeof deps[0] === 'string') {
    // Simple array: each element is a required dependency
    return (deps as string[]).map((d) => [d]);
  }
  return deps as string[][];
}

function checkDependenciesMet(
  deps: string[][] | string[],
  previousResults: Map<string, CheckResult>,
): boolean {
  const normalized = normalizeDeps(deps);
  for (const orGroup of normalized) {
    // At least one check in the OR-group must have passed (or warned)
    const anyPassed = orGroup.some((id) => {
      const result = previousResults.get(id);
      return result?.status === 'pass' || result?.status === 'warn';
    });
    if (!anyPassed) return false;
  }
  return true;
}

export function normalizeUrl(url: string): string {
  if (!/^https?:\/\//i.test(url)) {
    return `https://${url}`;
  }
  return url;
}

/**
 * Normalize a canonical/base URL for the http.ts rewrite regex, which is literal and
 * case-sensitive: lowercase the host and drop default ports (via URL.origin) while
 * preserving any sub-path, then strip the trailing slash so it matches path segments.
 * Must be applied identically to the canonical value and the target base it is compared
 * against. Assumes `raw` is already scheme-qualified (see normalizeUrl).
 */
export function normalizeCanonical(raw: string): string {
  const parsed = new URL(raw);
  return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '');
}

export function createContext(baseUrl: string, options?: Partial<RunnerOptions>): CheckContext {
  if (options) {
    if (options.canonicalOrigin) {
      options = { ...options, canonicalOrigin: normalizeUrl(options.canonicalOrigin) };
    }
    if (options.llmsTxtUrl) {
      options = { ...options, llmsTxtUrl: normalizeUrl(options.llmsTxtUrl) };
    }
    const validation = validateRunnerOptions(options);
    if (!validation.valid) {
      const messages = validation.errors.map((e) => `${e.field}: ${e.message}`);
      throw new Error(`Invalid options: ${messages.join('; ')}`);
    }
  }

  const merged = { ...DEFAULT_OPTIONS, ...options };
  baseUrl = normalizeUrl(baseUrl);
  const url = new URL(baseUrl);
  const normalizedBaseUrl = baseUrl.replace(/\/$/, '');

  // Normalize the canonical value once, here, so CLI and direct createContext() callers
  // behave identically. Keep merged.canonicalOrigin in sync with the value wired below.
  let canonicalOrigin: string | undefined;
  if (merged.canonicalOrigin) {
    canonicalOrigin = normalizeCanonical(merged.canonicalOrigin);
    merged.canonicalOrigin = canonicalOrigin;
  }

  // A sub-path canonical rewrites to the full preview base; origin-only swaps origins.
  const canonicalHasSubPath = Boolean(canonicalOrigin && new URL(canonicalOrigin).pathname !== '/');

  // Fail fast when the target port is on the WHATWG fetch bad port list:
  // undici would refuse every request, turning one port choice into a wall
  // of opaque "fetch failed" errors.
  const blockedPort = getBlockedPort(baseUrl);
  if (blockedPort !== null) {
    throw new Error(blockedPortMessage(blockedPort));
  }

  // Every request the run makes is recorded here. bot-protection-interference
  // reads the ledger as its evidence instead of fetching anything itself.
  const fetchLedger = createFetchLedger();

  return {
    baseUrl: normalizedBaseUrl,
    origin: url.origin,
    previousResults: new Map(),
    http: createHttpClient({
      requestDelay: merged.requestDelay,
      requestTimeout: merged.requestTimeout,
      maxConcurrency: merged.maxConcurrency,
      canonicalOrigin,
      targetOrigin: canonicalOrigin
        ? canonicalHasSubPath
          ? normalizedBaseUrl
          : url.origin
        : undefined,
      observer: fetchLedger,
    }),
    options: merged,
    pageCache: new Map(),
    htmlCache: new Map(),
    _curatedPages: options?.curatedPages,
    fetchLedger,
    networkContext: merged.networkContext
      ? { classification: merged.networkContext, source: 'option' }
      : detectNetworkContext(),
  };
}

export async function runChecks(
  baseUrl: string,
  options?: Partial<RunnerOptions>,
): Promise<ReportResult> {
  const ctx = createContext(baseUrl, options);
  const allChecks = getChecksSorted();
  const checkIds = options?.checkIds;
  const skipCheckIds = options?.skipCheckIds ?? [];

  // Warn about overlapping checkIds and skipCheckIds
  if (checkIds && checkIds.length > 0 && skipCheckIds.length > 0) {
    const overlap = skipCheckIds.filter((id) => checkIds.includes(id));
    if (overlap.length > 0) {
      console.warn(
        `Warning: ${overlap.join(', ')} listed in both --checks and --skip-checks. ` +
          `These checks will be skipped.`,
      );
    }
  }

  const results: CheckResult[] = [];
  const onProgress = options?.onProgress;

  // Filter by requested check IDs if provided
  const selectedChecks =
    checkIds && checkIds.length > 0
      ? allChecks.filter((check) => checkIds.includes(check.id))
      : allChecks;

  let index = 0;
  for (const check of selectedChecks) {
    index++;
    onProgress?.({ phase: 'start', checkId: check.id, index, total: selectedChecks.length });
    const startedAt = Date.now();

    let result: CheckResult;
    // Explicitly excluded skips are intentionally not stored in previousResults so
    // dependent checks see "dependency never ran" and can run in standalone mode —
    // matching the behaviour of checks filtered out by checkIds.
    let storeInPreviousResults = true;

    // Emit a skip result for explicitly excluded checks without running them.
    if (skipCheckIds.includes(check.id)) {
      result = {
        id: check.id,
        category: check.category,
        status: 'skip',
        message: 'Check explicitly skipped',
      };
      storeInPreviousResults = false;
    } else if (
      // Check dependencies — only skip if at least one dependency actually ran and none
      // passed. If no dependencies ran at all (e.g. filtered out via --checks), let the
      // check handle standalone mode itself.
      check.dependsOn.length > 0 &&
      normalizeDeps(check.dependsOn).some((orGroup) =>
        orGroup.some((id) => ctx.previousResults.has(id)),
      ) &&
      !checkDependenciesMet(check.dependsOn, ctx.previousResults)
    ) {
      result = {
        id: check.id,
        category: check.category,
        status: 'skip',
        message: 'Skipped: dependency check did not pass',
        dependsOn: normalizeDeps(check.dependsOn).flat(),
      };
    } else {
      // Attribute the requests this check makes to it, so run-level
      // evidence can tell "failures climbed across the scan" from "one
      // check's URL class failed".
      if (ctx.fetchLedger) ctx.fetchLedger.currentCheckId = check.id;
      try {
        result = await check.run(ctx);
      } catch (err) {
        result = {
          id: check.id,
          category: check.category,
          status: 'error',
          message: `Check error: ${err instanceof Error ? err.message : String(err)}`,
        };
      } finally {
        if (ctx.fetchLedger) ctx.fetchLedger.currentCheckId = undefined;
      }
    }

    results.push(result);
    if (storeInPreviousResults) {
      ctx.previousResults.set(check.id, result);
    }
    onProgress?.({
      phase: 'complete',
      checkId: check.id,
      index,
      total: selectedChecks.length,
      result,
      durationMs: Date.now() - startedAt,
    });
  }

  const summary = {
    total: results.length,
    pass: results.filter((r) => r.status === 'pass').length,
    warn: results.filter((r) => r.status === 'warn').length,
    fail: results.filter((r) => r.status === 'fail').length,
    skip: results.filter((r) => r.status === 'skip').length,
    error: results.filter((r) => r.status === 'error').length,
  };

  // Describe exactly the checks and categories that appear in results, so a
  // consumer can label them without a hardcoded map of IDs.
  const checkDefinitions: Record<string, CheckDefinitionInfo> = {};
  const categories: Record<string, CategoryInfo> = {};
  for (const check of selectedChecks) {
    checkDefinitions[check.id] = {
      description: check.description,
      specUrl: specCheckUrl(check.category, check.id),
    };
    const category = CATEGORIES.find((c) => c.id === check.category);
    if (category) categories[category.id] = { name: category.name, order: category.order };
  }

  const urlTags = ctx._sampledPages?.urlTags;
  const discoverySources = ctx._sampledPages?.sources;
  const testedPages = ctx._sampledPages?.urls.length;
  const requestSummary = ctx.fetchLedger ? summarizeRequests(ctx.fetchLedger.records) : undefined;

  return {
    url: baseUrl,
    timestamp: new Date().toISOString(),
    specUrl: SPEC_BASE_URL,
    afdocsVersion: AFDOCS_VERSION,
    specVersion: SPEC_VERSION,
    results,
    summary,
    checkDefinitions,
    categories,
    ...(urlTags && { urlTags }),
    ...(discoverySources && { discoverySources }),
    ...(testedPages !== undefined && { testedPages }),
    samplingStrategy: ctx.options.samplingStrategy,
    ...(requestSummary && { requestSummary }),
    ...(ctx.networkContext && { networkContext: ctx.networkContext }),
  };
}
