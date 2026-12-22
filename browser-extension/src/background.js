/* Service worker: the keyboard-shortcut path, and the only place that talks to
 * the daemon.
 *
 * MV3 content scripts cannot make cross-origin requests with extension
 * permissions, and the daemon would refuse a page origin anyway, so the panel
 * and the popup both route their daemon calls through here.
 */

import {
  DaemonDownError,
  attachToTab,
  forEpisode,
  gloss as glossWords,
  isPageFile,
  namesAnotherFilm,
  onlyForeignParts,
  pageContextForTab,
  pageResults,
  pickBest,
  pickSecondLanguage,
  subtitleContext,
  tabStatus,
  translateCancel,
  translateList,
  translateResume,
  translateStart,
  translateStatus,
} from "./daemon.js";
import { readPageTrack } from "./subtitles/page.js";
import { tokens } from "./subtitles/matching.js";
import { closeOffscreen, closeTabEar, openTabEar } from "./tab-ear.js";
import { videoRelease } from "./subtitles/release.js";
import { measure, toJson } from "./subtitles/srt.js";
/* Every call that used to go straight to the daemon goes through the provider,
 * which prefers the daemon and does the work here when it is not running. */
import {
  cacheClear,
  cacheDelete,
  cacheEntries,
  daemonUp,
  fetchSubtitle,
  preferredLanguages,
  search,
  status as providerStatus,
  syncNow,
  updateSettings,
} from "./provider.js";
import { CHECK_ALARM, presence, restore } from "./daemon-watch.js";
// The aligner, for the pages: see "sso:align" below.
import "./align.js";
/* Study mode lives in the worker for two reasons: the rarity tables are large
 * enough that one copy per frame would be wasteful, and the dictionary is a
 * cross-origin call, which an MV3 content script cannot make with extension
 * permissions. */
import { capture, lastReport, usePlanner } from "./diagnose.js";
import * as trace from "./trace.js";
import * as deck from "./study/deck.js";
import { canReachDictionary, lookup } from "./study/lookup.js";
import { phrasesIn, phrasesInLines } from "./study/phrases.js";
import { rank } from "./study/rarity.js";

const TOP_FRAME = 0;

/* Reloading an extension does NOT update tabs that are already open: they keep
 * running the content script from the previous version until navigated. That
 * makes every change invisible on the tab you are testing on, and the symptom
 * is silence - a new command arrives and nothing in the page knows about it.
 *
 * So on install and on update, inject the current scripts into every tab that
 * already matches. Frames that already have them exit on their own guard, so
 * re-injection is harmless. */

/* The worker's own failures, recorded rather than lost to a console nobody has
 * open. An unhandled rejection in here is invisible from the page and from the
 * report, and it is exactly the class of thing that makes a button do nothing. */
globalThis.addEventListener("error", (event) => {
  trace.record("error", {
    where: "worker",
    message: String(event.message || event.error?.message || event.error || "error"),
    stack: String(event.error?.stack || "").slice(0, 2000),
    file: `${event.filename || ""}:${event.lineno || 0}`,
  });
});
globalThis.addEventListener("unhandledrejection", (event) => {
  trace.record("error", {
    where: "worker",
    unhandledRejection: true,
    message: String(event.reason?.message || event.reason || "rejection"),
    stack: String(event.reason?.stack || "").slice(0, 2000),
  });
});

chrome.runtime.onInstalled.addListener(async () => {
  const injectable = await chrome.tabs.query({ url: ["http://*/*", "https://*/*"] });
  await Promise.all(injectable.map((tab) => inject(tab.id)));
});

/* The icon says whether the daemon is there; see daemon-watch.js. A browser
 * start and a reload of the extension both hand back the plain icon, so the
 * stored answer is drawn again first and then checked, and while the daemon is
 * gone an alarm asks again every minute. Registered here, at the top, because
 * a worker woken by an event only hears it through a listener added before
 * its first await. */
async function lookAtDaemon() {
  await restore();
  await daemonUp({ force: true }).catch(() => {});
}
chrome.runtime.onStartup.addListener(lookAtDaemon);
chrome.runtime.onInstalled.addListener(lookAtDaemon);
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === CHECK_ALARM) daemonUp({ force: true }).catch(() => {});
});

/* Put the current content scripts into one tab, every frame of it.
 *
 * One function with two callers, and both of them used to open with an
 * insertCSS whose `files` came from `content_scripts[0].css` - a key this
 * manifest does not have, because every stylesheet here is fetched at runtime
 * and adopted into a shadow root instead (see the notes in content.js on
 * style-src). So `files` was undefined, and Chrome answers that with
 *
 *   Exactly one of 'css' and 'files' must be specified.
 *
 * Both calls sat in one try, so the executeScript below it - the line that
 * does the actual work - was never reached. Neither re-injection had ever run.
 *
 * tests/worker.mjs could not see it: its stub manifest returned
 * `content_scripts: [{ js: [], css: [] }]`, supplying the key the real one
 * lacks, and its scripting stub accepted arguments the API rejects. The stub
 * now mirrors the real manifest.
 */
async function inject(tabId) {
  if (!tabId) return false;
  const scripts = chrome.runtime.getManifest().content_scripts?.[0];
  if (!scripts?.js?.length) return false;

  // Only if there is any, and never in the same try as the scripts: a
  // stylesheet that fails to insert must not cost the injection.
  if (scripts.css?.length) {
    try {
      await chrome.scripting.insertCSS({
        target: { tabId, allFrames: true },
        files: scripts.css,
      });
    } catch {
      // Styling is not what makes the extension work.
    }
  }

  try {
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      files: scripts.js,
    });
  } catch {
    // A restricted page (chrome://, the web store), or a tab this extension
    // has no host permission for.
    return false;
  }

  /* The page-world ears - src/sites/*.js, declared as further content_scripts
   * entries with world MAIN - go in too, on the tabs their patterns match.
   * Without this a Prime Video tab left open across an update had no ear
   * until it was reloaded, and the next episode's playback answer went by
   * unheard. Each ear guards its own double injection, so a tab that already
   * has one is unchanged. Failing to add one costs the ear, not the
   * injection: the content scripts above are already in. */
  let url = "";
  try {
    url = (await chrome.tabs.get(tabId))?.url || "";
  } catch {
    return true;
  }
  for (const entry of chrome.runtime.getManifest().content_scripts?.slice(1) || []) {
    if (entry.world !== "MAIN" || !entry.js?.length) continue;
    if (!(entry.matches || []).some((pattern) => matchesPattern(pattern, url))) continue;
    try {
      await chrome.scripting.executeScript({ target: { tabId }, files: entry.js, world: "MAIN" });
    } catch {
      // The ear is a convenience on a page that is otherwise working.
    }
  }
  return true;
}

/* A manifest match pattern against a URL: scheme, host with an optional
 * leading wildcard, path with wildcards. Only what the manifest here uses;
 * `<all_urls>` and a wildcard scheme are not, and answer false. */
