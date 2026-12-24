import { chromium } from "playwright-extra";
import StealthPlugin from "puppeteer-extra-plugin-stealth";
import type { BrowserContext, Page } from "playwright";
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

chromium.use(StealthPlugin());

interface Source {
  title: string;
  snippet: string;
  publisher: string;
  url: string;
}

interface SearchResult {
  query: string;
  finalUrl: string;
  answer: string;
  sources: Source[];
}

interface UiProbe {
  hasAskInput: boolean;
  askSelector: string | null;
  hasAnswer: boolean;
  hasActionBar: boolean;
  isUnavailable: boolean;
  isSorry: boolean;
}

const VERSION = "0.2.0";
const PROFILE_DIR = join(homedir(), ".cache", "quick-ai-search", "profile");
const BRAVE_PATH = "/usr/bin/brave-browser";
const DEFAULT_CDP_ENDPOINT = "http://127.0.0.1:9222";
const CDP_PROFILE_DIR = join(homedir(), ".cache", "quick-ai-search", "cdp-profile");
const ASK_SELECTORS = [
  'textarea[placeholder="Ask anything"]',
  'textarea[aria-label*="Ask" i]',
  "textarea[name=\"q\"]",
  'div[role="textbox"][contenteditable="true"]',
];
const RESULT_ACTION_SELECTORS = [
  'button[aria-label="Copy text"]',
  'button[aria-label="Share"]',
  'button[aria-label="Good response"]',
  'button[aria-label="Bad response"]',
];

const HELP = `quick-ai-search v${VERSION} — Query Google AI Mode headlessly.

Usage:
  quick-ai-search <query...>          Render Markdown to stdout
  quick-ai-search --json <query...>   Emit JSON
  quick-ai-search --quiet <query...>  Print only the answer text
  quick-ai-search --plain <query...>  Plain text (answer + numbered sources)
  quick-ai-search --timeout=<sec>     Override default 90s wall timeout
  quick-ai-search --fresh             Wipe persistent profile before running
  quick-ai-search --headed            Run with visible window (parked off-screen);
                                      best escape hatch when headless is blocked
  quick-ai-search --brave             Use Brave instead of bundled Chromium
                                      (forces Linux-consistent headers + disables GPC)
  quick-ai-search --cdp[=<url>]       Attach to an already-open Chrome via CDP
                                      (default behavior; default endpoint: ${DEFAULT_CDP_ENDPOINT})
  quick-ai-search --no-cdp            Disable CDP attach and launch local browser
  quick-ai-search --continue <q>      Send <q> as a follow-up into the existing
                                      google.com/search... tab (same session) and
                                      print the latest answer. Requires an already-
                                      running CDP browser already on a /search page
                                      with the "Ask anything" input visible.
  quick-ai-search --source <query>    Also fetch and show cited sources. Disabled
                                      by default — only the answer is fetched.
  quick-ai-search --debug-net         Print Google navigation chain + key headers
                                      to stderr for anti-block debugging
  quick-ai-search --help, -h          Show this help
  quick-ai-search --version, -v       Show version

Notes:
  • Multi-word queries can be passed unquoted: \`quick-ai-search war latest update\`
  • Default behavior: attach to CDP at ${DEFAULT_CDP_ENDPOINT}.
  • If ${DEFAULT_CDP_ENDPOINT} is not up, quick-ai-search auto-launches Chrome and continues.
  • Use --no-cdp to force bundled Chromium/Brave local launch mode.
  • Local launch profile path: ${PROFILE_DIR}.
  • Stealth fingerprints + persistent cookies dramatically cut Google's bot block.
  • Exit codes: 0 success · 1 runtime error · 2 bad arguments · 3 bot-detection block.

Examples:
  quick-ai-search "best laptop 2026"
  quick-ai-search --no-cdp "best laptop 2026"
  quick-ai-search --json war latest update | jq '.sources[].url'
  quick-ai-search --quiet what is GPT
  quick-ai-search --cdp --debug-net latest ai news
`;

interface CliArgs {
  query: string;
  format: "markdown" | "json" | "quiet" | "plain";
  timeoutMs: number;
  fresh: boolean;
  headed: boolean;
  brave: boolean;
  debugNet: boolean;
  cdpEndpoint: string | null;
  continueSession: boolean;
  showSources: boolean;
  showHelp: boolean;
  showVersion: boolean;
}

