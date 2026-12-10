import chalk from 'chalk';
import type { ReportResult, CheckResult } from '../../types.js';
import { SPEC_BASE_URL, specCheckUrl } from '../../constants.js';
import { getResolution } from '../../scoring/resolutions.js';
import { isScanDegradedByBotProtection } from '../../scoring/diagnostics.js';
import { PAGE_LEVEL_CHECKS } from '../../scoring/score.js';
import { describeNetworkContext } from '../../helpers/network-context.js';
import { describeTransfer, formatBytes } from '../../helpers/format-bytes.js';
import { describeBulkElement } from '../../helpers/detect-bulk-data.js';
import type { BulkElement } from '../../helpers/detect-bulk-data.js';

const STATUS_ICONS: Record<string, string> = {
  pass: chalk.green('✓'),
  warn: chalk.yellow('⚠'),
  fail: chalk.red('✗'),
  skip: chalk.gray('○'),
  error: chalk.red('!'),
};

const STATUS_COLORS: Record<string, (s: string) => string> = {
  pass: chalk.green,
  warn: chalk.yellow,
  fail: chalk.red,
  skip: chalk.gray,
  error: chalk.red,
};

interface PageResult {
  url: string;
  status: string;
  [key: string]: unknown;
}

type DetailFormatter = (details: Record<string, unknown>) => string[];

function formatSize(chars: number): string {
  if (chars >= 1000) return `${Math.round(chars / 1000)}K chars`;
  return `${chars} chars`;
}