export function matchesPattern(pattern, url) {
  const found = /^(https?|\*):\/\/(\*|(?:\*\.)?[^/*]+)(\/.*)$/.exec(pattern);
  let target;
  try {
    target = new URL(url);
  } catch {
    return false;
  }
  if (!found) return false;
  const [, scheme, host, path] = found;
  if (scheme !== "*" && target.protocol !== `${scheme}:`) return false;
  if (scheme === "*" && !/^https?:$/.test(target.protocol)) return false;
  if (host !== "*") {
    if (host.startsWith("*.")) {
      const bare = host.slice(2);
      if (target.hostname !== bare && !target.hostname.endsWith(`.${bare}`)) return false;
    } else if (target.hostname !== host) {
      return false;
    }
  }
  const pathPattern = new RegExp(`^${path.split("*").map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`);
  return pathPattern.test(target.pathname + target.search);
}

// --- sites that put subtitles on by themselves ------------------------------

/* Everywhere, unless the reader turned it off on that site.
 *
 * It was per site, switched on by the first attach there, so that a news clip,
 * a product tour or an embedded trailer would not spend one of the day's five
 * or ten downloads on subtitles nobody wanted. The cost was the one thing this
 * extension is for: every new site needed a subtitle put up by hand before it
 * would do it by itself. Asked for as "on by default, of course".
 *
 * What protected the allowance is still there, and it is where the protection
 * belongs rather than in a switch per site: a programme under ten minutes is
 * not searched (SHORT_PROGRAMME_S), a weak or ambiguous match is not
 * downloaded (planFor), and a subtitle that runs well past the end of the
 * video is not put up (putUp). What a site that has never been decided
 * costs on top is the noise, so there the automatic run is quiet: no "Looking
 * for subtitles…", no panel opened for a match too weak to take, no message
 * for finding nothing - only the subtitle, when one comes, announced once.
 *
 * Three states. Absent means never decided; `true` is a site the reader has
 * put subtitles on, where a failure is worth saying; `false` means the reader
 * turned it off, and is why this stores a value rather than deleting the key -
 * deleting would let the next attach turn it straight back on, which is a
 * switch that does not work.
 */
const AUTO_SITES_KEY = "sso:autoSites";

function originOf(url) {
  try {
    return new URL(url).origin;
  } catch {
    return "";
  }
}

async function autoSites() {
  const stored = await chrome.storage.local.get(AUTO_SITES_KEY);
  const sites = stored[AUTO_SITES_KEY];
  return sites && typeof sites === "object" ? sites : {};
}

async function autoSiteState(url) {
  const origin = originOf(url);
  if (!origin) return "off";
  const value = (await autoSites())[origin];
  return value === false ? "off" : value === true ? "on" : "undecided";
}

async function autoSiteEnabled(url) {
  return (await autoSiteState(url)) !== "off";
}

async function setAutoSite(url, enabled) {
  const origin = originOf(url);
  if (!origin) return { origin: "", enabled: false, decided: false };
  const sites = await autoSites();
  const was = sites[origin] === false ? "off" : sites[origin] === true ? "on" : "undecided";
  sites[origin] = Boolean(enabled);
  await chrome.storage.local.set({ [AUTO_SITES_KEY]: sites });
  return { origin, enabled: Boolean(enabled), decided: true, was };
}

/* Subtitles hidden or shown by hand, from any of the ways to do it: the
 * toolbar's find-or-toggle shortcut, the hide shortcut, the popup's button and
 * the in-page key. Hidden by hand is the site switched off.
 *
 * It used to hide them for the programme on screen and no longer. The next
 * video's automatic run attached again, and an attach shows what it attaches,
 * so they were back with the next video. Read out of the running log from
 * 2026-11-30 to 12-21, on YouTube: the find-or-toggle shortcut turned them off
 * 78 times and on 4. Reported as "I turn them off, and on the next video they
 * are on again". And on YouTube that run is also what has the player show its
 * own captions for a moment (prime in sites/youtube.js), so it put the
 * player's captions on as well. A switch that holds is the site's own,
 * which the panel already had and nothing pressed ever reached.
 *
 * Shown again by hand is the site switched back on. Said either way when the
 * site's switch moved, because a site that stops putting subtitles up by
 * itself with nothing said reads as the tool being broken. */
async function shownByHand(tab, visible) {
  const { was } = await setAutoSite(tab?.url || "", visible);
  if (visible) return was === "off" ? "Subtitles on - and on by themselves on this site again" : "Subtitles on";
  return was === "off" ? "Subtitles off" : "Subtitles off - this site will not put them on by itself until you turn them on";
}

/* What the reader chose for a programme, by language.
 *
 * Reported on The Matrix, 2026-10-24: "I already set the right subtitles;
 * not using the same ones next time is a bug." Every refresh ran the plan
 * again, the plan picked again, and the reader put the same Turkish file back
 * by hand 13 times in one day. A choice made by hand is the best
 * evidence there is of which file fits this video - better than any ranking -
 * so the next plan for the same programme starts from it: the same file, at
 * the timing it was saved with, and no search at all when every language has
 * one. Keyed by what the programme IS (programmeKey), so a different episode
 * or a different film is never given it. */
const CHOSEN_KEY = "sso:chosen";
const CHOSEN_MAX = 300;
let chosenTurn = Promise.resolve();

export function programmeKey(context) {
  if (!context) return null;
  const episode = context.season != null || context.episode != null ? `:s${context.season ?? ""}e${context.episode ?? ""}` : "";
  if (context.imdbId) return `imdb:${String(context.imdbId).toLowerCase()}${episode}`;
  const name = tokens(context.title || "").join(" ");
  // A bare title with neither a year nor an episode names too many things.
  if (!name || (context.year == null && !episode)) return null;
  return `title:${name}:${context.year ?? ""}${episode}`;
}

async function rememberChoice(sender, { fileId, language, label }) {
  const tab = sender?.tab;
  if (!tab?.id || fileId == null || !language) return;
  const key = programmeKey(await pageContextForTab(tab, sender.frameId));
  if (!key) return;
  const release = String(label || "").replace(/^[^·]*·\s*/, "");
  /* In turn, because two attaches a second apart - a pair - would otherwise
   * each read the map, add their language and write it back, and the second
   * write would drop the first's language. */
  chosenTurn = chosenTurn.then(async () => {
    const all = (await chrome.storage.local.get(CHOSEN_KEY))[CHOSEN_KEY] || {};
    const entry = all[key] || { files: {} };
    entry.files = { ...entry.files, [language]: { fileId, release } };
    entry.at = Date.now();
    all[key] = entry;
    const keys = Object.keys(all);
    if (keys.length > CHOSEN_MAX) {
      for (const old of keys.sort((a, b) => all[a].at - all[b].at).slice(0, keys.length - CHOSEN_MAX)) delete all[old];
    }
    await chrome.storage.local.set({ [CHOSEN_KEY]: all });
    trace.record("chosen", { key, language, fileId, release });
  }).catch((error) => trace.record("chosen", { key, error: describe(error) }));
  await chosenTurn;
}

async function chosenFor(context) {
  const key = programmeKey(context);
  if (!key) return null;
  return (await chrome.storage.local.get(CHOSEN_KEY))[CHOSEN_KEY]?.[key]?.files || null;
}

/* A remembered choice as a result the attach path can take: the page's own
 * track if the page still offers it, the search's own row for a download if
 * the search returned it, and otherwise a row made from what was remembered -
 * a download needs only its id to be fetched. */
function chosenResult(choice, language, { own = [], results = [], title = "" } = {}) {
  if (!choice) return null;
  if (isPageFile(choice.fileId)) return own.find((result) => result.file_id === choice.fileId) || null;
  return results.find((result) => result.file_id === choice.fileId) || {
    file_id: choice.fileId, language, release: choice.release || "", movie_name: title,
    identified: true, match_score: 1, chosen: true,
  };
}

/** The first attach on a site decides it, and says so once. */
async function rememberSite(sender) {
  const tab = sender?.tab;
  const origin = originOf(tab?.url || "");
  if (!tab?.id || !origin) return { ok: false };
  const sites = await autoSites();
  if (origin in sites) return { ok: true, already: true };

  await setAutoSite(tab.url, true);
  /* Announced on the page it applies to, once. A behaviour that starts
   * happening by itself and was never mentioned reads as the tool doing
   * something nobody asked for, which is how a good default gets switched off. */
  const status = await tabStatus(tab.id);
  await notify(
    tab.id,
    status?.frameId ?? TOP_FRAME,
    "Subtitles will come on by themselves here - the settings window can stop that",
  );
  return { ok: true, already: false };
}

/* One attempt per programme per tab. Every frame of the page reports the
 * change, and the tick that reports it runs twenty times a second.
 *
 * Nothing removes a closed tab's entry, and nothing has to. This map and the
 * other two kept by tab - videoFrames and warmedFor - live as long as the
 * worker, which is minutes, and a tab id is never given out twice in a
 * browser session, so an entry left behind is never read again. Each had a
 * chrome.tabs.onRemoved listener deleting it, and a listener is a reason for
 * the browser to start a stopped worker: closing any tab, anywhere, started
 * this one to delete from a map that a fresh worker holds empty. Measured
 * 2026-11-07 in headless Brave: 0.06s of CPU and a 110MB process for each
 * closed tab, for nothing. */
const handledProgramme = new Map();
const programmeSeen = new Map(); // tabId -> when that mark was first seen

async function onProgrammeChange(sender, mark, again = "") {
  const tab = sender?.tab;
  if (!tab?.id || !tab.url || !mark) return { ok: false };
  /* The frame says `again` when it has already told this mark once and the
   * reason for the first run's verdict has gone - a programme judged short
   * on a length that then grew. See SHORT_PROGRAMME_S. */
  if (handledProgramme.get(tab.id) === mark && !again) return { ok: false, reason: "already handled" };
  /* When this programme was first seen. A second look at it - "grew", a
   * length that was too short to search and is not now - used to replace a
   * subtitle the reader had picked by hand in between. */
  const since = again && handledProgramme.get(tab.id) === mark ? programmeSeen.get(tab.id) : Date.now();
  programmeSeen.set(tab.id, since);
  handledProgramme.set(tab.id, mark);

  const site = await autoSiteState(tab.url);
  if (site === "off") {
    /* Nothing is coming in their place, so subtitles the reader hid go with
     * the programme they belonged to. Left attached, the next press of the
     * find-or-toggle shortcut showed the last video's lines over this one.
     * Only hidden ones: a subtitle on screen was put there by hand on a site
     * that puts up nothing by itself, and a mark that moved for no reason
     * must not take it away. A run gives way to the reader as always - what
     * was chosen since this programme began stays. */
    const status = await tabStatus(tab.id);
    const hidden = Boolean(status?.attached) && status.visible === false;
    if (hidden) await send(tab.id, status?.frameId ?? TOP_FRAME, { type: "sso:detach", automatic: { startedAt: since } });
    trace.record("autoAttach", { skipped: "off on this site", detached: hidden });
    return { ok: false, reason: "off on this site" };
  }

  /* No hasVideo gate here any more, and it is removed as a hazard rather than
   * as the bug.
   *
   * The frame does not announce a programme until it has picked a film, so in
   * practice this gate agreed. But the mark is written down as handled at the
   * top of this function, so any moment it disagreed - a stream restarting
   * mid-seek is one, where the arrived length goes short again - cost the one
   * attempt for that programme with no way back. autoAttach waits for the film
   * itself now, and refuses only when the page says none is coming. */
  const status = await tabStatus(tab.id);
  const frameId = status?.frameId ?? TOP_FRAME;

  /* Whatever is on screen belongs to the programme that just ended, so it goes
   * - but not until there is something to put up in its place.
   *
   * It used to go first, on the argument that the last episode's lines over
   * this one read as a sync fault rather than as the wrong file. True, and it
   * traded a wrong subtitle for no subtitle every time the search that follows
   * came back empty. Twice in one evening on 2026-08-23 that is exactly what
   * happened - "Nothing matched "The Americans" well" against a film that had
   * had both languages on it a second earlier, 39 and 26 minutes in. Reported
   * as "my subtitles are gone again in the middle of the movie".
   *
   * autoAttach drops them at the point it has a result to attach, so a search
   * that finds nothing now costs nothing. The window where the old lines are
   * still up is the download, which is the same window the reader would spend
   * looking at an empty picture otherwise. */
  await autoAttach(tab, frameId, status, {
    since,
    replacing: Boolean(status?.attached),
    automatic: true,
    quiet: site === "undecided",
  });
  return { ok: true };
}

// --- which frame does what --------------------------------------------------

/* Two frames, one film, and no way for them to speak except through here.
 *
 * Sites that embed a player from another host put the video in a cross-origin
 * frame and then paint over it. Measured on streaming-site.example: an <iframe> appended
 * to <html>, fixed, inset 0, z-index 2147483647, taking every click on the
 * page. The top layer is per document, so nothing drawn inside the player's
 * frame can get above that - the whole frame is behind it. The CC button was
 * visible and every press went to the site.
 *
 * So the frames divide the work. The frame with the video keeps the subtitles,
 * because that is where the picture is and where a word has to be clicked. The
 * top frame gets the button and the panel, because that is the document the
 * page is painting in. Different origins, so every word between them is
 * carried here.
 *
 * On the ordinary page, where the video is in the top frame, none of this runs
 * and nothing changes.
 */
const videoFrames = new Map(); // tabId -> the frame holding the video, when it is not the top one; see handledProgramme for why a closed tab stays

/* A frame saying whether it holds the film - and being told what that makes it.
 *
 * The answer matters: a frame told it is the video frame stops drawing its own
 * CC button, because the top frame is drawing one. If the top frame did not
 * take the job - no content script there, an extension page, a sandboxed
 * document - the answer is "solo" and the player's frame keeps its button. One
 * button either way, and never none.
 */
async function noteFrameRole(sender, hasSubject) {
  const tabId = sender?.tab?.id;
  const frameId = sender?.frameId;
  if (tabId == null || frameId == null) return { ok: false, role: "solo" };

  if (!hasSubject) {
    /* Only the frame that claimed it may give it up. Every frame of the page
     * reports, so a sibling frame whose preview stopped playing must not
     * unseat the player. */
    if (videoFrames.get(tabId) === frameId) {
      videoFrames.delete(tabId);
      await send(tabId, TOP_FRAME, { type: "sso:frameRole", role: "solo" });
    }
    return { ok: true, role: "solo" };
  }

  if (frameId === TOP_FRAME) {
    videoFrames.delete(tabId);
    return { ok: true, role: "solo" };
  }

  videoFrames.set(tabId, frameId);
  const answer = await send(tabId, TOP_FRAME, {
    type: "sso:frameRole",
    role: "chrome",
    videoFrameId: frameId,
  });
  if (!answer?.ok) {
    videoFrames.delete(tabId);
    return { ok: true, role: "solo" };
  }
  return { ok: true, role: "video" };
}

async function relay(message, sender) {
  const tabId = sender?.tab?.id;
  if (tabId == null) return null;
  /* Only the frame holding the film sends this way, so it is also the answer
   * to which frame that is. The table is lost when the worker stops, and the
   * video frame reports its role only when it changes, so every control in the
   * top frame's panel then answered "Lost touch with the frame the video is
   * in" until the page was reloaded. */
  if (message.type === "sso:toChrome" && sender.frameId) videoFrames.set(tabId, sender.frameId);
  const to = message.type === "sso:toChrome" ? TOP_FRAME : videoFrames.get(tabId);
  // Never back to the sender: a frame that was both would talk to itself.
  if (to == null || to === sender.frameId) return null;
  return send(tabId, to, message.message);
}

// --- daemon proxy for panel.js and popup.js ---------------------------------

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === "sso:frameRole") {
    noteFrameRole(sender, Boolean(message.hasSubject)).then(sendResponse, () =>
      sendResponse({ ok: false, role: "solo" }),
    );
    return true;
  }

  if (message?.type === "sso:toChrome" || message?.type === "sso:toVideo") {
    // A frame that has gone is not an error here; the sender reads null as
    // "nobody is listening" and carries on alone.
    relay(message, sender).then(sendResponse, () => sendResponse(null));
    return true;
  }

  /* Lining two subtitles up, done here instead of on the page's thread.
   *
   * Attaching a second subtitle ran align.js in the page: 76-117ms of one
   * task, measured 2026-09-26 with tools/measure-attach.mjs on a 1154 against
   * 864 cue pair, all but a few milliseconds of the attach - and the evening's
   * perf lines had put every long task at an attach. The same file answers
   * here, so the answer is the same; the page only waits for it. Two
   * operations, and plain arrays of numbers, since the page is not trusted to
   * name anything else. */
  if (message?.type === "sso:align") {
    const numbers = (list) => Array.isArray(list) && list.every((n) => typeof n === "number");
    const run = globalThis.__ssoAlign?.[message.op];
    if ((message.op !== "align" && message.op !== "alignSteps") || !run || !numbers(message.a) || !numbers(message.b)) {
      sendResponse(null);
      return false;
    }
    sendResponse(run(message.a, message.b));
    return false;
  }

  if (message?.type === "sso:daemon") {
    handleDaemonCall(message.op, message.args || {}, sender)
      .then(sendResponse)
      // Transport failures are reported as data rather than thrown, so the
      // caller gets a message instead of an unresolved promise.
      .catch((error) => sendResponse({ transportError: describe(error) }));
    return true;
  }

  /* The panel is inside a page, which cannot open an extension page itself.
   * Sending it here is the only route, and it keeps the deck one click from
   * where the words are saved rather than somewhere in the browser's menus. */
  /* Two reports from the page, both about what is playing rather than about
   * what the reader pressed. They are separate messages because they answer
   * different questions: one says this site is used this way, the other says
   * what is playing has changed. */
  if (message?.type === "sso:attached") {
    if (message.byHand) rememberChoice(sender, message).catch(() => {});
    rememberSite(sender).then(sendResponse, () => sendResponse({ ok: false }));
    return true;
  }

  if (message?.type === "sso:programme") {
    onProgrammeChange(sender, message.mark, message.again).then(sendResponse, (error) =>
      sendResponse({ ok: false, error: describe(error) }),
    );
    return true;
  }

  /* The page named the next programme. Warming it is a saving and never a
   * feature, so a failure is written down rather than shown: nothing on screen
   * depends on it, and the switch it would have shortened still works. Written
   * down and not swallowed, though - a prefetch that never runs looks exactly
   * like a prefetch that ran and did not help. */
  if (message?.type === "sso:warmNext") {
    warmNext(sender.tab?.id, message.next, Boolean(message.committed))
      .catch((error) => trace.record("warmNext", { next: message.next, error: describe(error) }))
      .then(() => sendResponse({ ok: true }));
    return true;
  }

  if (message?.type === "sso:openReport") {
    chrome.tabs
      .create({ url: chrome.runtime.getURL("src/report.html") })
      .then(() => sendResponse({ ok: true }), () => sendResponse({ ok: false }));
    return true;
  }

  if (message?.type === "sso:openOptions") {
    chrome.tabs
      .create({ url: chrome.runtime.getURL(`src/options.html${message.hash || ""}`) })
      .then(() => sendResponse({ ok: true }), () => sendResponse({ ok: false }));
    return true;
  }

  /* The tab's sound, for the frame whose film refused its own capture
   * (tab-ear.js says why). The readings and the end come from the offscreen
   * document, which names the frame they are for. */
  if (message?.type === "sso:tabEar") {
    const tabId = sender?.tab?.id;
    if (tabId == null) {
      sendResponse({ ok: false, reason: "not from a tab" });
      return false;
    }
    const work = message.op === "close" ? closeTabEar(tabId, "closed by the page").then(() => ({ ok: true })) : openTabEar(tabId, sender.frameId);
    work.then(sendResponse, (error) => sendResponse({ ok: false, reason: describe(error) }));
    return true;
  }
  // Only from an extension page - the offscreen document - never from a tab.
  if ((message?.type === "sso:tabEarReadings" || message?.type === "sso:tabEarEnded") && !sender?.tab) {
    const ended = message.type === "sso:tabEarEnded";
    send(message.tabId, message.frameId, { type: "sso:tabEar", event: ended ? "ended" : "readings", readings: message.readings, reason: message.reason });
    if (ended) trace.record("tabEar", { outcome: "ended", tabId: message.tabId, reason: message.reason });
    if (ended && message.remaining === 0) closeOffscreen().catch(() => {});
    return false;
  }
  // Opening the popup is an invocation, which is what a tab's ear waits for.
  if (message?.type === "sso:invoked" && !sender?.tab) {
    if (message.tabId != null) earIfWanted(message.tabId).catch(() => {});
    return false;
  }

  // The popup's buttons run the same paths as the keyboard shortcuts, so the
  // match-quality gate and error handling cannot drift between the two.
  if (message?.type === "sso:command") {
    runCommand(message.command)
      .then(() => sendResponse({ ok: true }))
      .catch((error) => sendResponse({ ok: false, error: describe(error) }));
    return true;
  }

  return false;
});