function parseArgs(argv: string[]): CliArgs {
  const out: CliArgs = {
    query: "",
    format: "markdown",
    timeoutMs: 90_000,
    fresh: false,
    headed: false,
    brave: false,
    debugNet: false,
    cdpEndpoint: DEFAULT_CDP_ENDPOINT,
    continueSession: false,
    showSources: false,
    showHelp: false,
    showVersion: false,
  };
  const positional: string[] = [];
  for (const a of argv) {
    if (a === "--help" || a === "-h") out.showHelp = true;
    else if (a === "--version" || a === "-v") out.showVersion = true;
    else if (a === "--json") out.format = "json";
    else if (a === "--quiet" || a === "-q") out.format = "quiet";
    else if (a === "--plain") out.format = "plain";
    else if (a === "--fresh") out.fresh = true;
    else if (a === "--headed") out.headed = true;
    else if (a === "--brave") out.brave = true;
    else if (a === "--debug-net") out.debugNet = true;
    else if (a === "--cdp") out.cdpEndpoint = DEFAULT_CDP_ENDPOINT;
    else if (a === "--no-cdp") out.cdpEndpoint = null;
    else if (a.startsWith("--cdp=")) out.cdpEndpoint = a.slice(6) || DEFAULT_CDP_ENDPOINT;
    else if (a === "--continue") out.continueSession = true;
    else if (a === "--source" || a === "--sources") out.showSources = true;
    else if (a.startsWith("--timeout=")) out.timeoutMs = Math.max(10, parseInt(a.slice(10), 10) || 90) * 1000;
    else if (a.startsWith("--")) throw new Error(`Unknown flag: ${a}`);
    else positional.push(a);
  }
  out.query = positional.join(" ").trim();
  return out;
}

function jitter(min: number, max: number): number {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

async function isCdpUp(endpoint: string, timeoutMs = 1500): Promise<boolean> {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const url = new URL(endpoint);
    const res = await fetch(`${url.origin}/json/version`, { signal: ctl.signal });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(t);
  }
}

async function getCdpVersion(endpoint: string, timeoutMs = 2000): Promise<Record<string, string> | null> {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const url = new URL(endpoint);
    const res = await fetch(`${url.origin}/json/version`, { signal: ctl.signal });
    if (!res.ok) return null;
    return (await res.json()) as Record<string, string>;
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
}

async function terminateDefaultCdpPort(): Promise<void> {
  await new Promise<void>((resolve) => {
    const p = spawn("bash", ["-lc", "fuser -k 9222/tcp >/dev/null 2>&1 || true"], {
      stdio: "ignore",
    });
    p.on("exit", () => resolve());
    p.on("error", () => resolve());
  });
}

