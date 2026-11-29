# CLI Reference

## Install

```bash
# Run without installing (recommended for getting started)
npx afdocs check https://docs.example.com

# Install globally
npm install -g afdocs

# Install as a project dev dependency
npm install -D afdocs
```

Requires Node.js 22 or later.

## Commands

### `afdocs check <url>`

Run agent-friendly documentation checks against a URL.

```bash
afdocs check https://docs.example.com
```

The URL can be a site root or a specific page. When pointing to a site root, `afdocs` discovers pages via `llms.txt` and sitemap, then samples a subset to check. When pointing to a specific page with `--sampling none`, it skips discovery and checks just that page.

## Options

Flags that take a number (`<n>`, `<ms>`, `<bytes>`, `<pct>`) accept whole numbers only. A value with a unit or a decimal, such as `500ms` or `2.5`, is rejected with an error that names the flag, and no checks run.

### Output

| Flag                    | Default | Description                                                                                                                                      |
| ----------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `-f, --format <format>` | `text`  | Output format: `text`, `json`, or `scorecard`                                                                                                    |
| `-v, --verbose`         |         | Show per-page details for checks with issues                                                                                                     |
| `--fixes`               |         | Show per-check fix suggestions for warn/fail checks (only needed for `text` format; the other two formats include fix suggestions automatically) |
| `--score`               |         | Include scoring data in JSON output (only usable with `json` output format)                                                                      |
| `-q, --quiet`           |         | Suppress progress output on stderr                                                                                                               |

While a run is in progress, each check writes a numbered progress line to stderr as it starts and completes, e.g. `[7/28] llms-txt-directive-html... done (47 tested, 3 fetch errors, 12s)`. The banner and progress lines go to stderr for every format, including `json`, so piped `json` or `scorecard` output on stdout stays parseable. Use `--quiet` to suppress it (e.g. in CI logs).

**Which format to use:**