async function handleDaemonCall(op, args, sender) {
  switch (op) {
    case "health":
      return providerStatus();
    // "Check again", from the panel's status line: now, not from the probe's cache.
    case "daemonCheck":
      await daemonUp({ force: true });
      return presence();
    case "search": {
      const languages = args.languages?.length ? args.languages : await preferredLanguages();
      return search({ ...args, languages });
    }
    case "fetch": {
      if (!isPageFile(args.fileId)) return fetchSubtitle(args.fileId, args.context || {});
      const tab = await tabToDiagnose(args.tabId, sender);
      const status = tab?.id ? await tabStatus(tab.id) : null;
      return fetchPageSubtitle(tab?.id, status?.frameId ?? TOP_FRAME, args.fileId);
    }
    case "settings":
      return updateSettings(args.patch || {});

    /* The panel runs inside the player's frame, which on an embedded player can
     * see neither the page's metadata nor the episode list - and cannot reach
     * across the origin boundary to look. The worker can address every frame,
     * so the panel asks it, the way it already asks for everything else. */
    case "pageContext": {
      const tab = await tabToDiagnose(args.tabId, sender);
      if (!tab?.id) return { error: "no tab" };
      const status = await tabStatus(tab.id);
      return pageContextForTab(tab, status?.frameId ?? TOP_FRAME);
    }
    /* The panel's switch for this site. It asks the worker rather than reading
     * storage itself, because the panel runs inside the page - and inside an
     * embedded player that page is not the site the reader means. */
    case "autoSite": {
      const tab = await tabToDiagnose(args.tabId, sender);
      if (!tab?.url) return { origin: "", enabled: false };
      return { origin: originOf(tab.url), enabled: await autoSiteEnabled(tab.url) };
    }
    case "autoSiteSet": {
      const tab = await tabToDiagnose(args.tabId, sender);
      if (!tab?.url) return { origin: "", enabled: false };
      return setAutoSite(tab.url, args.enabled);
    }
    case "shownByHand": {
      const tab = await tabToDiagnose(args.tabId, sender);
      if (!tab?.url) return { message: "" };
      return { message: await shownByHand(tab, Boolean(args.visible)) };
    }

    case "sync":
      return syncNow();
    case "cacheList":
      return cacheEntries();
    case "cacheDelete":
      return cacheDelete(args.fileId);
    case "cacheClear":
      return cacheClear(args.options || {});

    /* Study operations answer from the worker without necessarily touching the
     * daemon, but they arrive on the same channel: the panel and the overlay
     * already have one way to ask the worker something, and a second one would
     * be two things to keep in step for no gain. */
    case "rank":
      return { ranks: await rank(args.words || [], args.language) };

    /* The other marking rule, and it is a different question from rarity
     * rather than a variant of it - see study/phrases.js. Here beside `rank`
     * for the same reason: one copy of a table behind a message rather than
     * one per frame of every open tab. */
    case "phrases":
      return Array.isArray(args.lines)
        ? { lines: await phrasesInLines(args.lines, args.language) }
        : { phrases: await phrasesIn(args.words || [], args.language) };
    case "lookup":
      return lookup({
        query: args.query,
        language: args.language,
        target: args.target,
        sentence: args.sentence,
        film: args.film,
        before: args.before,
        after: args.after,
      });
    /* Straight to the daemon rather than through study/lookup.js, because there
     * is no in-extension version of this to fall back to: glossing a word in
     * its line needs a model, and a model needs either a key or something
     * listening on this machine. Neither belongs in a content script. Down, and
     * every word simply falls back to being asked for one at a time. */
    case "gloss":
      /* Not caught here. Every other op lets a failure reach the dispatcher,
       * which answers {transportError} - and this one swallowed it into an
       * empty object, so a worker that could not be reached was recorded as a
       * daemon that answered nothing. That is the fourth of the four failures
       * the marks record exists to tell apart. See glossAhead in study.js. */
      return glossWords(args.items || [], args.language, args.target, args.film);

    /* A whole subtitle translated in the daemon, as a job. Daemon only: the
     * extension's own store has no model behind it, and a transport failure
     * comes back as the same { transportError } every other op reports. */
    case "translate":
      return translateStart(args.body || {});
    case "translateStatus":
      return translateStatus(String(args.job || ""), { cues: Boolean(args.cues) });
    case "translations":
      return translateList();
    case "translateResume":
      return translateResume(String(args.job || ""));
    case "translateCancel":
      return translateCancel(String(args.job || ""), { forget: Boolean(args.forget) });
    // Which languages the reader wants, in order, for the offer to name the
    // one that is missing. The worker owns the list; see preferredLanguages.
    case "languages":
      return { languages: await preferredLanguages() };
    case "lookupReady":
      return { dictionary: await canReachDictionary() };
    case "deckSave":
      return deck.save(args.entry || {});
    case "deckTerms":
      return { terms: await deck.terms() };
    case "deckList":
      return { entries: await deck.all() };
    case "deckRemove":
      return deck.remove(args.id);
    case "deckClear":
      return deck.clear();

    /* Diagnostics. `capture` runs a search, which is free; nothing here spends
     * download quota. */
    /* Which tab to diagnose, in the order of how sure we are:
     *
     *   an explicit id   the report page re-capturing the tab it is about
     *   the sender's tab the control panel, which is inside the page itself
     *   the active tab   anything else
     *
     * The active tab is the fallback rather than the rule because the two
     * surfaces that ask for this are both cases where it is wrong: the panel
     * lives in the page (so the sender is the answer, and it stays right if the
     * user switches tabs while it works) and the report page is a tab of its
     * own, where the active tab is the report rather than the film. */
    case "diagnose": {
      const tab = await tabToDiagnose(args.tabId, sender);
      if (!tab?.id) return { error: "that tab is gone" };
      await ensureInjected(tab.id);
      return capture(tab);
    }
    case "lastDiagnostic":
      return (await lastReport()) || { error: "nothing captured yet" };

    /* Kept as it happens, so a question about a page does not have to be
     * answered by asking somebody to make it go wrong again. See trace.js. */
    case "trace": {
      await trace.record(args.kind, await traceDetail(args, sender));
      return { ok: true };
    }
    case "traceLog":
      return { entries: await trace.entries(), state: await trace.state(), folder: trace.FOLDER };
    case "traceFlush":
      // force, because this one was asked for: if the daemon is down it writes
      // a file rather than reporting that it is still holding everything.
      return trace.flush({ force: Boolean(args.force) });
    case "traceClear":
      await trace.clear();
      return { ok: true };

    default:
      return { error: `unknown daemon operation: ${op}` };
  }
}

