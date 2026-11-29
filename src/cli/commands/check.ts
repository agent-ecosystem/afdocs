import type { Command } from 'commander';
import { normalizeCanonical, normalizeUrl, runChecks } from '../../runner.js';
import { formatText } from '../formatters/text.js';
import { formatJson } from '../formatters/json.js';
import { formatScorecard } from '../formatters/scorecard.js';
import { formatProgressEvent } from '../formatters/progress.js';
import type {
  CheckProgressEvent,
  PageConfigEntry,
  RunnerOptions,
  SamplingStrategy,
  UrlPathPattern,
  NetworkContextClass,
} from '../../types.js';
import { findConfig, validatePages } from '../../helpers/config.js';
import { DEFAULT_TRANSFER_THRESHOLDS } from '../../constants.js';
import { validateRunnerOptions } from '../../validation.js';

// Ensure all checks are registered
import '../../checks/index.js';

const FORMAT_OPTIONS = ['text', 'json', 'scorecard'] as const;

/**
 * Convert a numeric flag's raw argument, or return undefined when the flag
 * was not passed. Uses Number rather than parseInt: parseInt reads only the
 * numeric prefix, so "1e4" would become 1 and "500ms" would become 500.
 * A value that is not a whole number is reported in `errors` by flag name,
 * quoting what the user typed; range checks stay with validateRunnerOptions.
 */
function parseNumericFlag(flag: string, value: unknown, errors: string[]): number | undefined {
  if (value == null) return undefined;
  const raw = String(value).trim();
  // Number('') is 0, which would pass for flags whose minimum is 0.
  const parsed = raw === '' ? NaN : Number(raw);
  if (!Number.isInteger(parsed)) {
    errors.push(`${flag} must be a whole number, got "${value}"`);
    return undefined;
  }
  return parsed;
}