async function ensureDefaultCdpRunning(debugNet: boolean): Promise<void> {
  const dlog = (msg: string) => {
    if (debugNet) process.stderr.write(`[debug-net] ${msg}\n`);
  };
  const existing = await getCdpVersion(DEFAULT_CDP_ENDPOINT);
  if (existing) {
    const ua = existing["User-Agent"] || "";
    if (!ua.includes("HeadlessChrome")) return;
    dlog("cdp endpoint is headless; restarting as visible Chrome");
    await terminateDefaultCdpPort();
    const startedAt = Date.now();
    while (Date.now() - startedAt < 5000) {
      if (!(await isCdpUp(DEFAULT_CDP_ENDPOINT, 800))) break;
      await new Promise((r) => setTimeout(r, 250));
    }
  }

  mkdirSync(CDP_PROFILE_DIR, { recursive: true });
  const chromePath = chromium.executablePath();
  const args = [
    `--user-data-dir=${CDP_PROFILE_DIR}`,
    "--remote-debugging-port=9222",
    "--no-sandbox",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-popup-blocking",
    "about:blank",
  ];

  dlog(`cdp endpoint down; launching chrome: ${chromePath}`);
  const child = spawn(chromePath, args, {
    detached: true,
    stdio: "ignore",
  });
  child.unref();

  const startedAt = Date.now();
  while (Date.now() - startedAt < 20_000) {
    if (await isCdpUp(DEFAULT_CDP_ENDPOINT, 1000)) {
      dlog("cdp auto-launch ready");
      return;
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error(`CDP endpoint ${DEFAULT_CDP_ENDPOINT} did not become ready after auto-launch.`);
}

async function dismissConsent(page: Page): Promise<void> {
  // Google's consent banner shows on first run before the profile catches the SOCS cookie.
  const labels = ["Accept all", "I agree", "Agree to all", "Accept"];
  for (const label of labels) {
    const btn = page.locator(`button:has-text("${label}"), [role="button"]:has-text("${label}")`).first();
    try {
      if (await btn.isVisible({ timeout: 800 })) {
        await btn.click({ timeout: 2_000 });
        await page.waitForTimeout(jitter(600, 1100));
        return;
      }
    } catch {
      // selector didn't resolve fast enough — fine, banner probably absent
    }
  }
}

async function waitForAiUiPattern(page: Page, timeoutMs: number): Promise<UiProbe> {
  const end = Date.now() + timeoutMs;
  let last: UiProbe = {
    hasAskInput: false,
    askSelector: null,
    hasAnswer: false,
    hasActionBar: false,
    isUnavailable: false,
    isSorry: false,
  };
  while (Date.now() < end) {
    last = (await page.evaluate(`
      (function () {
        function visible(el) {
          if (!el) return false;
          var r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        }
        function firstVisible(sel) {
          // AI Mode result pages can render duplicate textareas where only one is
          // actually laid out (0x0 vs the real input) — querySelector picks the
          // hidden one. Walk all matches and return the first visible match.
          var nodes = document.querySelectorAll(sel);
          for (var i = 0; i < nodes.length; i++) if (visible(nodes[i])) return nodes[i];
          return null;
        }
        var askSelectors = [
          'textarea[placeholder="Ask anything"]',
          'textarea[aria-label*="Ask" i]',
          'textarea[name="q"]',
          'div[role="textbox"][contenteditable="true"]'
        ];
        // Clear any previous tag so a stale element doesn't keep the marker.
        var stale = document.querySelectorAll('[data-qas-ask="1"]');
        for (var s = 0; s < stale.length; s++) stale[s].removeAttribute("data-qas-ask");
        var askEl = null;
        for (var i = 0; i < askSelectors.length; i++) {
          var found = firstVisible(askSelectors[i]);
          if (found) { askEl = found; break; }
        }
        if (askEl) askEl.setAttribute("data-qas-ask", "1");
        var hasAnswer = !!document.querySelector('div[jsname="KFl8ub"]');
        var hasActionBar = !!document.querySelector('button[aria-label="Copy text"]')
                        && !!document.querySelector('button[aria-label="Share"]')
                        && !!document.querySelector('button[aria-label="Good response"]')
                        && !!document.querySelector('button[aria-label="Bad response"]');
        var bodyText = (document.body && document.body.innerText ? document.body.innerText : "").toLowerCase();
        var isUnavailable = bodyText.indexOf("ai mode is not currently available on your device or account") >= 0;
        var isSorry = location.href.indexOf("/sorry/") >= 0 || bodyText.indexOf("unusual traffic") >= 0;
        return {
          hasAskInput: !!askEl,
          askSelector: askEl ? '[data-qas-ask="1"]' : null,
          hasAnswer: hasAnswer,
          hasActionBar: hasActionBar,
          isUnavailable: isUnavailable,
          isSorry: isSorry
        };
      })()
    `)) as UiProbe;
    if (last.isSorry || last.isUnavailable || last.hasAskInput || last.hasAnswer || last.hasActionBar) return last;
    await page.waitForTimeout(350);
  }
  return last;
}

async function searchGoogleAIContinue(
  query: string,
  timeoutMs: number,
  debugNet: boolean,
  cdpEndpoint: string,
  showSources: boolean
): Promise<SearchResult> {
  const dlog = (msg: string) => {
    if (debugNet) process.stderr.write(`[debug-net] ${msg}\n`);
  };

  // --continue must NOT auto-launch — it requires an existing trusted session.
  if (!(await isCdpUp(cdpEndpoint))) {
    const err: Error & { code?: string } = new Error(
      `--continue requires an already-running browser at ${cdpEndpoint}, but nothing is listening there.`
    );
    err.code = "BAD_ARGS";
    throw err;
  }

  const browser = await chromium.connectOverCDP(cdpEndpoint);
  const ctx = browser.contexts()[0];
  if (!ctx) {
    const err: Error & { code?: string } = new Error(`No browser context found via CDP endpoint: ${cdpEndpoint}`);
    err.code = "BAD_ARGS";
    throw err;
  }

  // Pick the most recent google.com/search... tab.
  const candidates = ctx.pages().filter((p) => /^https:\/\/(www\.)?google\.com\/search/.test(p.url()));
  if (candidates.length === 0) {
    const err: Error & { code?: string } = new Error(
      "--continue: no open google.com/search... tab found in the existing browser session."
    );
    err.code = "BAD_ARGS";
    throw err;
  }
  const page = candidates[candidates.length - 1];
  dlog(`continue: target page=${page.url()}`);

  // Fast UI probe — fail clearly if the follow-up input isn't there.
  const probe = await waitForAiUiPattern(page, 3_000);
  if (probe.isSorry) {
    const err: Error & { code?: string } = new Error(
      "--continue: the existing /search tab is on /sorry/ (bot block). Open a fresh AI Mode result before retrying."
    );
    err.code = "BOT_BLOCK";
    throw err;
  }
  if (!probe.hasAskInput) {
    const err: Error & { code?: string } = new Error(
      "--continue: existing /search tab does not show an 'Ask anything' input — not in AI Mode result state."
    );
    err.code = "BAD_ARGS";
    throw err;
  }
  const SEL = probe.askSelector || 'textarea[placeholder="Ask anything"]';

  // Snapshot before submit so we can detect when a new answer renders.
  const before = (await page.evaluate(`
    (function () {
      var els = document.querySelectorAll('div[jsname="KFl8ub"]');
      var last = els[els.length - 1];
      return {
        count: els.length,
        lastText: last ? (last.innerText || "") : "",
        url: location.href
      };
    })()
  `)) as { count: number; lastText: string; url: string };
  dlog(`continue: before count=${before.count} textLen=${before.lastText.length}`);

  await page.fill(SEL, query);
  await page.keyboard.press("Enter");

  const deadline = Date.now() + timeoutMs;

  // Wait for a *new* answer surface: either a new container, a URL change, or
  // the existing last container's text being replaced.
  let detected = false;
  while (Date.now() < deadline) {
    const now = (await page.evaluate(`
      (function () {
        var els = document.querySelectorAll('div[jsname="KFl8ub"]');
        var last = els[els.length - 1];
        return {
          count: els.length,
          lastText: last ? (last.innerText || "") : "",
          url: location.href,
          isSorry: location.href.indexOf("/sorry/") >= 0
        };
      })()
    `)) as { count: number; lastText: string; url: string; isSorry: boolean };
    if (now.isSorry) {
      const err: Error & { code?: string } = new Error(
        "Google bot-detection blocked the follow-up request (landed on /sorry/)."
      );
      err.code = "BOT_BLOCK";
      throw err;
    }
    const newAnswer =
      now.count > before.count ||
      now.url !== before.url ||
      (now.lastText.length > 0 && now.lastText !== before.lastText);
    if (newAnswer) {
      detected = true;
      break;
    }
    await page.waitForTimeout(400);
  }
  if (!detected) {
    throw new Error("Submitted follow-up query but no new answer appeared before timeout.");
  }

  // Poll until the *last* answer block's length is stable for two ticks.
  let lastLen = 0;
  let stable = 0;
  for (let i = 0; i < 40; i++) {
    if (Date.now() > deadline) break;
    await page.waitForTimeout(1500);
    const len = (await page.evaluate(`
      (function () {
        var els = document.querySelectorAll('div[jsname="KFl8ub"]');
        var el = els[els.length - 1];
        return el ? el.innerText.length : 0;
      })()
    `)) as number;
    if (len === lastLen && len > 200) stable++; else stable = 0;
    lastLen = len;
    if (stable >= 2) break;
  }

  if (showSources) {
    // Reveal full source list before extraction.
    await page.evaluate(`
      (function () {
        var btns = document.querySelectorAll('button, [role="button"], a');
        for (var i = 0; i < btns.length; i++) {
          var label = (btns[i].innerText || btns[i].getAttribute("aria-label") || "").trim().toLowerCase();
          if (label === "show all" || label.indexOf("show all") === 0) { btns[i].click(); return; }
        }
      })()
    `);
    await page.waitForTimeout(2500);
  }

  const data = (await page.evaluate(`
    (function (includeSources) {
      function clean(t) { return (t || "").replace(/\\u00a0/g, " ").trim(); }
      function text(el) { return el ? clean(el.innerText) : ""; }

      // Pick the *last* answer container — the most recent reply in this thread.
      var primary = document.querySelectorAll('div[jsname="KFl8ub"]');
      var answerEl = primary.length ? primary[primary.length - 1] : null;
      if (!answerEl) {
        var nested = document.querySelectorAll('div[jscontroller="Aoijq"] div[jsname="KFl8ub"]');
        answerEl = nested.length ? nested[nested.length - 1] : null;
      }
      if (!answerEl) {
        var ctl = document.querySelectorAll('div[jscontroller="Aoijq"]');
        answerEl = ctl.length ? ctl[ctl.length - 1] : null;
      }

      var sources = [];
      if (includeSources) {
        var sidebar = document.querySelector('div[jscontroller="Oh6VO"]');
        var dialog  = document.querySelector('div[jscontroller="XktUkb"][role="dialog"]')
                    || document.querySelector('[role="dialog"]');
        var sN = sidebar ? sidebar.querySelectorAll('a[href^="http"]').length : 0;
        var dN = dialog  ? dialog.querySelectorAll('a[href^="http"]').length  : 0;
        var root = dN >= sN ? dialog : sidebar;

        if (root) {
          var anchors = root.querySelectorAll('a[href^="http"]');
          var seen = {};
          for (var j = 0; j < anchors.length; j++) {
            var a = anchors[j];
            if (!a.href || seen[a.href]) continue;
            seen[a.href] = true;
            var card = a.parentElement;
            for (var k = 0; k < 10 && card; k++) {
              var t = (card.innerText || "").trim();
              if (t.length >= 40 && t.length <= 400) break;
              card = card.parentElement;
            }
            if (!card) card = a;
            var lines = text(card).split("\\n").map(function (s) { return s.trim(); }).filter(Boolean);
            sources.push({
              title:     lines[0] || "",
              snippet:   lines[1] || "",
              publisher: lines[2] || "",
              url:       a.href,
            });
          }
        }
      }
      return { url: location.href, answer: text(answerEl), sources: sources };
    })(${showSources})
  `)) as { url: string; answer: string; sources: Source[] };

  if (!data.answer) {
    throw new Error("Follow-up answer container was found but no text was extracted.");
  }

  return {
    query,
    finalUrl: data.url,
    answer: data.answer,
    sources: data.sources,
  };
}

async function searchGoogleAI(
  query: string,
  timeoutMs: number,
  fresh: boolean,
  headed: boolean,
  brave: boolean,
  debugNet: boolean,
  cdpEndpoint: string | null,
  showSources: boolean
): Promise<SearchResult> {
  let ctx: BrowserContext;
  let page: Page;
  let cleanup: () => Promise<void>;
  let usingCdp = false;
  const dlog = (msg: string) => {
    if (debugNet) process.stderr.write(`[debug-net] ${msg}\n`);
  };
  if (cdpEndpoint) {
    if (cdpEndpoint === DEFAULT_CDP_ENDPOINT) {
      await ensureDefaultCdpRunning(debugNet);
    }
    if (fresh) {
      const err: Error & { code?: string } = new Error("--fresh cannot be used with --cdp (profile is managed by the external browser).");
      err.code = "BAD_ARGS";
      throw err;
    }
    usingCdp = true;
    dlog(`mode=cdp endpoint=${cdpEndpoint}`);
    const browser = await chromium.connectOverCDP(cdpEndpoint);
    const connectedCtx = browser.contexts()[0];
    if (!connectedCtx) {
      const err: Error & { code?: string } = new Error(`No browser context found via CDP endpoint: ${cdpEndpoint}`);
      err.code = "BAD_ARGS";
      throw err;
    }
    ctx = connectedCtx;
    const existingPage = ctx.pages()[0];
    if (existingPage) {
      page = existingPage;
      cleanup = async () => {};
      dlog("cdp page=reused");
    } else {
      page = await ctx.newPage();
      cleanup = async () => {
        await page.close();
      };
      dlog("cdp page=created");
    }
  } else {
    // Each browser gets its own profile dir — Brave and Chromium write
    // incompatible profile state, mixing them corrupts both.
    const profileDir = brave ? `${PROFILE_DIR}-brave` : PROFILE_DIR;
    if (fresh) {
      const { rmSync } = await import("node:fs");
      rmSync(profileDir, { recursive: true, force: true });
    }
    mkdirSync(profileDir, { recursive: true });

    const baseArgs = [
      "--disable-blink-features=AutomationControlled",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-dev-shm-usage",
      "--lang=en-US",
    ];
    // Headed: park the window off-screen so the CLI feels invisible; it still
    // gets a real GPU + window-manager fingerprint.
    const headedArgs = ["--window-position=-2400,-2400", "--window-size=1366,900"];
    const headlessArgs = ["--headless=new"];
    // Brave's default network fingerprint can expose GPC + platform mismatches.
    const braveArgs = brave ? ["--disable-features=GlobalPrivacyControl"] : [];

    const launchOpts: Parameters<typeof chromium.launchPersistentContext>[1] = {
      headless: !headed,
      args: [...baseArgs, ...(headed ? headedArgs : headlessArgs), ...braveArgs],
      viewport: { width: 1366, height: 900 },
      locale: "en-US",
      timezoneId: "Asia/Kolkata",
      extraHTTPHeaders: {
        "Accept-Language": "en-US,en;q=0.9",
        ...(brave
          ? {
              "Sec-GPC": "0",
              "Sec-CH-UA-Platform": "\"Windows\"",
            }
          : {}),
      },
    };
    if (brave) launchOpts.executablePath = BRAVE_PATH;

    ctx = (await chromium.launchPersistentContext(profileDir, launchOpts)) as BrowserContext;
    page = await ctx.newPage();
    cleanup = async () => {
      await ctx.close();
    };
    dlog(`mode=${brave ? "brave" : "chromium"} headed=${headed} fresh=${fresh}`);
    if (brave) {
      await ctx.addInitScript(() => {
        // Keep JS-visible privacy/platform hints aligned with HTTP headers.
        Object.defineProperty(navigator, "globalPrivacyControl", { get: () => false });
        Object.defineProperty(navigator, "platform", { get: () => "Win32" });
      });
    }
  }

  const deadline = Date.now() + timeoutMs;
  const remaining = () => Math.max(2_000, deadline - Date.now());

  try {
    if (debugNet) {
      page.on("request", (req) => {
        if (!req.isNavigationRequest()) return;
        const url = req.url();
        if (!url.includes("google.com")) return;
        const h = req.headers();
        dlog(
          `REQ ${req.method()} ${url} | ua=${h["user-agent"] || "-"} | lang=${h["accept-language"] || "-"} | ch-platform=${h["sec-ch-ua-platform"] || "-"} | gpc=${h["sec-gpc"] || "-"}`
        );
      });
      page.on("response", (res) => {
        const req = res.request();
        if (!req.isNavigationRequest()) return;
        const url = res.url();
        if (!url.includes("google.com")) return;
        const h = res.headers();
        dlog(`RES ${res.status()} ${url}${h.location ? ` -> ${h.location}` : ""}`);
      });
    }

    // Warm up only for launch mode; CDP mode expects an already-warmed profile.
    const cookies = await ctx.cookies("https://www.google.com");
    if (!usingCdp && cookies.length === 0) {
      await page.goto("https://www.google.com/", { waitUntil: "domcontentloaded", timeout: Math.min(20_000, remaining()) });
      await dismissConsent(page);
      await page.waitForTimeout(jitter(800, 1500));
    }

    await page.goto("https://www.google.com/ai", { waitUntil: "domcontentloaded", timeout: Math.min(30_000, remaining()) });
    dlog(`URL after /ai goto: ${page.url()}`);

    if (page.url().includes("/sorry/")) {
      if (debugNet) {
        const cookieNames = (await ctx.cookies("https://www.google.com")).map((c) => c.name).sort();
        dlog(`cookie-names: ${cookieNames.join(", ") || "(none)"}`);
      }
      const err: Error & { code?: string } = new Error(
        headed
          ? "Google bot-detection blocked the request even in headed mode (landed on /sorry/). IP may be soft-blocked — try a different network or wait 10–30 min."
          : "Google bot-detection blocked the request (landed on /sorry/). Retry with --headed for a much higher success rate."
      );
      err.code = "BOT_BLOCK";
      throw err;
    }

    await dismissConsent(page);

    const ui = await waitForAiUiPattern(page, Math.min(20_000, remaining()));
    if (ui.isUnavailable) throw new Error("AI Mode loaded but is unavailable for this account/device context.");
    if (ui.isSorry) {
      const err: Error & { code?: string } = new Error(
        "Google bot-detection blocked the request (landed on /sorry/). Retry with default CDP mode or a trusted session."
      );
      err.code = "BOT_BLOCK";
      throw err;
    }

    const SEL = ui.askSelector || 'textarea[placeholder="Ask anything"]';
    await page.waitForSelector(SEL, { timeout: Math.min(20_000, remaining()) });
    await page.fill(SEL, query);
    await page.keyboard.press("Enter");

    // Wait for a loaded result UI (answer or the action bar from the screenshot).
    const resultUi = await waitForAiUiPattern(page, Math.min(60_000, remaining()));
    if (resultUi.isUnavailable) throw new Error("AI Mode became unavailable while loading response.");
    if (resultUi.isSorry) {
      const err: Error & { code?: string } = new Error(
        "Google bot-detection blocked the request while loading response (landed on /sorry/)."
      );
      err.code = "BOT_BLOCK";
      throw err;
    }
    if (!resultUi.hasAnswer) {
      await page.waitForSelector('div[jsname="KFl8ub"]', { timeout: Math.min(15_000, remaining()) });
    }

    // Poll until answer text length is stable for two ticks.
    let lastLen = 0, stable = 0;
    for (let i = 0; i < 40; i++) {
      if (Date.now() > deadline) break;
      await page.waitForTimeout(1500);
      const len = (await page.evaluate(`
        (function () {
          var el = document.querySelector('div[jsname="KFl8ub"]')
                || document.querySelector('div[jscontroller="Aoijq"] div[jsname="KFl8ub"]')
                || document.querySelector('div[jscontroller="Aoijq"]');
          return el ? el.innerText.length : 0;
        })()
      `)) as number;
      if (len === lastLen && len > 200) stable++; else stable = 0;
      lastLen = len;
      if (stable >= 2) break;
    }

    if (showSources) {
      // Click "Show all" so the source sidebar / dialog reveals every cited URL.
      await page.evaluate(`
        (function () {
          var btns = document.querySelectorAll('button, [role="button"], a');
          for (var i = 0; i < btns.length; i++) {
            var label = (btns[i].innerText || btns[i].getAttribute("aria-label") || "").trim().toLowerCase();
            if (label === "show all" || label.indexOf("show all") === 0) { btns[i].click(); return; }
          }
        })()
      `);
      await page.waitForTimeout(2500);
    }

    const data = (await page.evaluate(`
      (function (includeSources) {
        function clean(t) { return (t || "").replace(/\\u00a0/g, " ").trim(); }
        function text(el) { return el ? clean(el.innerText) : ""; }

        // Main AI answer body — Google internal markers, stable across runs.
        var answerEl = document.querySelector('div[jsname="KFl8ub"]')
                    || document.querySelector('div[jscontroller="Aoijq"] div[jsname="KFl8ub"]')
                    || document.querySelector('div[jscontroller="Aoijq"]');

        var sources = [];
        if (includeSources) {
          // Sources may live in the right sidebar or the expanded "Show all" dialog.
          var sidebar = document.querySelector('div[jscontroller="Oh6VO"]');
          var dialog  = document.querySelector('div[jscontroller="XktUkb"][role="dialog"]')
                      || document.querySelector('[role="dialog"]');
          var sN = sidebar ? sidebar.querySelectorAll('a[href^="http"]').length : 0;
          var dN = dialog  ? dialog.querySelectorAll('a[href^="http"]').length  : 0;
          var root = dN >= sN ? dialog : sidebar;

          if (root) {
            var anchors = root.querySelectorAll('a[href^="http"]');
            var seen = {};
            for (var j = 0; j < anchors.length; j++) {
              var a = anchors[j];
              if (!a.href || seen[a.href]) continue;
              seen[a.href] = true;
              // Walk up to the first ancestor whose text length resembles one card.
              var card = a.parentElement;
              for (var k = 0; k < 10 && card; k++) {
                var t = (card.innerText || "").trim();
                if (t.length >= 40 && t.length <= 400) break;
                card = card.parentElement;
              }
              if (!card) card = a;
              var lines = text(card).split("\\n").map(function (s) { return s.trim(); }).filter(Boolean);
              sources.push({
                title:     lines[0] || "",
                snippet:   lines[1] || "",
                publisher: lines[2] || "",
                url:       a.href,
              });
            }
          }
        }

        var hasActionBar = !!document.querySelector('button[aria-label="Copy text"]')
                        && !!document.querySelector('button[aria-label="Share"]')
                        && !!document.querySelector('button[aria-label="Good response"]')
                        && !!document.querySelector('button[aria-label="Bad response"]');
        return { url: location.href, answer: text(answerEl), sources: sources, hasActionBar: hasActionBar };
      })(${showSources})
    `)) as { url: string; answer: string; sources: Source[]; hasActionBar: boolean };

    if (!data.answer) {
      if (data.hasActionBar) {
        throw new Error("Result action UI loaded (copy/share/rate), but answer text was empty. Google likely served a partial UI variant.");
      }
      throw new Error("AI answer container was found but no text was extracted.");
    }

    return {
      query,
      finalUrl: data.url,
      answer: data.answer,
      sources: data.sources,
    };
  } finally {
    await cleanup();
  }
}

function renderMarkdown(r: SearchResult): string {
  const lines: string[] = [];
  lines.push(`# ${r.query}`);
  lines.push("");
  lines.push(r.answer);
  lines.push("");
  if (r.sources.length > 0) {
    lines.push(`## Sources (${r.sources.length})`);
    lines.push("");
    for (const [i, s] of r.sources.entries()) {
      const head = s.publisher ? `**${s.title}** — *${s.publisher}*` : `**${s.title}**`;
      lines.push(`${i + 1}. ${head}`);
      if (s.snippet) lines.push(`   > ${s.snippet}`);
      lines.push(`   ${s.url}`);
      lines.push("");
    }
  }
  return lines.join("\n");
}

function renderPlain(r: SearchResult): string {
  const lines: string[] = [r.query, "=".repeat(r.query.length), "", r.answer, ""];
  if (r.sources.length > 0) {
    lines.push(`Sources (${r.sources.length}):`);
    for (const [i, s] of r.sources.entries()) {
      lines.push(`  ${i + 1}. ${s.title}${s.publisher ? ` — ${s.publisher}` : ""}`);
      lines.push(`     ${s.url}`);
    }
  }
  return lines.join("\n") + "\n";
}

// ── Entry point ───────────────────────────────────────────────────────────────

let args: CliArgs;
try {
  args = parseArgs(process.argv.slice(2));
} catch (e) {
  process.stderr.write(`${(e as Error).message}\n\n${HELP}`);
  process.exit(2);
}

if (args.showHelp)    { process.stdout.write(HELP); process.exit(0); }
if (args.showVersion) { process.stdout.write(`quick-ai-search v${VERSION}\n`); process.exit(0); }
if (!args.query)      { process.stderr.write(`Error: query required.\n\n${HELP}`); process.exit(2); }

if (args.continueSession) {
  const conflicts: string[] = [];
  if (args.cdpEndpoint === null) conflicts.push("--no-cdp");
  if (args.brave) conflicts.push("--brave");
  if (args.fresh) conflicts.push("--fresh");
  if (args.headed) conflicts.push("--headed");
  if (conflicts.length) {
    process.stderr.write(`Error: --continue cannot be combined with ${conflicts.join(", ")}.\n`);
    process.exit(2);
  }
}

try {
  const result = args.continueSession
    ? await searchGoogleAIContinue(args.query, args.timeoutMs, args.debugNet, args.cdpEndpoint || DEFAULT_CDP_ENDPOINT, args.showSources)
    : await searchGoogleAI(args.query, args.timeoutMs, args.fresh, args.headed, args.brave, args.debugNet, args.cdpEndpoint, args.showSources);
  switch (args.format) {
    case "json":     process.stdout.write(JSON.stringify(result, null, 2) + "\n"); break;
    case "quiet":    process.stdout.write(result.answer + "\n"); break;
    case "plain":    process.stdout.write(renderPlain(result)); break;
    case "markdown": process.stdout.write(renderMarkdown(result)); break;
  }
  process.exit(0);
} catch (e) {
  const err = e as Error & { code?: string };
  process.stderr.write(`Error: ${err.message}\n`);
  if (err.code === "BAD_ARGS") process.exit(2);
  process.exit(err.code === "BOT_BLOCK" ? 3 : 1);
}
