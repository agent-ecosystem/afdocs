import { registerCheck } from '../registry.js';
import { looksLikeMarkdown, looksLikeHtml } from '../../helpers/detect-markdown.js';
import { isSoft404Body } from '../../helpers/detect-soft-404.js';
import { discoverAndSamplePages } from '../../helpers/get-page-urls.js';
import { isNonPageUrl, isMdUrl, toHtmlUrl } from '../../helpers/to-md-urls.js';
import type { CheckContext, CheckResult } from '../../types.js';

type Classification = 'markdown-with-correct-type' | 'markdown-with-wrong-type' | 'html';

interface PageResult {
  url: string;
  /** The URL actually fetched (may differ from url if .md was normalized). */
  testedUrl?: string;
  classification: Classification;
  skipped?: boolean;
  softError?: boolean;
  contentType: string;
  status: number;
  error?: string;
  /** True when the response arrived but its body could not be read or decoded. */
  bodyError?: boolean;
}

/**
 * Describe a fetch error, including its cause. undici reports a body that does
 * not decode per its Content-Encoding as a bare "terminated" whose cause says
 * "Decompression failed"; without the cause the error is unexplained.
 */
function describeError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  const cause = err instanceof Error ? err.cause : undefined;
  const causeMessage = cause instanceof Error ? cause.message : undefined;
  return causeMessage && causeMessage !== message ? `${message} (${causeMessage})` : message;
}