const DETAIL_FORMATTERS: Record<string, DetailFormatter> = {
  'page-size-html': (details) => {
    const pages = details.pageResults as PageResult[] | undefined;
    if (!pages) return [];
    return pages
      .filter((p) => p.status !== 'pass')
      .map((p) => {
        const size = formatSize(p.convertedCharacters as number);
        return formatDetailLine(p.status, p.url, size);
      });
  },

  'page-size-transfer': (details) => {
    const pages = details.pageResults as PageResult[] | undefined;
    if (!pages) return [];
    return pages
      .filter((p) => p.status !== 'pass' && !p.error)
      .map((p) => {
        const info = describeTransfer(
          p.servedBytes as number,
          p.contentCharacters as number,
          p.ratio as number | undefined,
        );
        const wire =
          typeof p.wireBytes === 'number'
            ? `, ${formatBytes(p.wireBytes)} on the wire (${p.contentEncoding})`
            : '';
        return formatDetailLine(p.status, p.url, `${info}${wire}`);
      });
  },

  'page-size-markdown': (details) => {
    const pages = details.pageResults as PageResult[] | undefined;
    if (!pages) return [];
    return pages
      .filter((p) => p.status !== 'pass')
      .map((p) => {
        const size = formatSize(p.characters as number);
        const displayUrl = (p.mdUrl as string) ?? p.url;
        return formatDetailLine(p.status, displayUrl, size);
      });
  },

  'single-fetch-completeness': (details) => {
    const pages = details.pageResults as
      | Array<{
          url: string;
          mdUrl?: string;
          status: string;
          signals?: Array<{ type: string; text: string }>;
          continuation?: { url: string };
          issues?: string[];
        }>
      | undefined;
    if (!pages) return [];
    return pages
      .filter((p) => p.status !== 'pass')
      .map((p) => {
        const signal = p.signals?.[0];
        const evidence = signal ? `paginated ("${signal.text}")` : 'paginated';
        const continuation = p.continuation ? `; continuation ${p.continuation.url}` : '';
        const issues = p.issues && p.issues.length > 0 ? `: ${p.issues.join(', ')}` : '';
        return formatDetailLine(p.status, p.mdUrl ?? p.url, `${evidence}${continuation}${issues}`);
      });
  },

  'markdown-link-portability': (details) => {
    const pages = details.pageResults as
      | Array<{
          url: string;
          mdUrl?: string;
          status: string;
          links?: {
            absolute: number;
            rootRelative: number;
            protocolRelative?: number;
            pathRelative: number;
            unresolvable?: number;
            total: number;
          };
          samples?: Array<{ url: string; outcome: string; status?: number }>;
        }>
      | undefined;
    if (!pages) return [];
    return pages
      .filter((p) => p.status !== 'pass')
      .map((p) => {
        const l = p.links;
        // Protocol-relative links warn alongside root-relative ones, so they
        // are reported together; a page whose only fragile links are `//host`
        // would otherwise show zeroes next to a warning.
        const rootish = l ? l.rootRelative + (l.protocolRelative ?? 0) : 0;
        const malformed = l?.unresolvable ? `, ${l.unresolvable} malformed` : '';
        const counts = l
          ? `${l.total} links: ${l.absolute} absolute, ${rootish} root-relative, ${l.pathRelative} path-relative${malformed}`
          : 'links';
        const broken = (p.samples ?? [])
          .filter((s) => s.outcome !== 'ok')
          .map((s) => `${s.url} (${s.outcome}${s.status ? ` ${s.status}` : ''})`);
        const brokenNote = broken.length > 0 ? `; sampled: ${broken.join(', ')}` : '';
        return formatDetailLine(p.status, p.mdUrl ?? p.url, `${counts}${brokenNote}`);
      });
  },

  'content-start-position': (details) => {
    const pages = details.pageResults as PageResult[] | undefined;
    if (!pages) return [];
    return pages
      .filter((p) => p.status !== 'pass')
      .map((p) => {
        const pct = `${p.contentStartPercent}%`;
        return formatDetailLine(p.status, p.url, pct);
      });
  },

  'markdown-url-support': (details) => {
    const pages = details.pageResults as PageResult[] | undefined;
    if (!pages) return [];
    return pages
      .filter((p) => !p.supported && !p.skipped)
      .map((p) => {
        const msg = p.alreadyMd ? '.md URL serves HTML, not markdown' : 'no .md URL found';
        return formatDetailLine('warn', p.url, msg);
      });
  },

  'content-negotiation': (details) => {
    const pages = details.pageResults as PageResult[] | undefined;
    if (!pages) return [];
    return pages
      .filter((p) => p.classification !== 'markdown-with-correct-type' && !p.skipped)
      .map((p) => {
        const status = p.classification === 'markdown-with-wrong-type' ? 'warn' : 'fail';
        const urlIsMd = /\.mdx?$/i.test(new URL(p.url).pathname);
        let label: string;
        if (p.error) {
          label = `request failed: ${p.error as string}`;
        } else if (p.classification === 'markdown-with-wrong-type') {
          const ct = (p.contentType as string) || 'unknown';
          label = `returns markdown but content-type is ${ct}`;
        } else if (urlIsMd) {
          label = '.md URL serves HTML, not markdown';
        } else {
          label = 'returns HTML, ignores Accept header';
        }
        return formatDetailLine(status, p.url, label);
      });
  },

  'markdown-code-fence-validity': (details) => {
    const pages = details.pageResults as PageResult[] | undefined;
    if (!pages) return [];
    return pages
      .filter((p) => p.status !== 'pass')
      .flatMap((p) => {
        const issues = (p.issues as Array<{ line: number; type: string; opener: string }>) ?? [];
        return issues.map((issue) => {
          const info = `unclosed ${issue.opener} at line ${issue.line}`;
          return formatDetailLine('fail', p.url, info);
        });
      });
  },

  'llms-txt-links-resolve': (details) => {
    const broken = details.broken as
      | Array<{ url: string; status: number; error?: string }>
      | undefined;
    if (!broken) return [];
    return broken.map((b) => {
      const info = b.error ?? `HTTP ${b.status}`;
      return formatDetailLine('fail', b.url, info);
    });
  },

  'rendering-strategy': (details) => {
    const pages = details.pageResults as
      | Array<{
          url: string;
          status: string;
          analysis?: { spaMarker?: string | null; visibleTextLength?: number };
          error?: string;
        }>
      | undefined;
    if (!pages) return [];
    return pages
      .filter((p) => p.status !== 'pass')
      .map((p) => {
        if (p.error) return formatDetailLine('fail', p.url, p.error);
        const marker = p.analysis?.spaMarker;
        const textLen = p.analysis?.visibleTextLength ?? 0;
        const info = marker
          ? `SPA shell (${marker}, ${textLen} chars visible)`
          : `sparse content (${textLen} chars visible)`;
        return formatDetailLine(p.status, p.url, info);
      });
  },

  'redirect-behavior': (details) => {
    const pages = details.pageResults as
      | Array<{ url: string; classification: string; redirectTarget?: string; error?: string }>
      | undefined;
    if (!pages) return [];
    return pages
      .filter(
        (p) =>
          p.classification === 'cross-host' ||
          p.classification === 'js-redirect' ||
          p.classification === 'fetch-error',
      )
      .map((p) => {
        if (p.error) return formatDetailLine('fail', p.url, p.error);
        const target = p.redirectTarget ? ` → ${p.redirectTarget}` : '';
        return formatDetailLine(
          p.classification === 'cross-host' ? 'warn' : 'fail',
          p.url,
          `${p.classification}${target}`,
        );
      });
  },

  'auth-gate-detection': (details) => {
    const pages = details.pageResults as
      | Array<{
          url: string;
          classification: string;
          status?: number | null;
          hint?: string;
          ssoDomain?: string;
          error?: string;
        }>
      | undefined;
    if (!pages) return [];
    return pages
      .filter((p) => p.classification !== 'accessible')
      .map((p) => {
        if (p.error) return formatDetailLine('fail', p.url, p.error);
        let info = p.classification;
        if (p.ssoDomain) info += ` (${p.ssoDomain})`;
        else if (p.hint) info += ` (${p.hint})`;
        else if (p.status) info += ` (HTTP ${p.status})`;
        return formatDetailLine('fail', p.url, info);
      });
  },

  'llms-txt-directive-html': (details) => {
    const pages = details.pageResults as
      | Array<{ url: string; found: boolean; positionPercent?: number; error?: string }>
      | undefined;
    if (!pages) return [];
    return pages
      .filter((p) => !p.found || (p.positionPercent != null && p.positionPercent > 10))
      .map((p) => {
        if (p.error) return formatDetailLine('fail', p.url, p.error);
        if (!p.found) return formatDetailLine('fail', p.url, 'no directive found');
        return formatDetailLine('warn', p.url, `directive at ${p.positionPercent}% of page`);
      });
  },

  'llms-txt-directive-md': (details) => {
    const pages = details.pageResults as
      | Array<{ url: string; found: boolean; positionPercent?: number; error?: string }>
      | undefined;
    if (!pages) return [];
    return pages
      .filter((p) => !p.found || (p.positionPercent != null && p.positionPercent > 10))
      .map((p) => {
        if (p.error) return formatDetailLine('fail', p.url, p.error);
        if (!p.found) return formatDetailLine('fail', p.url, 'no directive found');
        return formatDetailLine('warn', p.url, `directive at ${p.positionPercent}% of page`);
      });
  },

  'embedded-data-serialization': (details) => {
    const pages = details.pageResults as
      | Array<{
          url: string;
          status: string;
          convertedCharacters?: number;
          bulkShare?: number;
          proseBeforeBulkPercent?: number;
          dominantElement?: BulkElement;
          elementCount?: number;
          error?: string;
        }>
      | undefined;
    if (!pages) return [];
    return pages
      .filter((p) => p.status !== 'pass')
      .map((p) => {
        if (p.error) return formatDetailLine('fail', p.url, p.error);
        const el = p.dominantElement;
        const what = el ? describeBulkElement(el) : 'bulk data';
        const others = (p.elementCount ?? 0) > 1 ? ` (+${(p.elementCount ?? 0) - 1} more)` : '';
        const total = formatSize(p.convertedCharacters ?? 0);
        const share = el ? el.share : (p.bulkShare ?? 0);
        const prose = p.proseBeforeBulkPercent ?? 0;
        return formatDetailLine(
          p.status,
          p.url,
          `${what}${others} is ${share}% of ${total}; ${prose}% of the prose comes before it`,
        );
      });
  },

  'tabbed-content-serialization': (details) => {
    const pages = details.tabbedPages as
      | Array<{
          url: string;
          status: string;
          tabGroups?: unknown[];
          totalTabbedChars?: number;
          error?: string;
        }>
      | undefined;
    if (!pages) return [];
    return pages
      .filter((p) => p.status !== 'pass')
      .map((p) => {
        if (p.error) return formatDetailLine('fail', p.url, p.error);
        const groups = p.tabGroups?.length ?? 0;
        const size = formatSize(p.totalTabbedChars ?? 0);
        return formatDetailLine(p.status, p.url, `${groups} tab groups, ${size} serialized`);
      });
  },

  'markdown-content-parity': (details) => {
    const pages = details.pageResults as
      | Array<{
          url: string;
          status: string;
          missingPercent?: number;
          sampleDiffs?: string[];
          error?: string;
        }>
      | undefined;
    if (!pages) return [];
    return pages
      .filter((p) => p.status !== 'pass')
      .map((p) => {
        if (p.error) return formatDetailLine('fail', p.url, p.error);
        const pct =
          p.missingPercent != null ? `${Math.round(p.missingPercent)}% missing` : 'content differs';
        return formatDetailLine(p.status, p.url, pct);
      });
  },

  'http-status-codes': (details) => {
    const pages = details.pageResults as
      | Array<{
          url: string;
          testUrl?: string;
          classification: string;
          status?: number | null;
          bodyHint?: string;
          indeterminateReason?: string;
          error?: string;
        }>
      | undefined;
    if (!pages) return [];
    return pages
      .filter((p) => p.classification !== 'correct-error')
      .map((p) => {
        if (p.error) return formatDetailLine('fail', p.testUrl ?? p.url, p.error);
        if (p.classification === 'indeterminate') {
          const info = p.indeterminateReason ?? `HTTP ${p.status} (indeterminate)`;
          return formatDetailLine('warn', p.testUrl ?? p.url, info);
        }
        const info = p.bodyHint
          ? `HTTP ${p.status} (${p.bodyHint})`
          : `HTTP ${p.status} instead of 404`;
        return formatDetailLine('fail', p.testUrl ?? p.url, info);
      });
  },

  'cache-header-hygiene': (details) => {
    const endpoints = details.endpointResults as
      | Array<{
          url: string;
          status: string;
          effectiveMaxAge?: number | null;
          noStore?: boolean;
          error?: string;
        }>
      | undefined;
    if (!endpoints) return [];
    return endpoints
      .filter((e) => e.status !== 'pass')
      .map((e) => {
        if (e.error) return formatDetailLine('fail', e.url, e.error);
        if (e.noStore) return formatDetailLine(e.status, e.url, 'no-store');
        if (e.effectiveMaxAge == null) return formatDetailLine(e.status, e.url, 'no cache headers');
        const age = e.effectiveMaxAge;
        const human =
          age >= 86400
            ? `${Math.round(age / 86400)}d`
            : age >= 3600
              ? `${Math.round(age / 3600)}h`
              : `${age}s`;
        return formatDetailLine(e.status, e.url, `max-age ${human}`);
      });
  },

  'bot-protection-interference': (details) => {
    const samples = details.samples as
      | {
          stalled?: string[];
          challenged?: Array<{ url: string; status: number | null; challenge?: string }>;
          errored?: Array<{ url: string; error?: string }>;
        }
      | undefined;
    if (!samples) return [];
    const lines: string[] = [];
    for (const url of samples.stalled ?? []) {
      lines.push(formatDetailLine('fail', url, 'body stalled past request timeout'));
    }
    for (const c of samples.challenged ?? []) {
      const status = c.status != null ? `HTTP ${c.status}, ` : '';
      lines.push(formatDetailLine('fail', c.url, `${status}${c.challenge ?? 'challenge page'}`));
    }
    for (const e of samples.errored ?? []) {
      lines.push(formatDetailLine('warn', e.url, e.error ?? 'fetch error'));
    }
    return lines;
  },

  'section-header-quality': (details) => {
    const analyses = details.analyses as
      | Array<{
          url: string;
          framework?: string;
          genericHeaders?: number;
          totalHeaders?: number;
          hasGenericMajority?: boolean;
        }>
      | undefined;
    if (!analyses) return [];
    return analyses
      .filter((a) => a.hasGenericMajority)
      .map((a) => {
        const ratio = `${a.genericHeaders}/${a.totalHeaders} generic`;
        const fw = a.framework ? ` (${a.framework})` : '';
        return formatDetailLine('warn', a.url, `${ratio}${fw}`);
      });
  },
};

