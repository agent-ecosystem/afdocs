import { registerCheck } from '../registry.js';
import { discoverAndSamplePages } from '../../helpers/get-page-urls.js';
import { isCrossHostRedirect } from '../../helpers/to-md-urls.js';
import type { CheckContext, CheckResult, HttpResponse } from '../../types.js';

interface RedirectResult {
  url: string;
  status: number | null;
  classification: 'no-redirect' | 'same-host' | 'cross-host' | 'js-redirect' | 'fetch-error';
  redirectTarget?: string;
  /** Number of HTTP redirect hops followed before the chain ended. */
  hops?: number;
  error?: string;
}

const JS_REDIRECT_PATTERNS =
  /(?:window|document)\.location\s*=(?!=)|location\.href\s*=(?!=)|location\.(?:replace|assign)\s*\(|<meta[^>]+http-equiv\s*=\s*["']?refresh["']?/i;

/** Strip <pre> and <code> block contents so code examples don't trigger false positives. */
const CODE_BLOCK_RE = /<(pre|code)\b[^>]*>[\s\S]*?<\/\1>/gi;

/** Same limit as fetch's own redirect following (WHATWG fetch, undici). */
const MAX_REDIRECT_HOPS = 20;

async function hasJsRedirect(response: HttpResponse): Promise<boolean> {
  try {
    const body = await response.text();
    const sample = body.slice(0, 10_000).replace(CODE_BLOCK_RE, '');
    return JS_REDIRECT_PATTERNS.test(sample);
  } catch {
    // ignore body read errors
    return false;
  }
}

async function check(ctx: CheckContext): Promise<CheckResult> {
  const id = 'redirect-behavior';
  const category = 'url-stability';

  const { urls: pageUrls, totalPages, sampled, warnings } = await discoverAndSamplePages(ctx);

  const results: RedirectResult[] = [];
  const concurrency = ctx.options.maxConcurrency;

  for (let i = 0; i < pageUrls.length; i += concurrency) {
    const batch = pageUrls.slice(i, i + concurrency);
    const batchResults = await Promise.all(
      batch.map(async (url): Promise<RedirectResult> => {
        try {
          // Use manual redirect to inspect the first response
          const response = await ctx.http.fetch(url, { redirect: 'manual' });
          const status = response.status;

          // Not a redirect
          if (status < 300 || status >= 400) {
            // Check for JS-based redirects in the body
            if (await hasJsRedirect(response)) {
              return { url, status, classification: 'js-redirect' };
            }
            return { url, status, classification: 'no-redirect' };
          }

          // HTTP redirect — classify as same-host or cross-host
          const location = response.headers.get('location');
          if (!location) {
            return { url, status, classification: 'no-redirect' };
          }

          const resolvedTarget = new URL(location, url).toString();

          if (isCrossHostRedirect(url, resolvedTarget)) {
            return { url, status, classification: 'cross-host', redirectTarget: resolvedTarget };
          }

          // Follow the rest of a same-host chain: a later hop can leave the
          // host, loop back on itself, or land on a JavaScript redirect.
          const seen = new Set([url, resolvedTarget]);
          let target = resolvedTarget;
          for (let hops = 1; ; hops++) {
            let next: HttpResponse;
            try {
              next = await ctx.http.fetch(target, { redirect: 'manual' });
            } catch {
              // The first hop was classified; a failed later hop is not a
              // redirect finding.
              return { url, status, classification: 'same-host', redirectTarget: target, hops };
            }
            const nextLocation =
              next.status >= 300 && next.status < 400 ? next.headers.get('location') : null;
            if (!nextLocation) {
              const classification = (await hasJsRedirect(next)) ? 'js-redirect' : 'same-host';
              return { url, status, classification, redirectTarget: target, hops };
            }
            const nextTarget = new URL(nextLocation, target).toString();
            if (isCrossHostRedirect(url, nextTarget)) {
              return {
                url,
                status,
                classification: 'cross-host',
                redirectTarget: nextTarget,
                hops: hops + 1,
              };
            }
            if (seen.has(nextTarget) || hops + 1 > MAX_REDIRECT_HOPS) {
              // No fetch, agent or otherwise, reaches content at the end of
              // this chain.
              return {
                url,
                status: null,
                classification: 'fetch-error',
                redirectTarget: nextTarget,
                hops: hops + 1,
                error: seen.has(nextTarget)
                  ? `Redirect loop: ${nextTarget} was already visited`
                  : `More than ${MAX_REDIRECT_HOPS} redirects`,
              };
            }
            seen.add(nextTarget);
            target = nextTarget;
          }
        } catch (err) {
          return {
            url,
            status: null,
            classification: 'fetch-error',
            error: err instanceof Error ? err.message : String(err),
          };
        }
      }),
    );
    results.push(...batchResults);
  }

  const tested = results.filter((r) => r.classification !== 'fetch-error');
  const fetchErrors = results.filter((r) => r.classification === 'fetch-error').length;
  const noRedirects = results.filter((r) => r.classification === 'no-redirect');
  const sameHost = results.filter((r) => r.classification === 'same-host');
  const crossHost = results.filter((r) => r.classification === 'cross-host');
  const jsRedirects = results.filter((r) => r.classification === 'js-redirect');

  if (tested.length === 0) {
    return {
      id,
      category,
      status: 'fail',
      message: `Could not test any URLs${fetchErrors > 0 ? `; ${fetchErrors} failed to fetch` : ''}`,
      details: {
        totalPages,
        testedPages: results.length,
        sampled,
        fetchErrors,
        pageResults: results,
        discoveryWarnings: warnings,
      },
    };
  }

  // Determine status: js-redirect → fail, cross-host → warn, otherwise pass
  let status: 'pass' | 'warn' | 'fail';
  if (jsRedirects.length > 0) {
    status = 'fail';
  } else if (crossHost.length > 0) {
    status = 'warn';
  } else {
    status = 'pass';
  }

  const pageLabel = sampled ? 'sampled pages' : 'pages';
  const suffix = fetchErrors > 0 ? `; ${fetchErrors} failed to fetch` : '';

  let message: string;
  if (status === 'pass') {
    const redirectCount = sameHost.length;
    if (redirectCount === 0) {
      message = `No redirects detected across ${tested.length} ${pageLabel}${suffix}`;
    } else {
      message = `All ${redirectCount} redirect(s) across ${tested.length} ${pageLabel} are same-host HTTP redirects${suffix}`;
    }
  } else if (status === 'warn') {
    message = `${crossHost.length} of ${tested.length} ${pageLabel} use cross-host redirects${suffix}`;
  } else {
    const parts: string[] = [];
    if (jsRedirects.length > 0) {
      parts.push(`${jsRedirects.length} JavaScript redirect(s)`);
    }
    if (crossHost.length > 0) {
      parts.push(`${crossHost.length} cross-host redirect(s)`);
    }
    message = `${parts.join(' and ')} detected across ${tested.length} ${pageLabel}${suffix}`;
  }

  return {
    id,
    category,
    status,
    message,
    details: {
      totalPages,
      testedPages: tested.length,
      sampled,
      noRedirectCount: noRedirects.length,
      sameHostCount: sameHost.length,
      crossHostCount: crossHost.length,
      jsRedirectCount: jsRedirects.length,
      fetchErrors,
      pageResults: results,
      discoveryWarnings: warnings,
    },
  };
}

registerCheck({
  id: 'redirect-behavior',
  category: 'url-stability',
  description: 'Whether redirects use standard HTTP redirects and stay on the same host',
  dependsOn: [],
  run: check,
});
