/* The store images, in ../docs/store/images, taken from the upload itself.
 *
 *   node tools/package.mjs
 *   PLAYWRIGHT_PATH=/opt/homebrew/lib/node_modules/@playwright/mcp/node_modules \
 *     node tools/store-images.mjs
 *
 * The scene (tools/shots/) and the subtitle pair (srt-viewer/samples/) are
 * original, so no film is in any picture. Word meanings are what the public
 * dictionary and translator answer, so it needs the network.
 *
 * The extension loaded is the unzipped store package with its daemon moved to
 * a port where nothing listens: a run must neither write into the reader's own
 * daemon nor show what is cached there. It also stops the run if the package
 * cannot do what the screenshots need.
 *
 * Sizes: https://developer.chrome.com/docs/webstore/images
 */
import { createRequire } from "node:module";
import { execFileSync, spawn } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseSrt } from "../src/subtitles/srt.js";

const EXT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = path.resolve(EXT, "..");
const OUT = path.join(ROOT, "docs", "store", "images");
const SAMPLES = path.join(ROOT, "srt-viewer", "samples");
const PORT = 9732;
const SIZE = { width: 1280, height: 800 };

const { version } = JSON.parse(readFileSync(path.join(EXT, "manifest.json"), "utf8"));
const zip = path.join(ROOT, "dist", "store", `subtitle-overlay-${version}-chrome.zip`);

const readSrt = (file) => parseSrt(readFileSync(path.join(SAMPLES, file), "utf8")).map((cue) => ({ start: cue.startMs, end: cue.endMs, text: cue.text }));
const english = readSrt("night-ferry-EN.srt");
const turkish = readSrt("night-ferry-TR.srt");

const require_ = createRequire(import.meta.url);
const mod = await import(pathToFileURL(require_.resolve("playwright-core", { paths: [process.env.PLAYWRIGHT_PATH, EXT].filter(Boolean) })).href);
const chromium = mod.chromium ?? mod.default?.chromium;

const work = mkdtempSync(path.join(tmpdir(), "sso-store-"));
const loaded = path.join(work, "extension");
execFileSync("unzip", ["-q", zip, "-d", loaded]);
for (const file of ["src/daemon.js", "manifest.json"]) {
  const at = path.join(loaded, file);
  const text = readFileSync(at, "utf8");
  if (!text.includes("127.0.0.1:8794")) throw new Error(`no daemon origin to repoint in ${file}`);
  writeFileSync(at, text.replaceAll("127.0.0.1:8794", "127.0.0.1:1"));
}

mkdirSync(OUT, { recursive: true });
const server = spawn("python3", [path.join(EXT, "tests", "serve.py"), String(PORT)], { cwd: EXT, stdio: "ignore" });
await new Promise((r) => setTimeout(r, 1500));
const ctx = await chromium.launchPersistentContext(path.join(work, "profile"), {
  channel: "chromium",
  headless: true,
  viewport: SIZE,
  args: [`--disable-extensions-except=${loaded}`, `--load-extension=${loaded}`, "--autoplay-policy=no-user-gesture-required", "--mute-audio"],
});

/* Toasts are transient; wait them out rather than photograph one. */
const shot = async (page, name) => {
  await page
    .waitForFunction(() => ![...document.querySelectorAll("div")].some((d) => d.shadowRoot?.querySelector(".sso-toast")?.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })), null, { timeout: 20000 })
    .catch(() => console.warn(`${name}: a toast was still up`));
  await page.screenshot({ path: path.join(OUT, `${name}.png`) });
  console.log(`${name}.png`);
};
const pressHandle = (page) =>
  page.evaluate(() => {
    const host = [...document.querySelectorAll("div")].find((d) => d.shadowRoot?.querySelector(".sso-handle"));
    host.shadowRoot.querySelector(".sso-handle").click();
  });