function formatDetailLine(status: string, url: string, metric: string): string {
  const icon = STATUS_ICONS[status] ?? STATUS_ICONS.warn;
  return `      ${icon} ${url} ${chalk.dim(metric)}`;
}

/** Check IDs whose results may be unreliable when rendering-strategy fails. */
const RENDERING_SENSITIVE_CHECKS = new Set(['page-size-html', 'content-start-position']);

function formatResult(
  result: CheckResult,
  allResults?: CheckResult[],
  partialSample = false,
): string {
  const icon = STATUS_ICONS[result.status] ?? '?';
  const color = STATUS_COLORS[result.status] ?? ((s: string) => s);
  let line = `  ${icon} ${color(result.id)}: ${result.message}`;

  // Flag multi-page checks computed from a partial sample when bot protection
  // degraded the scan (the spec's inverted dependency on every multi-page check).
  if (partialSample && PAGE_LEVEL_CHECKS.has(result.id)) {
    line += `\n      ${chalk.dim('Note: bot protection interfered with the scan; this result was computed from the pages that responded')}`;
  }

  // Add caveat when rendering-strategy failed and this check measures HTML content
  if (RENDERING_SENSITIVE_CHECKS.has(result.id) && allResults) {
    const renderResult = allResults.find((r) => r.id === 'rendering-strategy');
    if (renderResult?.status === 'fail') {
      line += `\n      ${chalk.dim('Note: rendering-strategy detected SPA shells; these measurements may reflect a shell, not actual content')}`;
    }
  }

  // Add spec link for warn/fail/error results
  if (result.status === 'warn' || result.status === 'fail' || result.status === 'error') {
    line += `\n      ${chalk.dim(`Learn more: ${specCheckUrl(result.category, result.id)}`)}`;
  }

  return line;
}

