/* Every surface of the extension, photographed, for reading the interface as a
 * reader meets it rather than as the source describes it.
 *
 *   PLAYWRIGHT_PATH=/opt/homebrew/lib/node_modules/@playwright/mcp/node_modules \
 *     node tools/review-shots.mjs [only,these,names]
 *
 * Writes tmp/review/<name>.png. Nothing is committed: these are for looking at.
 *
 * The extension is loaded from a copy whose daemon is a stub in this process,
 * so the Find screen has results, the study box has a meaning, and the running
 * daemon - with the reader's cache and log behind it - never hears of the run.
 * Same reason as tests/frames/run.mjs. A second launch points the copy at a
 * port where nothing listens and has no API key: what a first run looks like.
 */
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseSrt } from "../src/subtitles/srt.js";

const EXT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = path.resolve(EXT, "..");
const OUT = path.join(EXT, "tmp", "review");
const PAGE_PORT = 9741;
const STUB_PORT = 9742;
const SIZE = { width: 1280, height: 720 };
const only = process.argv[2] ? new Set(process.argv[2].split(",")) : null;

const readSrt = (file) =>
  parseSrt(readFileSync(path.join(ROOT, "srt-viewer/samples", file), "utf8")).map((cue) => ({
    start: cue.startMs,
    end: cue.endMs,
    text: cue.text,
  }));
const english = readSrt("night-ferry-EN.srt");
const turkish = readSrt("night-ferry-TR.srt");

const result = (file_id, language, release, extra = {}) => ({
  file_id, language, release, movie_name: "Night Ferry", year: 2024, match_score: 0.93,
  download_count: 18234, from_trusted: false, hearing_impaired: false, machine_translated: false,
  ai_translated: false, fps: 23.976, ratings: 7.5, votes: 12, cached: false, identified: true, ...extra,
});
const RESULTS = [
  result(701, "en", "Night.Ferry.2024.1080p.WEB-DL.DDP5.1.H.264-FLUX", { from_trusted: true, cached: true }),
  result(711, "en", "Night.Ferry.2024.720p.BluRay.x264-SPARKS", { download_count: 5210, fps: 25 }),
  result(712, "en", "Night.Ferry.2024.2160p.UHD.BluRay.REMUX.HDR.HEVC.Atmos-EPSiLON", { hearing_impaired: true, download_count: 980 }),
  result(702, "tr", "Night.Ferry.2024.1080p.WEB-DL.TR", { download_count: 1422 }),
  result(713, "tr", "Night.Ferry.2024.BRRip.Turkce", { machine_translated: true, download_count: 210, match_score: 0.7 }),
];

const stub = createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  let body = "";
  req.on("data", (chunk) => (body += chunk));
  req.on("end", () => {
    const send = (value, status = 200) => {
      res.writeHead(status, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*", "Access-Control-Allow-Methods": "*" });
      res.end(JSON.stringify(value));
    };
    if (req.method === "OPTIONS") return send({});
    const p = url.pathname;
    if (p === "/health") return send({ ok: true, default_languages: ["en", "tr"], has_api_key: true, authenticated: true, cached_subtitles: 42, translate_model: "google-translate", translate_seconds_per_cue: 0.05, translating: null });
    if (p === "/log") return send({ ok: true, file: "x.jsonl" });
    if (p === "/search") return send({ used: { query: url.searchParams.get("query") || "Night Ferry", season: null, episode: null }, resolved: { imdb_id: "tt0000001", title: "Night Ferry", year: 2024, type: "movie" }, results: RESULTS, auto_attach_threshold: 0.75, from_cache: false });
    if (p === "/fetch") {
      const id = JSON.parse(body || "{}").file_id;
      const cues = String(id).startsWith("70") && id % 2 === 0 ? turkish : english;
      return send({ cues, meta: { file_id: id, language: cues === turkish ? "tr" : "en", cue_count: cues.length }, from_cache: true, remaining: 7 });
    }
    if (p === "/cached") return send({ subtitles: [] });
    if (p === "/lookup") return send({ word: url.searchParams.get("word"), phonetic: "/ɪˈfɛm.ə.ɹəl/", translation: "geçici", definitions: [{ partOfSpeech: "adjective", sense: "Lasting for a short period of time." }], source: "stub" });
    if (p === "/gloss") return send({ glosses: [] });
    if (p === "/translate" && req.method === "GET") return send({ languages: [{ code: "tr", name: "Turkish" }, { code: "de", name: "German" }], jobs: [], model: "google-translate" });
    return send({ error: "no such endpoint" }, 404);
  });
});

