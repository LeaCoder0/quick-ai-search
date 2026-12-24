# quick-ai-search

A small CLI that queries **Google AI Mode** (`google.com/ai`) headlessly and prints the AI answer plus every cited source.

```
$ quick-ai-search latest war news
# latest war news

The global landscape is currently dominated by a major conflict involving the
United States, Israel, and Iran...

## Sources (12)

1. **Breaking News, World News and Video from Al Jazeera** — *Al Jazeera*
   https://www.aljazeera.com/
2. **Ukraine War | Latest News & Updates - BBC** — *BBC*
   https://www.bbc.com/news/war-in-ukraine
...
```

---

## Install

```bash
git clone https://github.com/LeaCoder0/quick-ai-search && cd quick-ai-search
npm install              # also runs `playwright install chromium` via postinstall
```

To make it callable from anywhere, symlink the wrapper into a directory on your `PATH`:

```bash
ln -sf "$PWD/bin/quick-ai-search" ~/.local/bin/quick-ai-search
```

(The wrapper resolves symlinks, so this works whether you call it directly, via the symlink, or through `npm link`.)

---

## Usage

```
quick-ai-search <query...>           Render Markdown to stdout (default)
quick-ai-search --json <query...>    Emit JSON
quick-ai-search --plain <query...>   Plain text + numbered sources
quick-ai-search --quiet <query...>   Print only the answer body, no sources
quick-ai-search --cdp[=<url>] <q>    Reuse an already-open Chrome CDP session (default)
quick-ai-search --no-cdp <q>         Disable CDP and launch local browser
quick-ai-search --debug-net <query>  Print redirect chain + key headers to stderr
quick-ai-search --timeout=<sec>      Override default 90s wall timeout
quick-ai-search --help, -h           Show usage
quick-ai-search --version, -v        Show version
```

Multi-word queries can be unquoted — every non-flag argument is joined with spaces:

```bash
quick-ai-search best laptop 2026
quick-ai-search "best laptop 2026"      # equivalent
```

### Output formats

- `--quiet` — just the AI answer body, nothing else. Good for piping into another tool.
- `--plain` — answer plus a numbered list of sources, no Markdown syntax.
- `--json` — full structured result. Schema:
  ```json
  {
    "query": "best laptop 2026",
    "finalUrl": "https://www.google.com/search?...",
    "answer": "...",
    "sources": [
      { "title": "...", "snippet": "...", "publisher": "...", "url": "https://..." }
    ]
  }
  ```
- (default) Markdown — answer plus `## Sources` section with publisher, snippet quote, and URL.

### Reuse trusted browser session (`--cdp`)

By default, the CLI now attaches to CDP at `http://127.0.0.1:9222`.
If you already have Chrome open via CDP, plain runs reuse it:

```bash
quick-ai-search "latest ai news"
quick-ai-search --cdp "latest ai news"
quick-ai-search --cdp=http://127.0.0.1:9222 "latest ai news"
```

This reuses the existing profile/session, which can avoid `/sorry/` blocks when a manual session is already trusted.
If nothing is listening on `:9222`, `quick-ai-search` will auto-launch Chrome on that port and continue.
If you want the old self-launched browser behavior, use `--no-cdp`.

### Examples

```bash
# Pipe URLs into another tool
quick-ai-search --json war latest update | jq -r '.sources[].url'

# Save to a file
quick-ai-search --plain "AI safety research 2026" > ai-safety.txt

# Get just the body and pass it to a summarizer
quick-ai-search --quiet "what is GPT" | some-summarizer

# Slow query — give it 3 minutes
quick-ai-search --timeout=180 "comprehensive review of quantum computing breakthroughs in 2025"

# Diagnose /sorry/ redirect behavior
quick-ai-search --debug-net --fresh --brave "latest ai news"

# Attach to externally launched Chrome (default localhost:9222)
quick-ai-search --debug-net "latest ai news"

# Force old local launch mode
quick-ai-search --no-cdp --debug-net "latest ai news"
```

---

## Exit codes

| Code | Meaning |
|------|---------|
| `0`  | Success — answer extracted and printed |
| `1`  | Runtime error (timeout reading the answer, DOM selector miss, network failure, etc.) |
| `2`  | Bad CLI arguments (missing query, unknown flag) |
| `3`  | Google bot detection blocked the request — we landed on `google.com/sorry/` |