/* What a trace entry carries beyond what the page sent.
 *
 * Only the worker can address every frame, so the shape of the page - which
 * frame holds the film, what each one drew, what is covering it - is gathered
 * here rather than by whichever frame happened to raise the event. Everything
 * else is passed through as the page reported it.
 */
async function traceDetail(args, sender) {
  const tab = sender?.tab;
  const detail = { ...(args.detail || {}) };
  if (tab?.id != null) detail.tab = { id: tab.id, url: tab.url, title: tab.title };
  if (!args.frames) return detail;

  const frames = await chrome.webNavigation.getAllFrames({ tabId: tab.id }).catch(() => []);
  detail.frames = await Promise.all(
    (frames || []).map(async (frame) => {
      const seen = await chrome.tabs
        .sendMessage(tab.id, { type: "sso:diagnose" }, { frameId: frame.frameId })
        .catch(() => null);
      return {
        frameId: frame.frameId,
        parentFrameId: frame.parentFrameId,
        url: frame.url,
        reachable: Boolean(seen),
        report: seen,
      };
    }),
  );
  return detail;
}

// --- commands ---------------------------------------------------------------

/* One copy of the auto-attach decision, shared with the diagnostic report.
 * Registered rather than imported, because the planner lives here - the
 * alternative is an import cycle between this file and diagnose.js. */
usePlanner(planAutoAttach);

chrome.commands.onCommand.addListener(runCommand);

async function runCommand(command) {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) return;

  await ensureInjected(tab.id);

  const status = await tabStatus(tab.id);
  /* What the shortcut was asked for and what it found, before it acts. A
   * command that appears to do nothing is one of the two most common reports,
   * and the answer is nearly always in which frame the worker addressed. */
  trace.record("command", {
    command,
    tab: { id: tab.id, url: tab.url, title: tab.title },
    frameId: status?.frameId ?? null,
    chromeFrameId: status?.chromeFrameId ?? null,
    hasVideo: status?.hasVideo ?? false,
    attached: status?.attached ?? false,
    trackCount: status?.trackCount ?? 0,
  });
  const frameId = status?.frameId ?? TOP_FRAME;
  if (status?.listening?.tabEar === "wanted") openWantedEar(tab.id, frameId).catch(() => {});
  /* The panel opens where the controls are, which is not always where the
   * video is. Toasts deliberately stay in the video's frame: they only have to
   * be seen, and when a nested player goes fullscreen the top frame's document
   * is not being painted at all. */
  const panelFrame = status?.chromeFrameId ?? frameId;

  if (command === "toggle-panel") {
    const result = await send(tab.id, panelFrame, { type: "sso:togglePanel" });
    if (!result?.ok) {
      // Reaching here means the page refused injection, so there is nowhere to
      // draw a toast either. The badge is the only surface left.
      await flagBadge(tab.id, "!");
    }
  } else if (command === "toggle-overlay") {
    const result = await send(tab.id, frameId, { type: "sso:toggleVisible" });
    if (!result?.ok) await notify(tab.id, frameId, "Nothing attached yet");
    else await notify(tab.id, frameId, await shownByHand(tab, result.visible));
  } else if (command === "auto-attach") {
    // One shortcut, three states. With nothing attached it finds subtitles;
    // after that it toggles them off and on. Re-running the search on every
    // press would be both slower and useless - the subtitle is already there,
    // and there was previously no way to turn it off without a second binding
    // that Chrome may never have registered.
    if (status?.attached) {
      const result = await send(tab.id, frameId, { type: "sso:toggleVisible" });
      if (result?.ok) await notify(tab.id, frameId, await shownByHand(tab, result.visible));
      return;
    }
    /* The same key that turned them off turns them on, on a later video too:
     * pressed with nothing attached on a site switched off that way, it
     * finds subtitles for this video and switches the site back on. */
    if ((await autoSiteState(tab.url)) === "off") await notify(tab.id, frameId, await shownByHand(tab, true));
    await autoAttach(tab, frameId, status);
  }
}

/* How long to wait for a film to turn up, and how often to look.
 *
 * A page with a play button has a programme long before it has a picture, and
 * a stream produced as it is sent is not a film to this extension until enough
 * of it has arrived to be worth subtitling. Measured on the catalogue app,
 * same file and same machine: playable 409ms after pressing play on one run,
 * still not playable after five seconds on the next. Twenty seconds covers
 * both with room, and costs nothing when the film is already there.
 *
 * Only while the page says a film is coming. `videoComing` is a <video> of a
 * player's size that is simply too short so far, so a page with nothing to
 * subtitle is still refused at once rather than after a silent wait. */
const VIDEO_WAIT_MS = 20000;
const VIDEO_POLL_MS = 250;

async function waitForVideo(tabId, first) {
  if (first?.hasVideo) return first;
  let last = first;
  const until = Date.now() + VIDEO_WAIT_MS;
  while (Date.now() < until) {
    await new Promise((resume) => setTimeout(resume, VIDEO_POLL_MS));
    const status = await tabStatus(tabId);
    if (status) last = status;
    if (status?.hasVideo) return status;
    // The player went away while this waited - a page navigated, a preview
    // stopped. Nothing is coming, so stop waiting for it.
    if (status && !status.videoComing) return status;
  }
  return last;
}