try {
  const sw = ctx.serviceWorkers()[0] || (await ctx.waitForEvent("serviceworker", { timeout: 30000 }));
  const id = new URL(sw.url()).host;
  const page = ctx.pages()[0] || (await ctx.newPage());
  await page.goto(`http://127.0.0.1:${PORT}/tools/shots/stage.html`, { waitUntil: "load" });
  await page.waitForFunction(() => document.querySelector("video").readyState >= 1);
  await page.waitForTimeout(1500);

  // The package asks for no "tabs" permission; host access has to be enough.
  const seen = await sw.evaluate(async () => (await chrome.tabs.query({ url: ["http://*/*"] })).map((t) => [t.url, t.title]));
  if (!seen.some(([url, title]) => url.includes("stage.html") && title === "Night ferry")) throw new Error(`the worker cannot read the tab: ${JSON.stringify(seen)}`);
  console.log("worker reads tab url and title without the tabs permission");

  const attached = await sw.evaluate(async ({ english, turkish }) => {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const attach = (cues, label, fileId, language, slot) =>
      chrome.tabs.sendMessage(tab.id, { type: "sso:attach", payload: { cues, label, fileId, language, slot } }, { frameId: 0 });
    return [await attach(english, "night-ferry-EN.srt", 701, "en", 0), await attach(turkish, "night-ferry-TR.srt", 702, "tr", 1)];
  }, { english, turkish });
  for (const answer of attached) if (!answer?.ok) throw new Error(`attach refused: ${JSON.stringify(answer)}`);

  const seek = (seconds) =>
    page.evaluate((s) => {
      const v = document.querySelector("video");
      v.pause();
      v.currentTime = s;
    }, seconds);
  const inExtension = (func) =>
    sw.evaluate(async (source) => {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      await chrome.scripting.executeScript({ target: { tabId: tab.id, frameIds: [0] }, args: [source], func: (what) => {
        if (what === "study") window.__ssoApi.setStudyEnabled(true);
        if (what === "save") window.__ssoApi.saveTopWord();
      } });
    }, func);

  await seek(92);
  await page.waitForTimeout(2000);
  await page.mouse.move(640, 220);
  await shot(page, "screenshot-1-two-subtitles");

  // The line has to be on screen before study mode reads it, or a word saved
  // straight after a seek can be kept without its sentence.
  await seek(196);
  await page.waitForTimeout(1500);
  await inExtension("study");
  await page.waitForTimeout(8000);
  await shot(page, "screenshot-2-study");
  await inExtension("save");
  await page.waitForTimeout(2500);

  await pressHandle(page);
  await page.waitForTimeout(2000);
  await shot(page, "screenshot-3-panel");

  const options = await ctx.newPage();
  await options.goto(`chrome-extension://${id}/src/options.html`, { waitUntil: "load" });
  await options.waitForTimeout(2000);
  const deckEntries = await options.evaluate(async () => Object.values(await chrome.storage.local.get(null)).flat().filter((v) => v?.term && v?.savedAt));
  // The word list's picture is only worth having with the line in it.
  if (!deckEntries.some((entry) => entry.sentence)) throw new Error(`the saved word has no line: ${JSON.stringify(deckEntries)}`);
  const deck = options.locator("#deckResult").first();
  if (await deck.count()) await deck.evaluate((el) => el.closest("section, fieldset, div").scrollIntoView({ block: "start" }));
  await options.waitForTimeout(500);
  await shot(options, "screenshot-4-word-list");

  const art = `data:image/png;base64,${readFileSync(path.join(EXT, "icons", "icon-128.png")).toString("base64")}`;
  const promo = async (width, height, name, scale) => {
    const tab = await ctx.newPage();
    await tab.setViewportSize({ width, height });
    await tab.setContent(`<body style="margin:0;width:${width}px;height:${height}px;display:flex;align-items:center;
      justify-content:center;gap:${12 * scale}px;background:linear-gradient(160deg,#24303f,#14171c);
      color:#f2f4f7;font-family:system-ui,sans-serif">
      <div style="background:#e9edf3;border-radius:${26 * scale}px;line-height:0">
        <img src="${art}" width="${128 * scale}" height="${128 * scale}"></div>
      <div><div style="font-size:${30 * scale}px;font-weight:700">Subtitle Overlay</div>
        <div style="font-size:${16 * scale}px;margin-top:${8 * scale}px;max-width:${210 * scale}px;line-height:1.35;
        color:#e0a458">Two subtitles in step, and the new words kept</div></div></body>`);
    await tab.screenshot({ path: path.join(OUT, `${name}.png`) });
    await tab.close();
    console.log(`${name}.png`);
  };
  await promo(440, 280, "promo-small-440x280", 1);
  await promo(1400, 560, "promo-marquee-1400x560", 2.8);
  copyFileSync(path.join(EXT, "icons", "icon-128.png"), path.join(OUT, "icon-128.png"));

  const problems = await sw.evaluate(async () => {
    const all = await chrome.storage.local.get(null);
    return Object.entries(all)
      .filter(([key]) => key.startsWith("sso:trace:"))
      .flatMap(([, piece]) => piece)
      .filter((entry) => entry.kind === "error")
      .map((entry) => entry.message);
  });
  console.log(`errors in the extension's own log: ${problems.length}`, problems.slice(0, 5));
} finally {
  await ctx.close();
  server.kill();
  rmSync(work, { recursive: true, force: true });
}