export function registerCheckCommand(program: Command): void {
  program
    .command('check [url]')
    .description('Run agent-friendly documentation checks against a URL')
    .option('--config <path>', 'Path to config file (default: auto-discover agent-docs.config.yml)')
    .option('-f, --format <format>', 'Output format: text, json, or scorecard', 'text')
    .option('-c, --checks <checks>', 'Comma-separated list of check IDs to run')
    .option('--skip-checks <checks>', 'Comma-separated list of check IDs to skip')
    .option('--max-concurrency <n>', 'Maximum concurrent requests')
    .option('--request-delay <ms>', 'Delay between requests in ms')
    .option('--request-timeout <ms>', 'Timeout for individual requests in ms (default 15000)')
    .option('--max-links <n>', 'Maximum links to test')
    .option(
      '--sampling <strategy>',
      'URL sampling strategy: random, deterministic, curated, or none',
    )
    .option(
      '--urls <urls>',
      'Comma-separated page URLs for curated scoring (implies --sampling curated)',
    )
    .option(
      '--url-path-pattern <pattern>',
      'How llms.txt .md links map to page URLs: clean (strip extension, default), html (replace with .html), or md (keep .md)',
    )
    .option(
      '--network-context <class>',
      'Where the scan runs from, for bot-protection findings: developer-machine, ci, or cloud (default: detected from environment)',
    )
    .option('--doc-locale <code>', 'Preferred locale for URL discovery (e.g. en, fr, ja, zh-Hans)')
    .option('--doc-version <version>', 'Preferred version for URL discovery (e.g. v3, 2.x, latest)')
    .option('--pass-threshold <n>', 'Pass threshold in characters')
    .option('--fail-threshold <n>', 'Fail threshold in characters')
    .option(
      '--transfer-pass-threshold <bytes>',
      'Served-size pass threshold in bytes for page-size-transfer (default 1000000)',
    )
    .option(
      '--transfer-fail-threshold <bytes>',
      'Served-size fail threshold in bytes for page-size-transfer (default 10000000)',
    )
    .option('-v, --verbose', 'Show per-page details for checks with issues')
    .option('-q, --quiet', 'Suppress progress output on stderr')
    .option('--fixes', 'Show fix suggestions for warn/fail checks')
    .option('--score', 'Include scoring data in JSON output')
    .option(
      '--coverage-pass-threshold <n>',
      'Minimum coverage % to pass (0-100, default 95; higher = stricter)',
    )
    .option(
      '--coverage-warn-threshold <n>',
      'Minimum coverage % to avoid failure (0-100, default 80; higher = stricter)',
    )
    .option(
      '--coverage-exclusions <patterns>',
      'Comma-separated glob patterns to exclude from coverage denominator',
    )
    .option(
      '--parity-pass-threshold <n>',
      'Maximum missing % to pass (0-100, default 5; lower = stricter)',
    )
    .option(
      '--parity-warn-threshold <n>',
      'Maximum missing % to avoid failure (0-100, default 20; lower = stricter)',
    )
    .option(
      '--parity-exclusions <selectors>',
      'Comma-separated CSS selectors to strip from HTML before parity comparison',
    )
    .option(
      '--bulk-table-rows <n>',
      'Data rows at or above which a uniform table counts as bulk for embedded-data-serialization (default 20)',
    )
    .option(
      '--bulk-blob-chars <n>',
      'Characters at or above which a JSON blob or base64 run counts as bulk for embedded-data-serialization (default 2000)',
    )
    .option(
      '--bulk-dominant-share <pct>',
      'Bulk share of converted content at which bulk is the dominant contributor (0-100, default 50)',
    )
    .option(
      '--canonical-origin <url>',
      'The production base URL (origin, or origin plus a path prefix) your content links to, rewritten to the target for preview/staging testing',
    )
    .option(
      '--llms-txt-url <url>',
      'Explicit llms.txt URL to use as canonical (bypasses discovery heuristic)',
    )
    .action(async (rawUrl: string | undefined, opts: Record<string, unknown>) => {
      // Load config: explicit path or auto-discover
      let config;
      try {
        config = await findConfig(opts.config as string | undefined);
      } catch (err) {
        process.stderr.write(`Error: ${(err as Error).message}\n`);
        process.exitCode = 1;
        return;
      }

      // Determine curated pages and sampling strategy (before URL resolution,
      // since curated pages can provide a fallback base URL)
      let curatedPages: PageConfigEntry[] | undefined;
      let samplingRaw: string;

      if (opts.urls) {
        // --urls flag: parse comma-separated URLs, force curated strategy
        const rawUrls = (opts.urls as string)
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        if (rawUrls.length === 0) {
          process.stderr.write('Error: --urls requires at least one URL.\n');
          process.exitCode = 1;
          return;
        }
        try {
          validatePages(rawUrls, '--urls');
        } catch (err) {
          process.stderr.write(`Error: ${(err as Error).message}\n`);
          process.exitCode = 1;
          return;
        }
        curatedPages = rawUrls;
        samplingRaw = 'curated';
      } else if (config?.pages && config.pages.length > 0) {
        // Config has pages: use them, default to curated unless explicitly overridden
        curatedPages = config.pages;
        samplingRaw =
          (opts.sampling as string | undefined) ?? config?.options?.samplingStrategy ?? 'curated';
      } else {
        // No curated pages: standard behavior
        samplingRaw =
          (opts.sampling as string | undefined) ?? config?.options?.samplingStrategy ?? 'random';
      }

      // Resolve URL: CLI arg > config url > first curated page origin > error
      let resolvedUrl = rawUrl ?? config?.url;
      if (!resolvedUrl && curatedPages && curatedPages.length > 0) {
        const firstEntry = curatedPages[0];
        const firstUrl = typeof firstEntry === 'string' ? firstEntry : firstEntry.url;
        resolvedUrl = new URL(firstUrl).origin;
      }
      if (!resolvedUrl) {
        process.stderr.write(
          'Error: No URL provided. Pass a URL as an argument or set "url" in agent-docs.config.yml\n',
        );
        process.exitCode = 1;
        return;
      }
      const url = normalizeUrl(resolvedUrl);

      // Resolve options: CLI flags > config > hardcoded defaults
      const flagErrors: string[] = [];
      const checkIds = opts.checks
        ? (opts.checks as string).split(',').map((s) => s.trim())
        : config?.checks;

      const skipCheckIds = opts.skipChecks
        ? (opts.skipChecks as string).split(',').map((s) => s.trim())
        : config?.skipChecks;

      const format = opts.format as string;
      if (!FORMAT_OPTIONS.includes(format as (typeof FORMAT_OPTIONS)[number])) {
        process.stderr.write(
          `Error: Invalid format "${format}". Must be one of: ${FORMAT_OPTIONS.join(', ')}\n`,
        );
        process.exitCode = 1;
        return;
      }

      const sampling = samplingRaw as SamplingStrategy;

      const maxConcurrency =
        parseNumericFlag('--max-concurrency', opts.maxConcurrency, flagErrors) ??
        config?.options?.maxConcurrency ??
        3;
      const requestDelay =
        parseNumericFlag('--request-delay', opts.requestDelay, flagErrors) ??
        config?.options?.requestDelay ??
        200;
      const requestTimeout =
        parseNumericFlag('--request-timeout', opts.requestTimeout, flagErrors) ??
        config?.options?.requestTimeout;
      const maxLinksToTest =
        parseNumericFlag('--max-links', opts.maxLinks, flagErrors) ??
        config?.options?.maxLinksToTest ??
        50;
      const passThreshold =
        parseNumericFlag('--pass-threshold', opts.passThreshold, flagErrors) ??
        config?.options?.thresholds?.pass ??
        50000;
      const failThreshold =
        parseNumericFlag('--fail-threshold', opts.failThreshold, flagErrors) ??
        config?.options?.thresholds?.fail ??
        100000;
      const transferPassThreshold =
        parseNumericFlag('--transfer-pass-threshold', opts.transferPassThreshold, flagErrors) ??
        config?.options?.transferThresholds?.pass ??
        DEFAULT_TRANSFER_THRESHOLDS.pass;
      const transferFailThreshold =
        parseNumericFlag('--transfer-fail-threshold', opts.transferFailThreshold, flagErrors) ??
        config?.options?.transferThresholds?.fail ??
        DEFAULT_TRANSFER_THRESHOLDS.fail;

      const quiet = !!opts.quiet;

      if (!quiet) {
        const parsed = new URL(url);
        const target =
          parsed.pathname && parsed.pathname !== '/'
            ? `${parsed.hostname}${parsed.pathname}`
            : parsed.hostname;
        process.stderr.write(`Running checks on ${target}...\n`);
      }

      const urlPathPattern =
        (opts.urlPathPattern as string | undefined) ?? config?.options?.urlPathPattern;
      const preferredLocale =
        (opts.docLocale as string | undefined) ?? config?.options?.preferredLocale;
      const preferredVersion =
        (opts.docVersion as string | undefined) ?? config?.options?.preferredVersion;
      const networkContext =
        (opts.networkContext as string | undefined) ?? config?.options?.networkContext;

      let canonicalOrigin: string | undefined;
      const rawCanonical =
        (opts.canonicalOrigin as string | undefined) ?? config?.options?.canonicalOrigin;
      if (rawCanonical) {
        const normalized = normalizeUrl(rawCanonical);
        try {
          const parsedCanonical = new URL(normalized);
          // Normalize identically to createContext so the warning reflects the value used.
          canonicalOrigin = normalizeCanonical(normalized);
          // The flag has no effect when the canonical resolves to what the rewrite would
          // produce anyway: for a sub-path canonical that's the full target base; for an
          // origin-only canonical it's just the target origin (the path is untouched).
          const parsedTarget = new URL(url);
          const canonicalHasSubPath = parsedCanonical.pathname !== '/';
          const noEffect = canonicalHasSubPath
            ? canonicalOrigin === normalizeCanonical(url)
            : parsedCanonical.origin === parsedTarget.origin;
          if (noEffect) {
            process.stderr.write(
              `Warning: --canonical-origin "${canonicalOrigin}" is the same as the target. The flag has no effect.\n`,
            );
            canonicalOrigin = undefined;
          } else if (
            canonicalHasSubPath &&
            normalizeCanonical(url).startsWith(`${canonicalOrigin}/`)
          ) {
            // Prefix rewriting can't tell a production URL from one already pointing
            // at the target, so self-referencing URLs in content get re-prefixed.
            process.stderr.write(
              `Warning: --canonical-origin "${canonicalOrigin}" is a path-prefix of the target base. URLs in fetched content that already point at the target will be rewritten again (doubled path segments).\n`,
            );
          }
        } catch {
          canonicalOrigin = normalized;
        }
      }

      let llmsTxtUrl: string | undefined;
      const rawLlmsTxtUrl = (opts.llmsTxtUrl as string | undefined) ?? config?.options?.llmsTxtUrl;
      if (rawLlmsTxtUrl) {
        const normalized = normalizeUrl(rawLlmsTxtUrl);
        try {
          llmsTxtUrl = new URL(normalized).toString();
          const targetOrigin = new URL(url).origin;
          if (new URL(llmsTxtUrl).origin !== targetOrigin) {
            process.stderr.write(
              `Warning: --llms-txt-url origin (${new URL(llmsTxtUrl).origin}) differs from target origin (${targetOrigin}). The flag will still be used as canonical.\n`,
            );
          }
        } catch {
          llmsTxtUrl = normalized;
        }
      }

      const coveragePassThreshold =
        parseNumericFlag('--coverage-pass-threshold', opts.coveragePassThreshold, flagErrors) ??
        config?.options?.coveragePassThreshold;
      const coverageWarnThreshold =
        parseNumericFlag('--coverage-warn-threshold', opts.coverageWarnThreshold, flagErrors) ??
        config?.options?.coverageWarnThreshold;

      const coverageExclusions =
        opts.coverageExclusions != null
          ? (opts.coverageExclusions as string)
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean)
          : (config?.options?.coverageExclusions ?? undefined);

      const parityPassThreshold =
        parseNumericFlag('--parity-pass-threshold', opts.parityPassThreshold, flagErrors) ??
        config?.options?.parityPassThreshold;
      const parityWarnThreshold =
        parseNumericFlag('--parity-warn-threshold', opts.parityWarnThreshold, flagErrors) ??
        config?.options?.parityWarnThreshold;

      const bulkTableRows =
        parseNumericFlag('--bulk-table-rows', opts.bulkTableRows, flagErrors) ??
        config?.options?.bulkTableRows;
      const bulkBlobChars =
        parseNumericFlag('--bulk-blob-chars', opts.bulkBlobChars, flagErrors) ??
        config?.options?.bulkBlobChars;
      const bulkDominantShare =
        parseNumericFlag('--bulk-dominant-share', opts.bulkDominantShare, flagErrors) ??
        config?.options?.bulkDominantShare;

      const parityExclusions =
        opts.parityExclusions != null
          ? (opts.parityExclusions as string)
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean)
          : (config?.options?.parityExclusions ?? undefined);

      const runnerOptions: Partial<RunnerOptions> = {
        checkIds,
        skipCheckIds,
        maxConcurrency,
        requestDelay,
        maxLinksToTest,
        samplingStrategy: sampling,
        curatedPages,
        thresholds: {
          pass: passThreshold,
          fail: failThreshold,
        },
        transferThresholds: {
          pass: transferPassThreshold,
          fail: transferFailThreshold,
        },
        ...(requestTimeout != null && { requestTimeout }),
        ...(urlPathPattern && { urlPathPattern: urlPathPattern as UrlPathPattern }),
        ...(preferredLocale && { preferredLocale }),
        ...(preferredVersion && { preferredVersion }),
        ...(networkContext && { networkContext: networkContext as NetworkContextClass }),
        ...(canonicalOrigin && { canonicalOrigin }),
        ...(llmsTxtUrl && { llmsTxtUrl }),
        ...(coveragePassThreshold != null && { coveragePassThreshold }),
        ...(coverageWarnThreshold != null && { coverageWarnThreshold }),
        ...(coverageExclusions && { coverageExclusions }),
        ...(parityPassThreshold != null && { parityPassThreshold }),
        ...(parityWarnThreshold != null && { parityWarnThreshold }),
        ...(parityExclusions && { parityExclusions }),
        ...(bulkTableRows != null && { bulkTableRows }),
        ...(bulkBlobChars != null && { bulkBlobChars }),
        ...(bulkDominantShare != null && { bulkDominantShare }),
        // Progress goes to stderr so it never contaminates parseable stdout
        // formats (json, piped scorecard output).
        ...(!quiet && {
          onProgress: (event: CheckProgressEvent) =>
            process.stderr.write(formatProgressEvent(event)),
        }),
      };

      if (flagErrors.length > 0) {
        for (const message of flagErrors) {
          process.stderr.write(`Error: ${message}\n`);
        }
        process.exitCode = 1;
        return;
      }

      const validation = validateRunnerOptions(runnerOptions);
      if (!validation.valid) {
        for (const err of validation.errors) {
          process.stderr.write(`Error: ${err.message}\n`);
        }
        process.exitCode = 1;
        return;
      }
      for (const warn of validation.warnings) {
        process.stderr.write(`Warning: ${warn.message}\n`);
      }

      let report;
      try {
        report = await runChecks(url, runnerOptions);
      } catch (err) {
        process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
        process.exitCode = 1;
        return;
      }

      let output: string;
      if (format === 'json') {
        const includeScore = !!opts.score;
        output = formatJson(report, { score: includeScore });
      } else if (format === 'scorecard') {
        output = formatScorecard(report);
      } else {
        output = formatText(report, { verbose: !!opts.verbose, fixes: !!opts.fixes });
      }
      process.stdout.write(output + '\n');

      // Exit 1 if any check failed
      const hasFailure = report.results.some((r) => r.status === 'fail');
      if (hasFailure) {
        process.exitCode = 1;
      }
    });
}