/* Work out what auto-attach should do, without doing any of it.
 *
 * Split out from autoAttach so the diagnostic report can state what the
 * shortcut would do rather than re-deriving it. A second copy of this reasoning
 * would drift from the first, and a diagnostic that disagrees with the code it
 * describes is worse than no diagnostic - it sends the reader after the wrong
 * bug with a document backing them up.
 *
 * Searching costs nothing. Downloading does, and none happens here.
 */
/* Under this, an automatic run does not search.
 *
 * Prime Video plays a trailer in the hero of every detail page and of the
 * storefront, large enough and long enough to be the page's video, and each
 * one is a programme to the frame: on 2026-09-13, browsing between films,
 * the reader's log shows "Looking for subtitles…" and a plan for a trailer
 * three times in thirty seconds, two of them searched and attached from
 * OpenSubtitles - a download each, from a day's allowance of five or ten,
 * for ninety seconds of trailer nobody wanted subtitled - and the rest of
 * that morning's browse said "No video playing on this page" six times to
 * a reader who had asked nothing. OpenSubtitles indexes nothing under ten
 * minutes long, so for a short programme the search can only find the wrong
 * thing. What the page carries for it is still used: it is the page's own
 * file for the picture on screen, and it costs no allowance. A reader who
 * presses the shortcut on a short video is asking, and is searched for. */
const SHORT_PROGRAMME_S = 600;

async function planAutoAttach(tab, frameId, { unsearched = "", automatic = false, onSearch = null } = {}) {
  /* How long each step took, carried on every plan whichever way it returns.
   *
   * From 2026-11-09 the log put 16 to 120 seconds between "Looking for
   * subtitles…" and the plan on runs whose search, asked again by hand, took
   * one or two - and could not say which step held them. The `timing` line
   * (provider.js) splits the search; this splits the steps around it. */
  const ms = {};
  const step = async (name, work) => {
    const from = Date.now();
    try {
      return await work();
    } finally {
      ms[name] = Date.now() - from;
    }
  };
  const languages = await step("languages", () => preferredLanguages());
  /* Every frame contributes what it knows and the best of it is used. Prefer
   * what the page says it is over the tab title: Prime Video titles a detail
   * page "Prime Video: Crime 101"; og:title says "Crime 101". And prefer
   * whichever frame names the episode, which on an embedded player is often
   * the player's frame and nowhere else. */
  const context = await step("context", () => pageContextForTab(tab, frameId));
  const { title, year, season, episode, imdbId, altTitles } = context;

  /* On a site of its users' own videos, or a page this computer serves,
   * nothing is searched for unless the page says it is a film or an episode;
   * see USER_VIDEO_HOSTS and LOOPBACK_HOSTS. */
  if (automatic && !unsearched && !statesProgramme(context)) {
    const host = context?.host || "";
    if (USER_VIDEO_HOSTS.test(host)) unsearched = NOT_SEARCHED_SITE;
    // schema.org counts here: a tool does not describe itself to search engines.
    else if (LOOPBACK_HOSTS.test(host) && !/^json-ld/.test(context?.titleSource || "")) unsearched = NOT_SEARCHED_LOCAL;
  }

  /* What the page's own player was handed comes before any of that.
   *
   * A track the page carries is timed to this picture and named for the title
   * on screen, so neither of the questions the search can get wrong - which
   * episode, which release - is asked at all. Where it covers every preferred
   * language there is no search; where it covers the first and not the second,
   * the search runs for the second alone and is refused for exactly the
   * reasons an attach would be, because a second subtitle from the wrong
   * episode is the failure the refusals exist for. */
  const own = pageResults(await step("own", () => send(tab.id, frameId, { type: "sso:pageSubtitles", languages })), languages);
  const ownBest = pickBest(own, languages);
  const plan = {
    languages, title, year,
    titleSource: context?.titleSource ?? null,
    episodeSource: context?.episodeSource ?? null,
    context,
    own: own.map((result) => result.file_id),
    ms,
  };

  /* What the reader chose for this programme before, first; see CHOSEN_KEY.
   * With a file for every language there is nothing to search for. */
  const chosen = await step("chosen", () => chosenFor(context));
  if (chosen) {
    plan.chosen = Object.fromEntries(Object.entries(chosen).map(([language, choice]) => [language, choice.fileId]));
    const picks = languages.slice(0, 2).map((language) => chosenResult(chosen[language], language, { own, title }));
    if (picks.length && picks.every(Boolean)) {
      return {
        ...plan, decision: "attach", reason: "", query: title, threshold: 0,
        found: { results: own, used: { query: title } },
        best: picks[0], second: picks[1] || null, secondReason: "",
      };
    }
  }
  const withChosen = (made) => {
    if (!chosen || made.decision !== "attach") return made;
    const results = made.found?.results || [];
    const pick = (language, fallback) => chosenResult(chosen[language], language, { own, results, title }) || fallback;
    const best = pick(languages[0], made.best);
    const second = languages[1] ? pick(languages[1], made.second) : made.second;
    return { ...made, best, second, secondReason: second ? "" : made.secondReason };
  };
  if (ownBest) {
    const { result: ownSecond, reason } = pickSecondLanguage({
      results: own, languages, taken: ownBest.language, used: {}, resolved: true, threshold: 0, query: title,
    });
    if (ownSecond || languages.length < 2 || unsearched) {
      return withChosen({
        ...plan, decision: "attach", reason: "", query: title, threshold: 0,
        found: { results: own, used: { query: title } }, best: ownBest, second: ownSecond,
        secondReason: ownSecond ? reason : unsearched || reason,
      });
    }
  }
  if (unsearched) {
    return {
      ...plan, decision: "unsearched", reason: unsearched, query: title, threshold: 0,
      found: { results: own, used: { query: title } }, best: null, second: null, secondReason: "",
    };
  }

  await onSearch?.(context);
  const searched = await step("search", () => planFor({ title, year, season, episode, imdbId, altTitles, languages, context }));
  if (!ownBest) return withChosen({ ...searched, own: plan.own, chosen: plan.chosen, ms });
  if (searched.decision !== "attach") {
    return withChosen({
      ...plan, ...searched, decision: "attach", reason: "",
      best: ownBest, second: null, secondReason: `for the other language, ${searched.reason}`,
    });
  }
  const { result: second, reason: secondReason } = pickSecondLanguage({
    results: searched.found.results, languages, taken: ownBest.language,
    used: searched.found.used, resolved: Boolean(searched.found.resolved?.imdb_id),
    threshold: searched.threshold, query: searched.query,
    video: searched.video, first: ownBest,
    film: filmOf(searched.found, { title, year, altTitles, season, episode }),
  });
  return withChosen({ ...plan, ...searched, decision: "attach", reason: "", best: ownBest, second, secondReason });
}

/* One of the page's own tracks, fetched and read.
 *
 * The URL is asked for at the moment of fetching rather than carried in the
 * plan: it is signed, it expires, and the content script is the only place it
 * is held. No allowance is spent - this is the page's own CDN, not
 * OpenSubtitles - so nothing here reports one. */
async function fetchPageSubtitle(tabId, frameId, fileId, { primed = false } = {}) {
  // A translation is listed for the languages asked about; see translatedTracks.
  const translatedInto = /:([a-z]{2,3}):translated$/.exec(fileId)?.[1];
  const own = tabId != null ? await send(tabId, frameId, { type: "sso:pageSubtitles", languages: translatedInto ? [translatedInto] : [] }) : null;
  const track = own?.tracks?.find((candidate) => candidate.id === fileId);
  if (!track) return { error: "The page no longer offers that subtitle - play the video and try again" };
  /* Whether a YouTube file was asked for with the player's token: yes or no,
   * never the token. The list's own `pot` mark is written when a list is
   * first seen, which is before the token arrives, and until 2026-11-28 the
   * token was the page's and not the video's - so of the 59 files in the log
   * that came back empty "even with the token", nothing can say how many went
   * out with another video's. */
  const token = /\/api\/timedtext\b/.test(track.url || "") ? /[?&]pot=/.test(track.url) : undefined;
  let read;
  try {
    read = await readPageTrack(track);
  } catch (error) {
    trace.record("pageFetch", { fileId, format: track.format || "ttml", error: String(error?.message || error), primed, token });
    /* A YouTube video watched with captions off has made no token yet; its
     * player can be asked to, once. See prime in sites/youtube.js. */
    if (error?.needsToken && !primed && (await send(tabId, frameId, { type: "sso:primeCaptions", titleId: own.titleId }))?.ok) {
      return fetchPageSubtitle(tabId, frameId, fileId, { primed: true });
    }
    return { error: String(error?.message || error), sameForSite: Boolean(error?.sameForSite) };
  }
  const rendered = toJson(read.cues);
  trace.record("pageFetch", { fileId, ...read.note, cueCount: rendered.length, token });
  if (!rendered.length) return { error: "The page's own subtitle file had no lines this could read" };
  return {
    cues: rendered,
    meta: { file_id: fileId, language: track.language, cue_count: rendered.length, words: measure(rendered).words },
    from_cache: false,
    served_by: "page",
  };
}

/* Which files a programme should be given, and whether it should be given any.
 *
 * Split from the page-reading above it because `warmNext` asks the same
 * question about an episode nobody is watching yet, and the two must not be
 * able to answer it differently. A prefetch that ranked by its own rules would
 * download one file and the attach another - two units of a five-a-day
 * allowance spent to save nothing. Every refusal below is a refusal to
 * prefetch as much as it is a refusal to attach.
 */