function copyExtension(daemonPort) {
  const dir = mkdtempSync(path.join(tmpdir(), "sso-review-ext-"));
  for (const part of ["manifest.json", "src", "icons", "_locales"]) cpSync(path.join(EXT, part), path.join(dir, part), { recursive: true });
  for (const file of ["src/daemon.js", "manifest.json"]) {
    const at = path.join(dir, file);
    const text = readFileSync(at, "utf8");
    if (!text.includes("127.0.0.1:8794")) throw new Error(`no daemon origin to repoint in ${file}`);
    writeFileSync(at, text.replaceAll("127.0.0.1:8794", `127.0.0.1:${daemonPort}`));
  }
  return dir;
}

const require_ = createRequire(import.meta.url);
const mod = await import(pathToFileURL(require_.resolve("playwright-core", { paths: [process.env.PLAYWRIGHT_PATH, EXT] })).href);
const chromium = mod.chromium ?? mod.default?.chromium;

const wanted = (name) => !only || only.has(name);
mkdirSync(OUT, { recursive: true });
const pages = spawn("python3", [path.join(EXT, "tests", "serve.py"), String(PAGE_PORT)], { cwd: EXT, stdio: "ignore" });
await new Promise((r) => stub.listen(STUB_PORT, "127.0.0.1", r));
await new Promise((r) => setTimeout(r, 900));