function formatVerboseDetails(result: CheckResult): string[] {
  if (!result.details) return [];

  const lines: string[] = [];

  const formatter = DETAIL_FORMATTERS[result.id];
  if (formatter) {
    lines.push(...formatter(result.details));
  }

  const warnings = result.details.discoveryWarnings as string[] | undefined;
  if (warnings && warnings.length > 0) {
    for (const w of warnings) {
      lines.push(`      ${chalk.yellow('⚠')} ${chalk.dim(w)}`);
    }
  }

  return lines;
}

export interface FormatTextOptions {
  verbose?: boolean;
  fixes?: boolean;
}

export function formatText(report: ReportResult, options?: FormatTextOptions): string {
  const verbose = options?.verbose ?? false;
  const fixes = options?.fixes ?? false;
  const lines: string[] = [];

  lines.push('');
  lines.push(chalk.bold(`Agent-Friendly Docs Check: ${report.url}`));
  const localTime = (() => {
    const d = new Date(report.timestamp);
    return isNaN(d.getTime()) ? report.timestamp : d.toLocaleString();
  })();
  lines.push(chalk.gray(`Timestamp: ${localTime}`));
  if (report.networkContext) {
    lines.push(chalk.gray(`Scanned from ${describeNetworkContext(report.networkContext)}`));
  }
  lines.push('');

  const resultMap = new Map(report.results.map((r) => [r.id, r]));
  const partialSample = isScanDegradedByBotProtection(resultMap, report);

  // Group by category
  const byCategory = new Map<string, CheckResult[]>();
  for (const result of report.results) {
    const existing = byCategory.get(result.category) ?? [];
    existing.push(result);
    byCategory.set(result.category, existing);
  }

  for (const [category, results] of byCategory) {
    lines.push(chalk.bold.underline(category));
    for (const result of results) {
      lines.push(formatResult(result, report.results, partialSample));
      if (verbose) {
        lines.push(...formatVerboseDetails(result));
      }
      if (fixes) {
        const resolution = getResolution(result);
        if (resolution) {
          lines.push(`      ${chalk.cyan('Fix:')} ${resolution}`);
        }
      }
    }
    lines.push('');
  }

  // Summary
  lines.push(chalk.bold('Summary'));
  const { summary } = report;
  const parts: string[] = [];
  if (summary.pass > 0) parts.push(chalk.green(`${summary.pass} passed`));
  if (summary.warn > 0) parts.push(chalk.yellow(`${summary.warn} warnings`));
  if (summary.fail > 0) parts.push(chalk.red(`${summary.fail} failed`));
  if (summary.skip > 0) parts.push(chalk.gray(`${summary.skip} skipped`));
  if (summary.error > 0) parts.push(chalk.red(`${summary.error} errors`));
  lines.push(`  ${parts.join(', ')} (${summary.total} total)`);
  lines.push('');
  lines.push(chalk.dim(`Full spec: ${SPEC_BASE_URL}`));
  lines.push('');

  return lines.join('\n');
}