async function planFor({
  title,
  year,
  season,
  episode,
  imdbId,
  altTitles = [],
  languages,
  context = null,
}) {
  /* An id, where the page announced one, is what turns the search from two
   * calls into one: the daemon resolves a title through /features before it
   * can search exactly, and an id it was given needs no resolving. It also
   * ends the whole class of wrong-film failures - "Prime Video: Crime 101"
   * returning Ekusute - because there is no fuzzy step left to be wrong. */
  /* And the other names the page gave for it, for the pages that have no id.
   * A film has one title per country and each upload carries whichever one the
   * uploader typed, so a search on the English name of a film finds a fraction
   * of the subtitles in another language. */
  const found = await search({
    title, year, season, episode, languages, imdb_id: imdbId, altTitles,
  });

  const plan = {
    languages,
    title,
    year,
    titleSource: context?.titleSource ?? null,
    episodeSource: context?.episodeSource ?? null,
    context,
    found,
  };

  if (found.error) return { ...plan, decision: "error", reason: found.error };

  const query = found.used?.query || title;
  const threshold = found.auto_attach_threshold ?? 0.75;
  /* Among the results that are this episode, when the search asked for one.
   *
   * pickBest ranks by language and then by score and does not look at the
   * episode at all, so on the one path where a resolved search comes back with
   * other instalments - the episode has no subtitles, so the daemon falls back
   * to the series as a whole - it could pick any of them. The second language
   * has filtered first all along; this is the same rule for the first. With
   * nothing left after the filter the old behaviour stands: rank everything,
   * and let the score below decide. */
  const forThis = forEpisode(found.results, found.used);
  /* What the page says about the picture, so the right cut wins among the
   * files that are this programme. In the plan as well, because "it picked the
   * theatrical cut for a director's-cut video" is only answerable from the log
   * if the log says what the video was. */
  const video = videoRelease(context, { host: context?.host });
  // What the film is, for refusing a file whose release names another; see namesAnotherFilm.
  const film = filmOf(found, { title, year, altTitles, season, episode });
  const best = pickBest(forThis.length ? forThis : found.results, languages, { video, threshold, film });
  Object.assign(plan, { query, threshold, best, video });

  if (!best) {
    return { ...plan, decision: "nothing-found", reason: `No subtitles found for "${query}"` };
  }
  const another = namesAnotherFilm(best.release, film);
  if (another) {
    return { ...plan, best: null, decision: "too-weak", reason: `The only ${best.language?.toUpperCase()} subtitle found is named for ${another} - pick one in the panel` };
  }
  if (best.foreign_parts_only) {
    const why = onlyForeignParts(best.language);
    return { ...plan, best: null, decision: "too-weak", reason: `${why[0].toUpperCase()}${why.slice(1)} - pick one in the panel` };
  }

  /* A series whose episode nobody could name is not a confident match, whatever
   * the title scored.
   *
   * Measured on one: the title resolves perfectly, fifty results come back
   * spanning four seasons, and twenty-six of them share the winning score - so
   * the tiebreaks decide which episode gets downloaded, and those are language
   * and whether a file is already on disk. Neither knows what is on screen. The
   * result is a subtitle for the right series and the wrong episode, which is
   * indistinguishable from one that has drifted and sends the viewer looking at
   * the timing for an hour.
   *
   * So it refuses, exactly as it does for a film that matched badly, and for
   * the same reason: it will not spend a download on a guess. */
  const wantsEpisode = /tv|show|series|episode/i.test(found.resolved?.type || "");
  const askedEpisode = found.used?.season != null || found.used?.episode != null;
  if (wantsEpisode && !askedEpisode) {
    /* What the daemon remembers fetching for this show, when the page says
     * nothing. Still a refusal - a guess this good is still a guess and the
     * download is not spent on it - but the panel opens with the next episode
     * one click away rather than a box to type it into. */
    const pad = (n) => String(n).padStart(2, "0");
    const last = found.last_episode;
    const next = found.next_episode;
    const offer =
      last && next
        ? ` — the last one fetched for it was S${pad(last.season)}E${pad(last.episode)}; the panel offers S${pad(next.season)}E${pad(next.episode)}`
        : " — pick one in the panel";
    return {
      ...plan,
      decision: "unknown-episode",
      reason: `"${query}" is a series and nothing on the page says which episode${offer}`,
    };
  }

  /* Refuse to spend a download on something that does not look like what was
   * asked for. Searching "Prime Video: Crime 101" once returned "Ekusute" and
   * "Major Crimes", both of which were downloaded and displayed because
   * nothing checked. Open the panel instead and let a human decide.
   *
   * ...but not when the daemon already answered that question, and better.
   *
   * `match_score` compares the query against the uploader's own movie_name and
   * release string. That is the only guard there is on the fuzzy path, where
   * the search was `query=` and OpenSubtitles will confidently return an
   * unrelated film. It is not a guard at all once the title has RESOLVED: the
   * index matched the title at this very threshold, the search then went out by
   * the feature's own id with the season and episode on it, and every row that
   * came back is that programme by construction. What the score measures there
   * is how an uploader chose to name their file.
   *
   * Measured on The Americans, from the log on 2026-08-23. Season 3 episode 13
   * resolved to tt2149175 with no rivals, and all seven results were S03E13 -
   * every one of them refused at 0.70. Episode 12 the same day attached at 0.85,
   * and the whole of the difference is that one uploader had called their file
   * "The Americans S03E12" while the rest carried a release name: "The
   * Americans - S03E13  March 8, 1983" has three words after the series name,
   * "I Am Abassin Zadran" has four, and the coverage term divides by them. So
   * the gate was passing or failing on the length of the episode's title.
   *
   * The same argument was already written down one function over, for the
   * second language of a pair, and acted on there. This is it applied to the
   * first.
   *
   * What it gives up: a title that resolves to the WRONG programme is now
   * attached without a second opinion. The second opinion was worth nothing -
   * the release names of the wrong programme describe the wrong programme, and
   * score exactly as well as the right one's would. `ambiguous_title` is the
   * case where the daemon says it could not tell two titles apart, and there
   * the score still decides.
   *
   * `identified` carries all of that, and is set on every row by the provider
   * rather than worked out here: the panel asks the same question of the same
   * rows, in a process this module cannot be imported into. */
  if (!best.identified && (best.match_score ?? 0) < threshold) {
    return {
      ...plan,
      decision: "too-weak",
      reason: `Nothing matched "${query}" well — pick one in the panel`,
    };
  }

  /* The second language, if one is configured and the search turned up a good
   * enough match for it.
   *
   * Never the file already going into the first slot. pickBest ranks by
   * language before anything else, so `best` is normally in the first preferred
   * language and this looks at the rest - but when the search finds nothing at
   * all in that language, `best` falls through to the second one, and the old
   * code then picked the very same file again. The result was one subtitle in
   * both boxes, on top of itself, which reads as the pair being broken rather
   * than as one language being unavailable.
   *
   * So the second is chosen from the languages `best` did not take. A pair is
   * two languages; two files in one language is not a lesser version of that,
   * it is a different thing nobody asked for. */
  /* The second language, and why there is not one. The rule lives beside
   * pickBest in daemon.js, where it can be tested without a browser. */
  const { result: second, reason: secondReason } = pickSecondLanguage({
    results: found.results,
    languages,
    taken: best.language,
    used: found.used,
    resolved: Boolean(found.resolved?.imdb_id),
    threshold,
    query,
    video,
    first: best,
    film,
  });

  return { ...plan, second, secondReason, decision: "attach", reason: "" };
}

/* The film a search is for: what it resolved to, else what the page said. */
function filmOf(found, { title, year, altTitles = [], season = null, episode = null }) {
  return {
    title: found?.resolved?.title || title || "",
    year: found?.resolved?.year ?? year ?? null,
    altTitles,
    season: found?.used?.season ?? season,
    episode: found?.used?.episode ?? episode,
  };
}

/* --- the next episode, before anybody asks for it ---------------------------
 *
 * A page that announces `upNext` has said which programme follows the one
 * playing, and a reader watching a series watches it. Everything an episode
 * switch spends can be spent early: measured over the twelve switches in the
 * running log since the announcement contract landed, "Looking for subtitles"
 * to both subtitles up runs 10 to 37 seconds with a median around 18, and a
 * typical one is 3s of search, 3s for the first download, 6s for the second
 * and 4s to line the pair up. Only the last of those needs the film to exist.
 *
 * Two depths, because the two halves are metered differently.
 *
 * - **The search** goes out as soon as the page names the next programme.
 *   OpenSubtitles does not meter searching, the daemon caches an answer for six
 *   hours, and forty minutes of film is well inside that.
 * - **The downloads** wait for two things. The content script holds the first,
 *   the middle of the current film, which is where the next episode stops being
 *   a guess. This holds the second: the day's allowance is five downloads
 *   anonymously and ten with an account, a pair costs two, and a reader must
 *   not find the episode they actually chose refused because two were spent on
 *   one they did not. So the last download to report an allowance has to have
 *   left more than a pair spare.
 *
 * `allowanceLeft` is only ever what the last download said, which is a floor
 * rather than a reading: a cache hit costs nothing and reports nothing, so the
 * number can only be stale in the safe direction for a while and is unknown
 * until something has been downloaded at all. Unknown means no prefetching,
 * which is the right answer for a first run and for the extension's own path
 * when the daemon is not there to report one.
 */
const PREFETCH_RESERVE = 2;
const warmedFor = new Map();
let allowanceLeft = null;

function noteAllowance(response) {
  const left = Number(response?.remaining_quota);
  if (Number.isFinite(left)) allowanceLeft = left;
}