async function launch(daemonPort) {
  const ext = copyExtension(daemonPort);
  const profile = mkdtempSync(path.join(tmpdir(), "sso-review-"));
  const ctx = await chromium.launchPersistentContext(profile, {
    channel: "chromium",
    headless: true,
    viewport: SIZE,
    args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`, "--autoplay-policy=no-user-gesture-required", "--disable-audio-output", "--mute-audio"],
  });
  const sw = ctx.serviceWorkers()[0] || (await ctx.waitForEvent("serviceworker", { timeout: 20000 }));
  const close = async () => {
    await ctx.close();
    rmSync(profile, { recursive: true, force: true });
    rmSync(ext, { recursive: true, force: true });
  };
  return { ctx, sw, close, id: new URL(sw.url()).host };
}

const shot = async (page, name) => {
  if (!wanted(name)) return;
  await page.screenshot({ path: path.join(OUT, `${name}.png`), fullPage: name.endsWith("-full") });
  console.log("wrote", name);
};
const settle = (page, ms = 900) => page.waitForTimeout(ms);

/* Our surfaces live in open shadow roots on host divs, found by what they hold. */
const press = (page, selector, text = null) =>
  page.evaluate(
    ({ selector, text }) => {
      for (const host of document.querySelectorAll("div")) {
        const nodes = [...(host.shadowRoot?.querySelectorAll(selector) || [])];
        const node = nodes.find((n) => !text || (n.textContent || "").trim() === text || n.title === text || n.getAttribute("aria-label") === text);
        if (node && node.checkVisibility()) {
          node.click();
          return true;
        }
      }
      return false;
    },
    { selector, text },
  );
const listControls = (page) =>
  page.evaluate(() => {
    const out = [];
    for (const host of document.querySelectorAll("div")) {
      for (const node of host.shadowRoot?.querySelectorAll("button, [role=button], summary, select, input") || []) {
        if (!node.checkVisibility()) continue;
        out.push(`${node.tagName.toLowerCase()}.${(node.className || "").toString().split(" ")[0]} "${(node.textContent || "").trim().slice(0, 30)}" title="${(node.title || "").slice(0, 60)}" aria="${node.getAttribute("aria-label") || ""}"`);
      }
    }
    return out;
  });

/* What a page's own frame is asked to do. Named rather than passed as source:
 * the extension's content security policy refuses eval in its own world. */
const inTab = (sw, act) =>
  sw.evaluate(async (act) => {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    await chrome.scripting.executeScript({
      target: { tabId: tab.id, frameIds: [0] },
      args: [act],
      func: (act) => {
        if (act === "find") window.__ssoPanel.openFind(0);
        if (act === "show") window.__ssoPanel.show();
        if (act === "hide") window.__ssoPanel.hide();
        if (act === "studyOn") window.__ssoApi.setStudyEnabled(true);
        if (act === "studyOff") window.__ssoApi.setStudyEnabled(false);
      },
    });
  }, act);

try {
  // ---- with a daemon: the working tool ------------------------------------
  {
    const { ctx, sw, close, id } = await launch(STUB_PORT);
    try {
      const page = ctx.pages()[0] || (await ctx.newPage());
      await page.goto(`http://127.0.0.1:${PAGE_PORT}/tools/shots/stage.html`, { waitUntil: "load" });
      await page.waitForFunction(() => document.querySelector("video").readyState >= 1);
      await page.evaluate(() => {
        const v = document.querySelector("video");
        v.pause();
        v.currentTime = 92;
      });
      await settle(page, 1500);
      await page.mouse.move(640, 200);
      await page.mouse.move(700, 220);
      await settle(page, 400);
      await shot(page, "01-handle");

      await press(page, ".sso-handle");
      await settle(page, 1200);
      await shot(page, "02-panel-empty");
      if (wanted("controls")) console.log((await listControls(page)).join("\n"));

      await inTab(sw, "find");
      await settle(page, 2500);
      await shot(page, "03-find");
      if (wanted("controls")) console.log((await listControls(page)).join("\n"));

      const attach = (cues, label, fileId, language, slot) =>
        sw.evaluate(async (payload) => {
          const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
          return chrome.tabs.sendMessage(tab.id, { type: "sso:attach", payload }, { frameId: 0 });
        }, { cues, label, fileId, language, slot });
      await attach(english, "EN · Night.Ferry.2024.1080p.WEB-DL.DDP5.1.H.264-FLUX", 701, "en", 0);
      await attach(turkish, "TR · Night.Ferry.2024.1080p.WEB-DL.TR", 702, "tr", 1);
      await inTab(sw, "show");
      await press(page, ".sso-win__back");
      await settle(page, 1500);
      await shot(page, "04-panel-two");
      if (wanted("controls")) console.log((await listControls(page)).join("\n"));

      if (await press(page, "button[title*='Settings'], button[aria-label*='Settings']")) {
        await settle(page, 1200);
        await shot(page, "05-settings");
        await page.evaluate(() => {
          for (const host of document.querySelectorAll("div")) {
            const body = host.shadowRoot?.querySelector(".sso-win__body");
            if (body && body.scrollHeight > body.clientHeight + 40) body.scrollTop = body.clientHeight - 30;
          }
        });
        await settle(page, 500);
        await shot(page, "06-settings-more");
        await press(page, "button[title*='Settings'], button[aria-label*='Settings']");
      }
      if (await press(page, "button", "Aa")) {
        await settle(page, 1000);
        await shot(page, "07-style");
        await press(page, "button", "Aa");
      }
      if (await press(page, "button", "By ear")) {
        await settle(page, 1200);
        await shot(page, "08-by-ear");
        await press(page, ".sso-win__back");
      }

      await inTab(sw, "hide");
      await settle(page, 600);
      await shot(page, "09-watching");

      await inTab(sw, "studyOn");
      await page.evaluate(() => (document.querySelector("video").currentTime = 196));
      await settle(page, 3500);
      await shot(page, "10-study");
      await inTab(sw, "studyOff");

      const tabId = await sw.evaluate(async () => (await chrome.tabs.query({ active: true, currentWindow: true }))[0].id);
      const popup = await ctx.newPage();
      await popup.setViewportSize({ width: 340, height: 560 });
      await popup.addInitScript((tabId) => {
        if (!location.href.includes("popup.html")) return;
        const real = chrome.tabs.query.bind(chrome.tabs);
        chrome.tabs.query = async (q) => (q?.active ? [await chrome.tabs.get(tabId)] : real(q));
      }, tabId);
      await popup.goto(`chrome-extension://${id}/src/popup.html`);
      await settle(popup, 1500);
      await shot(popup, "11-popup");
      await popup.close();

      const options = await ctx.newPage();
      await options.goto(`chrome-extension://${id}/src/options.html`);
      await settle(options, 2000);
      await shot(options, "12-options-full");
      await options.goto(`chrome-extension://${id}/src/report.html`);
      await settle(options, 2000);
      await shot(options, "13-report-full");
    } finally {
      await close();
    }
  }

  // ---- a first run: nothing listening, no key ------------------------------
  {
    const { ctx, sw, close, id } = await launch(1);
    try {
      const page = ctx.pages()[0] || (await ctx.newPage());
      await page.goto(`http://127.0.0.1:${PAGE_PORT}/tools/shots/stage.html`, { waitUntil: "load" });
      await page.waitForFunction(() => document.querySelector("video").readyState >= 1);
      await settle(page, 1500);
      await page.mouse.move(640, 200);
      await press(page, ".sso-handle");
      await settle(page, 2000);
      await shot(page, "20-first-panel");
      await inTab(sw, "find");
      await settle(page, 2500);
      await shot(page, "21-first-find");

      const tabId = await sw.evaluate(async () => (await chrome.tabs.query({ active: true, currentWindow: true }))[0].id);
      const popup = await ctx.newPage();
      await popup.setViewportSize({ width: 340, height: 560 });
      await popup.addInitScript((tabId) => {
        if (!location.href.includes("popup.html")) return;
        const real = chrome.tabs.query.bind(chrome.tabs);
        chrome.tabs.query = async (q) => (q?.active ? [await chrome.tabs.get(tabId)] : real(q));
      }, tabId);
      await popup.goto(`chrome-extension://${id}/src/popup.html`);
      await settle(popup, 1500);
      await shot(popup, "22-first-popup");
      await popup.goto(`chrome-extension://${id}/src/options.html`);
      await popup.setViewportSize(SIZE);
      await settle(popup, 2000);
      await shot(popup, "23-first-options-full");
    } finally {
      await close();
    }
  }
} finally {
  stub.close();
  pages.kill();
}