- **`text`** is the default. Shows per-check pass/warn/fail/skip results. Add `--verbose` for per-page details and `--fixes` for fix suggestions. Useful when iterating on individual check fixes.
- **`scorecard`** includes the overall score, per-category scores, interaction diagnostics, and fix suggestions for every failing check. This is the best starting point for understanding your site's agent-friendliness.
- **`json`** produces machine-readable output for scripting and automation. Add `--score` to include scoring data and fix suggestions. Alongside the `results` array, the report includes a `checkDefinitions` map (each check's description and spec link, keyed by check ID) and a `categories` map (each category's display name, keyed by category ID), so dashboards built on the JSON can label checks without a hardcoded list. The report also records the `afdocsVersion` and `specVersion` that produced it, and with `--score`, `scoring.scoringVersion`. See [Label checks and categories](/reference/programmatic-api#label-checks-and-categories).

### Config file

| Flag              | Default | Description                                  |
| ----------------- | ------- | -------------------------------------------- |
| `--config <path>` |         | Path to a config file (skips auto-discovery) |

Without `--config`, the CLI looks for `agent-docs.config.yml` (or `.yaml`) starting from the current directory and walking up the tree. Config values serve as defaults; any CLI flags you pass override them.

```bash
# Auto-discover config (typical usage)
afdocs check --format scorecard

# Use an explicit config file
afdocs check --config agent-docs.local.yml --format scorecard
```

See [Config File](/reference/config-file) for the full config format.

### Check selection

| Flag                  | Default | Description                               |
| --------------------- | ------- | ----------------------------------------- |
| `-c, --checks <ids>`  | all     | Comma-separated list of check IDs to run  |
| `--skip-checks <ids>` |         | Comma-separated list of check IDs to skip |

```bash
# Run only llms.txt checks
afdocs check https://docs.example.com --checks llms-txt-exists,llms-txt-valid,llms-txt-size

# Run all checks except one
afdocs check https://docs.example.com --skip-checks markdown-content-parity
```

`--checks` is an include-list (only run these). `--skip-checks` is an exclude-list (run everything except these). Skipped checks appear in the report with `status: "skip"` and are excluded from scoring.

Some checks depend on others. If you include a check without its dependency, the dependent check will be skipped. See [Check dependencies](/checks/#check-dependencies) for the full list.

### Sampling

| Flag                    | Default  | Description                                                                  |
| ----------------------- | -------- | ---------------------------------------------------------------------------- |
| `--sampling <strategy>` | `random` | URL sampling strategy: `random`, `deterministic`, `curated`, or `none`       |
| `--max-links <n>`       | `50`     | Maximum number of pages to sample                                            |
| `--urls <urls>`         |          | Comma-separated page URLs for curated scoring (implies `--sampling curated`) |

**Sampling strategies:**

- **`random`**: Shuffle discovered URLs and take the first N. Fast and broad, but results vary between runs. Useful for spot-checking pages across a large corpus.
- **`deterministic`**: Sort discovered URLs alphabetically and pick an even spread. Produces the same sample on repeated runs as long as the URL set is stable. Useful for CI or when verifying a fix.
- **`curated`**: Use the pages listed in the config file's `pages` field or passed via `--urls` for page-level checks, without page-sample discovery. Useful for ongoing monitoring of representative pages or focused evaluation of specific sections.
- **`none`**: Skip page-sample discovery and use only the URL you pass on the command line for page-level checks.

Neither `curated` nor `none` disables a selected check's own index or link fetching. In particular, sitemap coverage runs independently of the page sample. `--max-links` does not truncate a curated list or cap total requests. See [Documentation at Scale](/documentation-at-scale) for choosing a predictable page-check workflow.

```bash
# Reproducible results
afdocs check https://docs.example.com --sampling deterministic

# Check a single page
afdocs check https://docs.example.com/api/auth --sampling none

# Test specific pages without a config file
afdocs check https://docs.example.com --urls https://docs.example.com/quickstart,https://docs.example.com/api/auth

# Sample fewer pages for a quicker run
afdocs check https://docs.example.com --max-links 10

# Sample more pages for better representation across a large corpus
afdocs check https://docs.example.com --max-links 100
```

### URL discovery

| Flag                           | Default     | Description                                                                                            |
| ------------------------------ | ----------- | ------------------------------------------------------------------------------------------------------ |
| `--doc-locale <code>`          | auto-detect | Preferred locale for URL discovery (e.g. `en`, `fr`, `ja`, `zh-Hans`)                                  |
| `--doc-version <version>`      | auto-detect | Preferred version for URL discovery (e.g. `v3`, `2.x`, `latest`)                                       |
| `--url-path-pattern <pattern>` | `clean`     | How llms.txt `.md` links map to page URLs: `clean`, `html`, or `md`                                    |
| `--network-context <class>`    | detected    | Where the scan runs from, reported with bot-protection findings: `developer-machine`, `ci`, or `cloud` |

When `afdocs` discovers pages from a sitemap or `llms.txt`, it automatically filters out duplicate locale and version variants so you get a representative sample of unique content.
Locale prefixes are detected the same way as in the [`llms-txt-coverage` check](/checks/observability#locale-handling), including sites whose default language is unprefixed and whose translations are a minority of URLs.

Sitemap walks stop after 20 sitemap fetch attempts or after completed sitemap
bodies total 50 MiB of decoded data, even when no URLs match the base path.
The byte limit is checked between responses, so the final body can exceed it.
These limits apply per walk, including coverage's docs-sitemap fallback, not
to the whole scan. When a limit prevents further fetching, discovery reports
partial results under `--verbose`; coverage includes `sitemapWarnings` in its
result details.

A discovery warning also identifies a path prefix that matches fewer than 1%
of examined same-site URLs. Check for a typo or use a broader base URL, for
example `afdocs check https://learn.microsoft.com/en-us --verbose` instead of
scoping discovery to `/en-us/docs`. The warning does not change your scope.

The resolution order for both flags is:

1. **Explicit flag** (`--doc-locale`, `--doc-version`) if provided
2. **Auto-detect** from the base URL path (e.g. `https://docs.example.com/fr/v3` detects `fr` and `v3`)
3. **Built-in fallback** when neither of the above yields a value: locale falls back to `en`; version prefers unversioned URLs, then `latest`/`stable`/`current`, then the highest semver. Pre-release channels (`dev`, `next`, `nightly`, `canary`) are ranked below stable versions

Use the flags when the base URL doesn't contain locale or version segments but the site organizes content by locale or version.

A locale preference also matches regional and script variants of the same language when the exact code is absent: `en` selects `en-us` pages and sitemaps, and `--doc-locale en-US` selects bare `en` ones. When several variants exist, the one with the most pages is used; sitemap indexes contribute the child sitemaps of every variant of that language so the choice is made over pages, not over sitemap counts.

```bash
# Prefer French locale during discovery
afdocs check https://docs.example.com --doc-locale fr

# Prefer a specific version
afdocs check https://docs.example.com --doc-version v3

# Both together
afdocs check https://docs.example.com --doc-locale ja --doc-version 2.x
```

When llms.txt links end in `.md`, `afdocs` derives each page's canonical URL from the link. The default (`clean`) strips the extension (`/guide.md` → `/guide`), which matches sites with extensionless URLs. If your site serves real filenames, that derived URL may 404 or redirect and skew results. Use `--url-path-pattern` to match your site's URL structure:

```bash
# Site serves .html pages: /guide.md → /guide.html
afdocs check https://docs.example.com --url-path-pattern html

# Site serves markdown files directly: /guide.md stays /guide.md
afdocs check https://docs.example.com --url-path-pattern md
```

When a sampled page derived from a `.md` link returns 404, afdocs drops it from the sample and reports the skipped URLs as a discovery warning under `--verbose`. A few skipped URLs usually means the site links to markdown-only files (a markdown sitemap, for example) and needs no action. If most of the sample is skipped, the derived URLs do not match how the site serves pages, and this flag is the fix.

The same option is available in `agent-docs.config.yml` as `options.urlPathPattern`.

### Request behavior

| Flag                       | Default | Description                                                                          |
| -------------------------- | ------- | ------------------------------------------------------------------------------------ |
| `--max-concurrency <n>`    | `3`     | Maximum concurrent HTTP requests                                                     |
| `--request-delay <ms>`     | `200`   | Delay between requests in milliseconds                                               |
| `--request-timeout <ms>`   | `15000` | Timeout for individual HTTP requests in milliseconds                                 |
| `--canonical-origin <url>` |         | The production base URL (origin, or origin plus a path prefix) your content links to |

AFDocs enforces delays between requests and caps concurrent connections to avoid overloading your server. Adjust these if you need gentler or faster runs:

```bash
# Slower, gentler (for rate-limited servers)
afdocs check https://docs.example.com --request-delay 500 --max-concurrency 1

# Faster (for your own infrastructure)
afdocs check https://docs.example.com --request-delay 50 --max-concurrency 10
```

Use `--request-timeout` when a slow server needs longer than the 15-second default to start or continue a response. A response that sends nothing for this long counts as stalled, so a very low value makes healthy pages look stalled.

Use `--canonical-origin` when your site's URLs in `sitemap.xml` and `llms.txt` don't match the base URL you're testing, such as preview deployments or localhost. It accepts either a bare origin or an origin plus a path prefix:

- **Origin only** — rewrites every URL on that host, regardless of path.
- **Origin plus a path prefix** — rewrites only URLs under that prefix, remapping them to the base URL you pass to `check` (the prefixes need not match).

Avoid a canonical base that is a path-prefix of the target base itself (for example, previews served under the production docs path): URLs in fetched content that already point at the target would be rewritten again. AFDocs prints a warning when it detects this overlap.

```bash
# Origin only: rewrite all example.com URLs to the preview host
afdocs check https://preview-xyz-example.app/docs --canonical-origin https://example.com

# Path prefix: production docs live under /docs, but your preview serves them under /preview
afdocs check http://localhost:3000/preview --canonical-origin https://example.com/docs
```

### llms.txt selection

| Flag                   | Default | Description                                                              |
| ---------------------- | ------- | ------------------------------------------------------------------------ |
| `--llms-txt-url <url>` |         | Explicit llms.txt URL to use as canonical (bypasses discovery heuristic) |

By default, `afdocs` discovers llms.txt at three candidate locations: `{baseUrl}/llms.txt`, `{origin}/llms.txt`, and `{origin}/docs/llms.txt`. When more than one of these returns a file, the most-specific one — the one whose directory is the longest prefix of the URL you passed — is used as canonical. Downstream checks (size, validity, link sampling) all operate on the canonical file.

For most sites this heuristic does the right thing. Use `--llms-txt-url` to override it when:

- The canonical llms.txt lives at a non-standard path (e.g. `/docs/v3/llms.txt`)
- A monorepo serves multiple docs surfaces at one origin and you want to score one specifically
- You want to verify a specific file before publishing

```bash
# Score a docs section explicitly, ignoring an apex /llms.txt
afdocs check https://example.com/docs --llms-txt-url https://example.com/docs/llms.txt
```

When the override is set, `llms-txt-exists` probes only that URL and reports failure if it isn't reachable. The cross-host redirect fallback is skipped.

### Size thresholds

| Flag                   | Default  | Description                            |
| ---------------------- | -------- | -------------------------------------- |
| `--pass-threshold <n>` | `50000`  | Page size pass threshold in characters |
| `--fail-threshold <n>` | `100000` | Page size fail threshold in characters |

These thresholds apply to `page-size-html`, `page-size-markdown`, and `tabbed-content-serialization`. Pages under the pass threshold pass; pages between the two thresholds warn; pages over the fail threshold fail.

The defaults (50K pass, 100K fail) reflect observed agent truncation limits. You generally don't need to change these unless you have specific knowledge of your users' agent platforms.

### Transfer size thresholds

| Flag                                | Default    | Description                                        |
| ----------------------------------- | ---------- | -------------------------------------------------- |
| `--transfer-pass-threshold <bytes>` | `1000000`  | Served (decoded) HTML size pass threshold in bytes |
| `--transfer-fail-threshold <bytes>` | `10000000` | Served (decoded) HTML size fail threshold in bytes |

These thresholds apply to `page-size-transfer`, which measures the decoded byte size of the HTML document as served rather than its post-conversion character count. The 10MB fail default is anchored to Claude Code's documented fetch buffer; the 1MB warn default is the spec's conservative line for pages whose bytes are mostly serialized framework payload. Byte-level caps on other platforms are less documented than character limits, so adjust these if you know your users' tools.

### Embedded data thresholds

| Flag                          | Default | Description                                                                           |
| ----------------------------- | ------- | ------------------------------------------------------------------------------------- |
| `--bulk-table-rows <n>`       | `20`    | Data rows at or above which a uniform table counts as bulk                            |
| `--bulk-blob-chars <n>`       | `2000`  | Characters at or above which a JSON blob or base64 run counts as bulk                 |
| `--bulk-dominant-share <pct>` | `50`    | Bulk share of the converted content (0-100) at which bulk is the dominant contributor |

These control what `embedded-data-serialization` counts as machine-generated bulk data and when that data is blamed for a page's size. The verdict itself is coupled to the size thresholds above: the check only warns or fails on a page that `page-size-html` already put in its warn or fail band. Hand-written tables rarely reach twenty rows, so the row default separates authored tables from generated matrices and catalogs; raise it if your reference pages legitimately carry long authored tables.

### Coverage thresholds

| Flag                               | Default | Description                                                   |
| ---------------------------------- | ------- | ------------------------------------------------------------- |
| `--coverage-pass-threshold <n>`    | `95`    | Minimum coverage % to pass (higher = stricter)                |
| `--coverage-warn-threshold <n>`    | `80`    | Minimum coverage % to avoid failure (higher = stricter)       |
| `--coverage-exclusions <patterns>` |         | Comma-separated glob patterns to exclude from the denominator |

These control the `llms-txt-coverage` check, which compares `llms.txt` page URLs against the sitemap. Set both thresholds to `0` to make the check informational: it still reports coverage percentage and missing pages, but doesn't warn or fail.

Use exclusion patterns with glob syntax (`**` matches across path segments, `*` matches within one) to remove matching sitemap URLs from the denominator before calculating coverage. Exclude content like API reference pages or changelog archives that you omit intentionally from llms.txt:

```bash
afdocs check https://example.com --coverage-exclusions "/docs/reference/**,/docs/changelog/**"
```

### Parity thresholds

| Flag                              | Default | Description                                                               |
| --------------------------------- | ------- | ------------------------------------------------------------------------- |
| `--parity-pass-threshold <n>`     | `5`     | Maximum missing % to pass (lower = stricter)                              |
| `--parity-warn-threshold <n>`     | `20`    | Maximum missing % to avoid failure (lower = stricter)                     |
| `--parity-exclusions <selectors>` |         | Comma-separated CSS selectors to strip from HTML before parity comparison |

These control the `markdown-content-parity` check, which compares HTML content against markdown to detect drift. Set both thresholds to `0` to make the check informational: it still reports the missing percentage, but doesn't warn or fail. This is useful for sites that intentionally serve different content to different audiences.

The check also has built-in support for the `data-markdown-ignore` HTML attribute. Elements with this attribute are stripped from the HTML before comparison, so human-only content doesn't count as "missing" from markdown.

Use `--parity-exclusions` for platform-specific conventions beyond `data-markdown-ignore`:

```bash
# Strip elements with a custom class or data attribute
afdocs check https://example.com --parity-exclusions ".human-only-content,[data-audience='humans']"
```

## Exit codes

| Code | Meaning                                                         |
| ---- | --------------------------------------------------------------- |
| `0`  | All checks passed or warned                                     |
| `1`  | One or more checks failed, or the run could not start or finish |

This makes AFDocs usable in CI pipelines and shell scripts. A warning does not cause a non-zero exit.

Exit code `1` also covers problems with the run itself: an invalid flag or config value, a missing URL, or a config file that cannot be read. In those cases AFDocs prints a line starting with `Error:` to stderr and produces no report, which is how a script can tell a broken invocation from failing docs. See [CI Integration](/ci-integration) for full setup.

## Global flags

| Flag        | Description              |
| ----------- | ------------------------ |
| `--version` | Print the version number |
| `--help`    | Print help information   |