async function warmNext(tabId, next, committed) {
  if (!tabId || !next?.title) return;
  /* Keyed by depth as well as by programme: warming the search and then
   * warming the downloads are two asks about the same episode, and without the
   * depth the second would look like the first already answered. */
  const key = [
    next.imdb || "", next.title, next.year ?? "", next.season ?? "", next.episode ?? "",
    committed ? "downloads" : "search",
  ].join("|");
  if (warmedFor.get(tabId) === key) return;
  warmedFor.set(tabId, key);

  /* A page carrying its own subtitles for this episode will carry them for
   * the next, and they cannot be had before it plays. A download warmed now
   * would lose to them at the attach - allowance spent to save nothing. */
  const playing = await tabStatus(tabId);
  if (playing?.tracks?.some((track) => track.attached && isPageFile(track.fileId))) {
    trace.record("warmNext", { tabId, next, committed, decision: "page-provides", reason: "the page carries its own subtitles" });
    return;
  }

  const languages = await preferredLanguages();
  const plan = await planFor({
    title: next.title,
    year: next.year,
    season: next.season,
    episode: next.episode,
    imdbId: next.imdb,
    altTitles: next.altTitles || [],
    languages,
  });

  /* Every refusal planFor can make is a refusal here too, and deliberately the
   * same one. A prefetch that downloaded what the attach would decline is two
   * units of the allowance spent to save nothing. */
  const files = plan.decision === "attach" ? [plan.best, plan.second].filter(Boolean) : [];
  const spare = allowanceLeft !== null && allowanceLeft > PREFETCH_RESERVE;
  const wanted = committed && spare ? files.filter((file) => !file.cached) : [];

  /* Traced whether or not anything was fetched, because "the switch was slow"
   * and "the prefetch declined and here is which of the three gates said so"
   * are the same question asked from the two ends. */
  trace.record("warmNext", {
    tabId,
    next,
    committed,
    decision: plan.decision,
    reason: plan.reason || "",
    allowanceLeft,
    held: files.filter((file) => file.cached).map((file) => file.file_id),
    downloading: wanted.map((file) => file.file_id),
  });

  for (const file of wanted) {
    const got = await fetchSubtitle(file.file_id, subtitleContext(file, plan.found.resolved));
    noteAllowance(got);
    /* A wall does not heal on the next one, and of everything that asks for a
     * download this has the least right to keep asking. */
    if (got.error) break;
  }
}

/* "No video playing on this page" is an answer, and an automatic run was not
 * a question. A trailer that ended while its plan was being made, a preview
 * the page swapped out, a player torn down by a navigation: the frame said
 * "programme" and by the time this looked there was nothing to put a subtitle
 * on. The reader pressed nothing and is told nothing; the log gets the line.
 * The shortcut and the toolbar keep the toast, because there somebody asked. */
async function noVideo(tab, frameId, automatic, when) {
  if (automatic) trace.record("autoAttach", { frameId, skipped: "no video", when });
  else await notify(tab.id, frameId, "No video playing on this page");
}

/* One run per tab at a time.
 *
 * A press of the shortcut while a run for this tab is still working - the
 * page's own file being made, a download - is the reader asking where it is,
 * not asking for a second run. Reported on The Matrix, 2026-10-24: three
 * presses in 26 seconds, three runs, and all three landed in the same second,
 * each saying "Subtitle on" twice. A new programme does get a run of its own;
 * the frame refuses whatever the older one still sends (see attach in
 * content.js). */
const autoRuns = new Map(); // tabId -> { startedAt }

async function autoAttach(tab, frameId, status, options = {}) {
  /* A press while a run works is told to wait. A new programme is not: its
   * run is the one that matters, and the older one's subtitles are refused by
   * the frame anyway ("another programme since"). Turned away here, the new
   * programme had been marked as handled already, so nothing ever searched
   * for it - a "Looking for subtitles…" and then nothing. */
  if (autoRuns.has(tab.id) && !options.replacing && !options.automatic) {
    await notify(tab.id, frameId, "Still looking - the search already started has not finished");
    return;
  }
  /* Wall time, because the frame compares it with its own. A run made again
   * for the same programme counts from the first one, so it gives way to
   * whatever the reader has chosen since then. */
  const run = { startedAt: options.since || Date.now() };
  autoRuns.set(tab.id, run);
  try {
    await runAutoAttach(tab, frameId, status, options, run);
  } finally {
    if (autoRuns.get(tab.id) === run) autoRuns.delete(tab.id);
  }
}

async function runAutoAttach(tab, frameId, status, { replacing = false, automatic = false, quiet = false } = {}, run) {
  /* On a site the reader has never decided about, a run that puts nothing up
   * says nothing either; see AUTO_SITES_KEY. Written down instead. */
  const say = (where, message) =>
    quiet ? trace.record("autoAttach", { frameId: where, quiet: message }) : notify(tab.id, where, message);
  /* What a site does to every programme is said to an automatic run once a
   * browser session for that site, and written down after. Read out of the
   * log on 2026-10-25: since 2026-09-15 YouTube had shown "The page sent an
   * empty file" 134 times, one for nearly every video, and for 118 of them
   * the page's list had no token before the message or in the two minutes
   * after - the reader keeps the player's captions off, and was told so on
   * every video. A short programme never searched is the same kind of thing.
   * A file refused with the token is not (see readPageTrack), and is said
   * every time. A press is a question, and is always answered. */
  const sayForSite = async (where, message, tell = say) => {
    if (automatic && !(await firstThisSession(originOf(tab.url), message))) {
      trace.record("autoAttach", { frameId: where, toldThisSession: message });
      return;
    }
    await tell(where, message);
  };
  /* No film, and the page itself says none is on its way.
   *
   * Refused here rather than after the search, and not inside the try below:
   * a search that fails for its own reasons would otherwise report ITS error
   * for a page that simply has nothing to subtitle, which is how this first
   * came back wrong - "Something went wrong" where "No video playing on this
   * page" is the whole answer. */
  if (status && !status.hasVideo && !status.videoComing) {
    await noVideo(tab, frameId, automatic, "before");
    return;
  }
  /* Why an automatic run searches for nothing, or "" when it searches: a
   * trailer (SHORT_PROGRAMME_S) or a preview on a site's front page
   * (onFrontPage in content.js). Decided on the status the frame sent with the
   * programme, so neither gets a "Looking for subtitles…" either. */
  const unsearched = !automatic
    ? ""
    : Number.isFinite(status?.seconds) && status.seconds < SHORT_PROGRAMME_S
      ? NOT_SEARCHED_SHORT
      : status?.frontPage
        ? NOT_SEARCHED_FRONT
        : "";

  try {
    /* The search needs the page, not the picture.
     *
     * This used to read hasVideo once, up here, and give up for good if the
     * film had not started - which on a page with a play button is every time,
     * and a few hundred milliseconds after pressing play is most times. What
     * it cost was the whole feature: "it fails to find subtitles, and even
     * video for a while - I need to try multiple times".
     *
     * Nothing about finding a subtitle needs a video. The title, the season
     * and the episode are on the page before anything plays, so the search
     * starts now and the wait for a film is spent on it rather than in front
     * of it. By the time a download is back there is nearly always somewhere
     * to put it. */
    const film = waitForVideo(tab.id, status);
    // A press is answered at once.
    if (!automatic) await notify(tab.id, frameId, "Looking for subtitles…");

    /* A run nobody asked for says it is looking only once it is about to
     * search: a page whose own file covers it needs no "looking". */
    const onSearch = async () => {
      if (automatic && !quiet) await notify(tab.id, frameId, "Looking for subtitles…");
    };
    const plan = await planAutoAttach(tab, frameId, { unsearched, automatic, onSearch });
    // The whole decision, including the results it ranked, so "it picked the
    // wrong subtitle" can be answered without running the search again.
    trace.record("autoAttach", { frameId, plan });
    // Nothing searched and nothing of the page's own for it: there is nothing
    // to say - the plan line says why.
    if (plan.decision === "unsearched") return;

    /* Before any of the plan is acted on, including the branches that open the
     * panel: a page with no film is not a page to ask somebody to choose a
     * subtitle for. The frame is re-read from the answer, because the film may
     * have appeared in one that had nothing in it when this started. */
    const ready = await film;
    if (!ready?.hasVideo) {
      await noVideo(tab, ready?.frameId ?? frameId, automatic, "after");
      return;
    }
    frameId = ready.frameId ?? frameId;
    status = ready;

    if (plan.decision === "error" || plan.decision === "nothing-found") {
      await say(frameId, plan.reason);
      return;
    }

    // Both of these mean "a human has to choose", so both open the panel -
    // in the frame that draws it, which on a nested player is not this one.
    // Not where nobody asked: a long video on a site never used for this is
    // not a reason to open a window over it.
    if (plan.decision === "too-weak" || plan.decision === "unknown-episode") {
      if (!quiet) await send(tab.id, status?.chromeFrameId ?? frameId, { type: "sso:togglePanel" });
      await say(frameId, plan.reason);
      return;
    }

    const { best, second, found, secondReason } = plan;

    /* The second is tried whatever the first did.
     *
     * `return` here meant one failed download cost both subtitles, and the
     * second one is a different file - often a different language, sometimes
     * already in the cache - so there was no reason for it to share the first
     * one's luck. Reported as "sometimes it fails to put both of them
     * correctly". Each says for itself what went wrong; putUp marks the
     * second so two failures do not read as one repeated. */
    const fit = { filmSeconds: status?.seconds, say, sayForSite, run };
    /* Both files are fetched at once, and each goes up when it is in hand.
     *
     * One after the other, the second language waited for the first even
     * when the first was the slow one: the catalogue app made its own English
     * file in forty seconds while the Turkish one was already on disk, and
     * the reader looked at no subtitles at all for the forty. The lead still
     * goes first when both are ready, so the follower is lined up against it;
     * a lead still on its way holds the other back for LEAD_FIRST_MS at most,
     * and arriving later it is the reference anyway (attach in content.js). */
    const leadFile = fetchFor(tab, frameId, best, found);
    const otherFile = second ? fetchFor(tab, frameId, second, found) : null;

    /* The moment the last programme's subtitles stop being the best thing on
     * screen: one of the new files is in hand and fits this film. Finding a
     * result was the old moment, and a download that then failed - the day's
     * limit, the network - left the reader with no subtitles at all.
     *
     * Both slots, not only the ones about to be filled - a pair replaced by a
     * single language would otherwise leave the other slot holding the last
     * episode. */
    if (replacing) {
      const usable = (result, file) =>
        file.then((subtitle) => (subtitle.error || tooLong(result, subtitle, fit.filmSeconds) ? Promise.reject(subtitle) : subtitle));
      const files = [usable(best, leadFile), ...(second ? [usable(second, otherFile)] : [])];
      if (await Promise.any(files).then(() => true, () => false)) {
        await send(tab.id, frameId, { type: "sso:detach", automatic: run });
      }
    }
    const leadUp = leadFile.then((subtitle) => putUp(tab, frameId, best, subtitle, 0, fit));

    /* The second language, chosen by planAutoAttach above.
     *
     * This is where dual subtitles stop being a thing you assemble by hand: the
     * languages are already in preferences, best-first, and the search already
     * asked for all of them.
     *
     * Silence was the wrong answer when it does not arrive. Reported: "either
     * TR or both TR+EN are not loaded, I need to add manually each time" - and
     * with nothing said, a pair that came back as one subtitle is
     * indistinguishable from the feature being broken. It says which language
     * it could not fill and why, so the next move is obvious. */
    if (second) {
      const subtitle = await otherFile;
      await Promise.race([leadUp, new Promise((resolve) => setTimeout(resolve, LEAD_FIRST_MS))]);
      await putUp(tab, frameId, second, subtitle, 1, fit);
    } else if (secondReason) {
      const only = `Only ${best.language?.toUpperCase() || "one"}: ${secondReason}`;
      const tell = (where, message) => notify(tab.id, where, message);
      await (NOT_SEARCHED.includes(secondReason) ? sayForSite(frameId, only, tell) : tell(frameId, only));
    }
    await leadUp;
  } catch (error) {
    await say(frameId, describe(error));
  }
}