If you regularly hit exit `3`, see [Bot detection](#bot-detection) below.

---

## How it works

1. **Launch headless Chromium** with `--headless=new` plus a set of args that disable common automation tells (`--disable-blink-features=AutomationControlled`, etc.).
2. **Spoof navigator fingerprints** before any page script runs (`addInitScript`):
   `navigator.webdriver`, `navigator.languages`, `navigator.plugins`, `window.chrome`,
   and the well-known `permissions.query('notifications')` mismatch.
3. **Navigate to `google.com/ai`** — Google internally redirects to AI Mode (`/search?udm=50&aep=11`).
4. **Submit the query** by typing into `textarea[placeholder="Ask anything"]` and pressing Enter.
5. **Wait for the answer to stabilize** — poll the answer container's text length until it stops growing for two consecutive ticks.
6. **Click "Show all"** to expand the source list (Google initially shows only the top 3).
7. **Extract**:
   - Answer body from `div[jsname="KFl8ub"]` (also has `jscontroller="Aoijq"`, classes `mZJni Dn7Fzd`).
   - Sources from whichever has more anchors:
     - sidebar `div[jscontroller="Oh6VO"]`, or
     - dialog `div[jscontroller="XktUkb"][role="dialog"]`.
   - For each unique `<a href="http*">`, walk up to a card-sized ancestor (text length 40–400 chars) and pull title / snippet / publisher.

The selectors above are Google internal markers and have proven stable across runs and across different query types. If Google reskins the UI they may break — see [Maintenance](#maintenance).

---

## Bot detection

Google flags headless browsers and serves a `/sorry/index` interstitial when it suspects automation. The CLI detects this and exits with code `3`.

**What the tool does to avoid the block:**

- `--headless=new` — Chrome's modern headless mode, which uses the same binary path as headed Chrome.
- Spoofs `navigator.webdriver`, `navigator.languages`, `navigator.plugins`, and `window.chrome`.
- Patches `navigator.permissions.query` to fix the headless-specific notification-permission mismatch.
- Sends a real Chrome 131 user-agent on Linux x86_64.
- Sets a consistent `Accept-Language` + `locale` + `timezoneId`.
- Uses a 1366×900 viewport (a common real desktop size).

**What it does *not* do:**

- No CAPTCHA solving.
- No proxy / IP rotation.
- No Canvas / WebGL / AudioContext fingerprint spoofing.
- No human-like input timing — `page.fill()` sets the whole value at once.
- No TLS/JA3 fingerprint masking (Playwright Chromium's TLS already matches real Chrome).

**Empirically:** ~60–80% success per request from a residential IP, degrading under repeated calls within a short window. If you get blocked, retry a few times; if it keeps blocking, switch networks or wait 10–30 minutes.

The project uses `puppeteer-extra-plugin-stealth` through `playwright-extra`. Proxy rotation is out of scope — the tool is for personal-scale querying, not scraping at volume.

---

## Project layout

```
quick-ai-search/
├── package.json          (playwright + tsx; postinstall installs chromium)
├── tsconfig.json         (ES2022 / NodeNext, strict)
├── .gitignore
├── bin/
│   └── quick-ai-search   (executable bash wrapper, follows symlinks)
└── src/
    └── index.ts          (CLI parser, browser orchestration, DOM extractor, renderers)
```

`bin/quick-ai-search` is the entry point — a small bash wrapper that resolves symlinks and `exec`s `node --import tsx/esm src/index.ts "$@"`. There is no build step; tsx runs the TypeScript directly.

---

## Maintenance

The DOM selectors are the most likely thing to break.

If extraction starts returning empty answers or zero sources:

1. **Capture the page state** — comment out `browser.close()` and add a screenshot:
   ```ts
   await page.screenshot({ path: "/tmp/qas-debug.png", fullPage: true });
   ```
2. **Find the new answer container** — search the DOM for a div containing the start of the AI answer:
   ```js
   $$("div").filter(d => d.innerText.startsWith("The conflict")).slice(0, 5)
   ```
3. **Look for stable attributes** — Google's classes (e.g. `mZJni Dn7Fzd`) churn often, but `jsname` / `jscontroller` values tend to be stable for months at a time. Update the selector in `src/index.ts` accordingly.
4. **Same drill for sources** — find the new `[role="dialog"]` or sidebar container after clicking "Show all".

---

## Dependencies

- **playwright** — runs headless Chromium and exposes the page automation API.
- **tsx** — runs the TypeScript source directly without a build step.
- **typescript / @types/node** — types only, dev dependencies.

---

## License

MIT. Not affiliated with Google. Automated access may be against its terms of service, so use it lightly and at your own risk.