async function check(ctx: CheckContext): Promise<CheckResult> {
  const id = 'content-negotiation';
  const category = 'markdown-availability';

  const {
    urls: pageUrls,
    totalPages,
    sampled: wasSampled,
    warnings,
  } = await discoverAndSamplePages(ctx);

  const results: PageResult[] = [];
  const concurrency = ctx.options.maxConcurrency;

  for (let i = 0; i < pageUrls.length; i += concurrency) {
    const batch = pageUrls.slice(i, i + concurrency);
    const batchResults = await Promise.all(
      batch.map(async (url): Promise<PageResult> => {
        // Non-page file types (e.g. .json, .xml) are already in a machine-readable format
        if (isNonPageUrl(url)) {
          return { url, classification: 'html', skipped: true, contentType: '', status: 0 };
        }

        // Pre-request: normalize .md/.mdx URLs to their canonical HTML form (#33).
        // Testing content negotiation against a .md URL is meaningless because the
        // server already serves markdown at that path by definition.
        const fetchUrl = isMdUrl(url) ? toHtmlUrl(url, ctx.options.urlPathPattern) : url;
        const testedUrl = fetchUrl !== url ? fetchUrl : undefined;

        try {
          const response = await ctx.http.fetch(fetchUrl, {
            headers: { Accept: 'text/markdown' },
          });
          const contentType = response.headers.get('content-type') ?? '';
          let body: string;
          try {
            body = await response.text();
          } catch (err) {
            // The server answered, but the body could not be read: for example
            // a Content-Encoding header that does not match the body. Agents
            // fail on these responses too, so the page still counts against
            // the check, but it is reported as an unreadable response rather
            // than as HTML.
            const encoding = response.headers.get('content-encoding');
            return {
              url,
              testedUrl,
              classification: 'html',
              contentType,
              status: response.status,
              bodyError: true,
              error:
                `Response body could not be read${encoding ? ` (Content-Encoding: ${encoding})` : ''}: ` +
                describeError(err),
            };
          }

          // Post-response: reject soft-404 error pages (#29).
          // Some servers return 200 with text/markdown for error pages
          // (e.g. "# Page Not Found"), which would inflate scores.
          if (isSoft404Body(body)) {
            return {
              url,
              testedUrl,
              classification: 'html',
              softError: true,
              contentType,
              status: response.status,
            };
          }

          const isMarkdownType = contentType.includes('text/markdown');
          const isMarkdownBody = looksLikeMarkdown(body);
          const linkHeader = response.headers.get('link');
          // Cache the markdown content (only if not already cached by md-url check)
          const cacheMarkdown = () => {
            if (ctx.pageCache.has(url)) return;
            ctx.pageCache.set(url, {
              url,
              markdown: {
                content: body,
                source: 'content-negotiation',
                // Post-redirect URL, so relative links resolve against the
                // location that actually served the markdown.
                mdUrl: response.url || fetchUrl,
                ...(linkHeader && { linkHeader }),
              },
            });
          };

          let classification: Classification;
          if (isMarkdownType && (isMarkdownBody || !looksLikeHtml(body))) {
            classification = 'markdown-with-correct-type';
            cacheMarkdown();
          } else if (isMarkdownBody) {
            classification = 'markdown-with-wrong-type';
            cacheMarkdown();
          } else {
            classification = 'html';
          }

          return { url, testedUrl, classification, contentType, status: response.status };
        } catch (err) {
          return {
            url,
            testedUrl,
            classification: 'html',
            contentType: '',
            status: 0,
            error: describeError(err),
          };
        }
      }),
    );
    results.push(...batchResults);
  }

  const testedResults = results.filter((r) => !r.skipped);
  const skippedCount = results.length - testedResults.length;
  const normalizedCount = testedResults.filter((r) => r.testedUrl).length;
  const softErrorCount = testedResults.filter((r) => r.softError).length;
  const markdownWithCorrectType = testedResults.filter(
    (r) => r.classification === 'markdown-with-correct-type',
  ).length;
  const markdownWithWrongType = testedResults.filter(
    (r) => r.classification === 'markdown-with-wrong-type',
  ).length;
  const htmlOnly = testedResults.filter((r) => r.classification === 'html').length;
  const negotiationRate =
    testedResults.length > 0
      ? Math.round((markdownWithCorrectType / testedResults.length) * 100)
      : 0;
  const fetchErrors = testedResults.filter((r) => r.error).length;
  const bodyErrors = testedResults.filter((r) => r.bodyError).length;
  const rateLimited = testedResults.filter((r) => r.status === 429).length;

  const pageLabel = wasSampled ? 'sampled pages' : 'pages';
  const suffix =
    (fetchErrors > 0 ? `; ${fetchErrors} failed to fetch` : '') +
    (bodyErrors > 0 ? ` (${bodyErrors} with an unreadable body)` : '') +
    (rateLimited > 0 ? `; ${rateLimited} rate-limited (HTTP 429)` : '') +
    (softErrorCount > 0 ? `; ${softErrorCount} returned error pages` : '') +
    (normalizedCount > 0 ? `; ${normalizedCount} .md URLs normalized` : '');

  const details: Record<string, unknown> = {
    totalPages,
    testedPages: testedResults.length,
    skippedPages: skippedCount,
    normalizedMdUrls: normalizedCount,
    softErrorPages: softErrorCount,
    sampled: wasSampled,
    markdownWithCorrectType,
    markdownWithWrongType,
    htmlOnly,
    negotiationRate,
    fetchErrors,
    bodyErrors,
    rateLimited,
    pageResults: results,
    discoveryWarnings: warnings,
  };

  if (negotiationRate >= 90) {
    return {
      id,
      category,
      status: 'pass',
      message: `${markdownWithCorrectType}/${testedResults.length} ${pageLabel} support content negotiation (${negotiationRate}%)${suffix}`,
      details,
    };
  }

  if (markdownWithCorrectType > 0 || markdownWithWrongType > 0) {
    return {
      id,
      category,
      status: 'warn',
      message: `Content negotiation partially supported: ${markdownWithCorrectType} correct type, ${markdownWithWrongType} wrong type, ${htmlOnly} HTML only${suffix}`,
      details,
    };
  }

  // Only say the server ignores the header when at least one page actually
  // came back as HTML; if every request errored, nothing was observed.
  const allErrored = testedResults.length > 0 && fetchErrors === testedResults.length;
  return {
    id,
    category,
    status: 'fail',
    message: allErrored
      ? `No readable response to Accept: text/markdown (0/${testedResults.length} ${pageLabel} return markdown)${suffix}`
      : `Server ignores Accept: text/markdown header (0/${testedResults.length} ${pageLabel} return markdown)${suffix}`,
    details,
  };
}

registerCheck({
  id: 'content-negotiation',
  category: 'markdown-availability',
  description: 'Whether the server returns markdown when a request sends Accept: text/markdown',
  dependsOn: [],
  run: check,
});