/* A subtitle whose lines run well past the end of the video is for something
 * longer: a film's subtitle on a twenty-minute review of it, which is the
 * shape a match by title takes on a site that is not a cinema. The bar leaves
 * room for a longer cut of the same film - Zodiac's director's cut is four and
 * a half minutes over its theatrical one - and is only asked where the video's
 * length is believed at all. */
const LONGER_THAN_FILM = (filmSeconds) => filmSeconds * 1.15 + 120;

const LEAD_FIRST_MS = 1500;

const lastSecond = (subtitle) => Math.max(0, ...(subtitle.cues || []).map((cue) => cue.end || 0)) / 1000;
// Only a download: the page's own file is cut to its own video.
const tooLong = (result, subtitle, filmSeconds) =>
  !isPageFile(result.file_id) && Number.isFinite(filmSeconds) && filmSeconds > 0 && lastSecond(subtitle) > LONGER_THAN_FILM(filmSeconds);

const NOT_SEARCHED_SHORT = "not searched for - the programme is shorter than ten minutes";
const NOT_SEARCHED_FRONT = "not searched for - a preview on the site's front page";
const NOT_SEARCHED_SITE = "not searched for - OpenSubtitles has films and series, not this site's videos";
const NOT_SEARCHED_LOCAL = "not searched for - a page on this computer that names no film";
const NOT_SEARCHED = [NOT_SEARCHED_SHORT, NOT_SEARCHED_FRONT, NOT_SEARCHED_SITE, NOT_SEARCHED_LOCAL];

/* Sites whose videos are their users' own. A title there is a video's title,
 * not a film's, and OpenSubtitles holds films and series, so a search of it
 * can only miss or, worse, match a film by a word. Read out of the running log
 * from 2026-11-11 to 11-28: YouTube alone showed 110 messages saying a
 * language could not be found for a product review or a talk, and YouTube
 * Studio and Drive pages were searched by their headings. A page there that
 * states a film or an episode is still searched, and a press always searches. */
const USER_VIDEO_HOSTS = /(^|\.)(youtube\.com|youtu\.be|youtube-nocookie\.com|instagram\.com|tiktok\.com|x\.com|twitter\.com|facebook\.com|linkedin\.com|reddit\.com|pinterest\.[a-z.]+|loom\.com|vimeo\.com|drive\.google\.com|docs\.google\.com)$/;

/* Pages this computer serves are mostly the reader's own tools, where a
 * preview video makes the heading look like a title. In the running log from
 * 11-21 to 11-29, 29 automatic plans on 127.0.0.1 read an h1, and 16 of them
 * ended asking the reader to pick a subtitle for "Onay bekleyenler". A local
 * player that says what it plays, in its announcement or in schema.org, is
 * searched as before: the catalogue app announces every film. */
const LOOPBACK_HOSTS = /^(localhost|127(\.\d+){3}|\[::1\])$|\.localhost$/;

const statesProgramme = (context) =>
  Boolean(context?.announced || context?.imdbId || context?.season != null || context?.episode != null);

/* Said once a browser session per site; see sayForSite in runAutoAttach.
 * Session storage, because the worker sleeps between videos and a set held
 * in memory would be forgotten every time it did. */
const TOLD_KEY = "sso:toldThisSession";
let toldTurn = Promise.resolve();

function firstThisSession(origin, message) {
  const turn = toldTurn.then(async () => {
    const key = `${origin} ${message}`;
    const told = (await chrome.storage.session.get(TOLD_KEY))[TOLD_KEY] || {};
    if (told[key]) return false;
    told[key] = Date.now();
    await chrome.storage.session.set({ [TOLD_KEY]: told });
    return true;
  });
  toldTurn = turn.catch(() => {});
  // Storage that cannot be read is no reason to keep a failure quiet.
  return turn.catch(() => true);
}

/* One result's file: the page's own, or a download. A failure is an answer
 * with `error`, never a throw, because two of these run side by side. */
async function fetchFor(tab, frameId, result, found) {
  try {
    const subtitle = isPageFile(result.file_id)
      ? await fetchPageSubtitle(tab.id, frameId, result.file_id)
      : await fetchSubtitle(result.file_id, subtitleContext(result, found?.resolved));
    // What the day's allowance is down to, which is what decides whether the
    // next episode may be fetched before it is asked for. See warmNext.
    noteAllowance(subtitle);
    return subtitle;
  } catch (error) {
    return { error: describe(error) };
  }
}

/** Put one fetched file on the named track. False if it did not land. */
async function putUp(tab, frameId, result, subtitle, slot, { filmSeconds = null, say = null, sayForSite = null, run = null } = {}) {
  const tell = say || ((where, message) => notify(tab.id, where, message));
  if (subtitle.error) {
    /* A failure on the second subtitle is a note, not an error: the first one
     * is already on screen and the film is watchable. Saying "download failed"
     * with subtitles running would read as though nothing had worked. */
    const prefix = slot > 0 ? "Second subtitle: " : "";
    await (subtitle.sameForSite && sayForSite ? sayForSite : tell)(
      frameId,
      subtitle.quota_exceeded
        ? `${prefix}daily download limit reached - pick something already cached`
        : `${prefix}${subtitle.error}`,
    );
    return false;
  }
  if (tooLong(result, subtitle, filmSeconds)) {
    const lastS = lastSecond(subtitle);
    trace.record("autoAttach", { frameId, rejected: "longer than the video", fileId: result.file_id, lastS: Math.round(lastS), filmSeconds: Math.round(filmSeconds) });
    await tell(frameId, `Not put up: that subtitle runs ${Math.round(lastS / 60)} minutes, and this video ${Math.round(filmSeconds / 60)}`);
    return false;
  }

  const put = await attachToTab(tab.id, {
    cues: subtitle.cues,
    label: `${result.language.toUpperCase()} · ${result.release || result.movie_name}`,
    fileId: result.file_id,
    language: result.language,
    slot,
    automatic: run,
  });
  // The reader chose for this slot while the run worked; the frame wrote down why.
  return !put?.refused;
}

// --- helpers ----------------------------------------------------------------

function describe(error) {
  if (error instanceof DaemonDownError) return error.message;
  return error?.message || "Something went wrong";
}

async function tabToDiagnose(tabId, sender) {
  if (tabId != null) {
    return chrome.tabs.get(Number(tabId)).catch(() => null);
  }
  if (sender?.tab?.id != null) return sender.tab;
  const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
  return active || null;
}

/* Self-heal a tab whose content script predates the current version, or has
 * none because the tab was open before the extension was installed. Cheap: one
 * message round trip when everything is already in place. */
async function ensureInjected(tabId) {
  try {
    const alive = await chrome.tabs.sendMessage(tabId, { type: "sso:ping" });
    if (alive?.version === chrome.runtime.getManifest().version) return true;
  } catch {
    // No content script at all, or it is old enough to not know about ping.
  }
  return inject(tabId);
}

/* An invocation on a tab whose film is waiting to be heard opens its ear,
 * and tells the frame. */
async function earIfWanted(tabId) {
  const status = await tabStatus(tabId);
  if (status?.listening?.tabEar === "wanted") await openWantedEar(tabId, status.frameId ?? TOP_FRAME);
}

async function openWantedEar(tabId, frameId) {
  const opened = await openTabEar(tabId, frameId);
  trace.record("tabEar", { outcome: opened?.ok ? "open" : "refused", tabId, frameId, reason: opened?.reason, state: opened?.state, settings: opened?.settings });
  if (opened?.ok) await send(tabId, frameId, { type: "sso:tabEar", event: "open", ...opened });
}


async function send(tabId, frameId, message) {
  try {
    return await chrome.tabs.sendMessage(tabId, message, { frameId });
  } catch {
    return null;
  }
}

/* Status goes through the content script's toast rather than chrome.notifications
 * so it lands on top of the video, including in fullscreen, where a system
 * notification would not be seen. */
async function notify(tabId, frameId, message) {
  await send(tabId, frameId, { type: "sso:toast", message });
}

/* Last-resort feedback for pages the extension cannot draw on at all, so a
 * keypress is never answered with complete silence. */
async function flagBadge(tabId, text) {
  try {
    await chrome.action.setBadgeText({ tabId, text });
    await chrome.action.setBadgeBackgroundColor({ tabId, color: "#c2503f" });
    /* null, not "": a tab's own text outranks the global badge, and only null
     * hands the tab back to it. With "" a tab that had ever been flagged went
     * on showing an empty badge over the daemon's "!" until it was closed.
     * https://developer.chrome.com/docs/extensions/reference/api/action#method-setBadgeText */
    setTimeout(() => chrome.action.setBadgeText({ tabId, text: null }).catch(() => {}), 4000);
  } catch {
    // Tab closed.
  }
}
