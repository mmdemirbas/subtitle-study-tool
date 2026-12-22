/* Popup: status and a launcher.
 *
 * Searching, timing and appearance all live in the in-page control panel
 * instead of here, for one reason: a toolbar popup cannot be opened while the
 * page is fullscreen, which is exactly when those controls are wanted. Keeping
 * a second search UI here would also mean maintaining two of everything.
 */

import { reportPageErrors } from "./page-errors.js";

// Everything else records its failures; these pages did not. See page-errors.js.
reportPageErrors("popup");


// tabStatus asks the tab's frames, not the daemon - see the note in init().
import { tabStatus } from "./daemon.js";

const ui = {
  daemonState: document.getElementById("daemon-state"),
  daemonNote: document.getElementById("daemon-note"),
  daemonNoteHead: document.getElementById("daemon-note-head"),
  daemonNoteText: document.getElementById("daemon-note-text"),
  daemonNoteHint: document.getElementById("daemon-note-hint"),
  blocker: document.getElementById("blocker"),
  blockerMessage: document.getElementById("blocker-message"),
  blockerHint: document.getElementById("blocker-hint"),
  main: document.getElementById("main"),
  pageState: document.getElementById("page-state"),
  attached: document.getElementById("attached"),
  blockerActions: document.getElementById("blocker-actions"),
  blockerSettings: document.getElementById("blocker-settings"),
  autoRow: document.getElementById("auto-row"),
  auto: document.getElementById("auto"),
  autoOrigin: document.getElementById("auto-origin"),
  settings: document.getElementById("settings"),
  find: document.getElementById("find"),
  panel: document.getElementById("panel"),
  toggle: document.getElementById("toggle"),
  diagnose: document.getElementById("diagnose"),
  diagnoseNote: document.getElementById("diagnose-note"),
  shortcuts: document.getElementById("shortcuts"),
  editShortcuts: document.getElementById("edit-shortcuts"),
};

// Written by the worker's daemon-watch.js; read by showDaemon below.
const PRESENCE_KEY = "sso:daemonPresence";

const session = { tab: null, frameId: 0 };

/* Run a click handler that awaits something, and say so when it fails.
 *
 * chrome.runtime.sendMessage rejects on a channel failure - the extension
 * reloaded under this popup, a worker that threw while starting - and an async
 * click handler drops that rejection on the floor. The popup then closes, or
 * does not, with nothing said. */
const onClick = (node, work) =>
  node.addEventListener("click", () => {
    Promise.resolve()
      .then(work)
      .catch((error) => {
        ui.diagnoseNote.hidden = false;
        ui.diagnoseNote.textContent = String(error?.message || error);
      });
  });

init().catch((error) => block(error?.message || "Something went wrong.", ""));

async function init() {
  [session.tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!session.tab?.id) return block("No active tab.", "");
  // The popup opening is an invocation: a film waiting to be heard can be now.
  chrome.runtime.sendMessage({ type: "sso:invoked", tabId: session.tab.id }).catch(() => {});

  await renderShortcuts();

  /* Through the worker, which asks whichever side can answer - not the daemon.
   *
   * The daemon is optional: the extension does the same work itself when
   * nothing is listening, and that is the ordinary case. Every button below
   * already goes through the worker for exactly that reason, so asking the
   * daemon directly here blocked the whole popup on a helper none of them
   * need. Observed with a foreign server holding 8791: the popup said "the
   * subtitle daemon is not running", hid Find, Control panel, Hide and
   * Diagnose, and offered advice - run.sh - that fails on an occupied port.
   *
   * What is still worth blocking on is a missing API key, because then nothing
   * can be FOUND on either side. The advice differs by side, since the daemon
   * reads a file and the extension reads its own options. */
  const config = await chrome.runtime.sendMessage({ type: "sso:daemon", op: "health" });
  // That call looked at the daemon, so what is stored is the answer as of now.
  showDaemon((await chrome.storage.local.get(PRESENCE_KEY).catch(() => ({})))[PRESENCE_KEY]);
  if (!config || config.transportError) {
    return block(config?.transportError || "Could not reach the extension's service worker.", "");
  }

  /* "ready", with what that buys behind it. "signed in" and "anonymous" were
   * the daemon's words for an OpenSubtitles account, and read as being signed
   * in or out of the extension. */
  setPill(config.has_api_key ? "ready" : "no API key", config.has_api_key ? "pill--ok" : "pill--bad");
  ui.daemonState.title = !config.has_api_key
    ? ""
    : config.authenticated
      ? "Signed in to OpenSubtitles: 10 downloads a day"
      : "OpenSubtitles key without a login: 5 downloads a day";

  if (!config.has_api_key) {
    // The daemon reads a file and the extension its own settings page.
    return config.daemon_running
      ? block(
          "The subtitle daemon has no OpenSubtitles API key. Put one in its config.local.json:",
          "cd subtitle-study-tool/subtitle-daemon\ncp config.example.json config.local.json",
        )
      : block("Subtitles are found on OpenSubtitles, which needs an API key of your own.", "", { settings: true });
  }

  await refresh();
}

/* Pages a browser keeps every extension off. "Reload the tab" is advice that
 * cannot work on them. */
const CLOSED_PAGE = /^(chrome|edge|brave|about|chrome-extension|devtools|view-source):|^https:\/\/chromewebstore\.google\.com\//;

async function refresh() {
  const status = await tabStatus(session.tab.id);
  session.frameId = status?.frameId ?? 0;

  if (!status) {
    ui.pageState.textContent = CLOSED_PAGE.test(session.tab.url || "")
      ? "The browser keeps extensions off this page. Open the page with the video."
      : "The extension is not running on this page. Reload the tab and try again.";
    ui.find.disabled = true;
    ui.panel.disabled = true;
    return;
  }
  await renderAutoSite();

  ui.pageState.textContent = status.hasVideo
    ? "Video detected on this page."
    : "No video detected yet. Start playback, then try again.";

  if (status.attached) {
    /* Every subtitle that is on, not the first one: with two attached the
     * popup named one, which reads as the other not being there. */
    const tracks = status.tracks?.length ? status.tracks : [{ label: status.label, cueCount: status.cueCount }];
    ui.attached.hidden = false;
    ui.attached.replaceChildren(
      ...tracks.map((track) => {
        const row = document.createElement("li");
        const name = document.createElement("span");
        name.className = "attached__name";
        name.textContent = track.label || "Attached";
        name.title = track.label || "";
        const count = document.createElement("span");
        count.className = "attached__count";
        count.textContent = `${track.cueCount} lines`;
        row.append(name, count);
        return row;
      }),
    );
    ui.toggle.hidden = false;
    ui.toggle.textContent = status.visible ? "Hide subtitles" : "Show subtitles";
  }
}

async function renderAutoSite() {
  const site = await chrome.runtime.sendMessage({ type: "sso:daemon", op: "autoSite", args: { tabId: session.tab.id } });
  if (!site?.origin) return;
  ui.autoRow.hidden = false;
  ui.auto.checked = site.enabled;
  ui.autoOrigin.textContent = site.origin.replace(/^https?:\/\/(www\.)?/, "");
}

ui.auto.addEventListener("change", () => {
  chrome.runtime
    .sendMessage({ type: "sso:daemon", op: "autoSiteSet", args: { tabId: session.tab.id, enabled: ui.auto.checked } })
    .catch((error) => {
      ui.diagnoseNote.hidden = false;
      ui.diagnoseNote.textContent = String(error?.message || error);
    });
});

for (const button of [ui.settings, ui.blockerSettings]) {
  button.addEventListener("click", () => chrome.runtime.openOptionsPage());
}

// --- actions ----------------------------------------------------------------

onClick(ui.find, async () => {
  // Same path as the keyboard shortcut, including the match-quality gate that
  // opens the panel instead of attaching something unrelated.
  await chrome.runtime.sendMessage({ type: "sso:command", command: "auto-attach" });
  window.close();
});

onClick(ui.panel, async () => {
  // Via the worker, so it re-injects into a tab still running an older content
  // script rather than failing silently.
  await chrome.runtime.sendMessage({ type: "sso:command", command: "toggle-panel" });
  window.close();
});

onClick(ui.toggle, async () => {
  const result = await send({ type: "sso:toggleVisible" });
  if (!result?.ok) return;
  ui.toggle.textContent = result.visible ? "Hide subtitles" : "Show subtitles";
  /* Hidden by hand is the site switched off, as from the shortcut; the
   * switch for this site sits just below and is drawn again to say so. */
  const answer = await chrome.runtime
    .sendMessage({ type: "sso:daemon", op: "shownByHand", args: { tabId: session.tab.id, visible: result.visible } })
    .catch(() => null);
  if (answer?.message) {
    ui.diagnoseNote.hidden = false;
    ui.diagnoseNote.textContent = answer.message;
  }
  await renderAutoSite();
});

/* Capture before opening the report, and stay open while it runs: the popup
 * closing would take the capture with it. The worker opens the report tab, and
 * that is what closes the popup. */
onClick(ui.diagnose, async () => {
  ui.diagnose.disabled = true;
  ui.diagnoseNote.hidden = false;
  ui.diagnoseNote.textContent = "Asking every frame…";
  try {
    const report = await chrome.runtime.sendMessage({
      type: "sso:daemon",
      op: "diagnose",
      args: { tabId: session.tab.id },
    });
    if (!report || report.error) {
      ui.diagnoseNote.textContent = report?.error || "Could not reach the service worker.";
      ui.diagnose.disabled = false;
      return;
    }
    ui.diagnoseNote.textContent = `Captured ${report.frames?.length ?? 0} frame(s). Opening…`;
    // Same as the control panel's copy: the worker owns opening an extension
    // page. Opening the report tab is what closes the popup.
    await chrome.runtime.sendMessage({ type: "sso:openReport" });
  } catch (error) {
    ui.diagnoseNote.textContent = String(error?.message || error);
    ui.diagnose.disabled = false;
  }
});

ui.editShortcuts.addEventListener("click", () => {
  chrome.tabs.create({ url: "chrome://extensions/shortcuts" });
});

async function send(message) {
  try {
    return await chrome.tabs.sendMessage(session.tab.id, message, { frameId: session.frameId });
  } catch {
    return null;
  }
}

// --- chrome ------------------------------------------------------------------

async function renderShortcuts() {
  const commands = await chrome.commands.getAll();
  const labels = {
    "auto-attach": "Find subtitles",
    "toggle-panel": "Control panel",
    "toggle-overlay": "Hide / show",
  };

  ui.shortcuts.replaceChildren(
    ...commands
      .filter((command) => labels[command.name])
      .map((command) => {
        const row = document.createElement("div");
        row.className = "shortcut";
        const name = document.createElement("span");
        name.textContent = labels[command.name];
        const keys = document.createElement("kbd");
        keys.textContent = command.shortcut || "unset";
        if (!command.shortcut) keys.className = "kbd--unset";
        row.append(name, keys);
        return row;
      }),
  );
}

/* The badge on the icon, explained where a click on it lands.
 *
 * The daemon stopped on 2026-09-16 and nothing said so for ten days; the
 * worker now keeps the answer (daemon-watch.js) and badges the icon, and this
 * is the sentence behind the badge. Only for an installation that has seen the
 * daemon answer, like the badge itself: for a reader who never started one,
 * nothing listening is the ordinary state. And run.sh is advice only for
 * nothing listening - on a port something else holds it fails, so the worker's
 * own words stand alone there. */
function showDaemon(record) {
  const gone = Boolean(record?.seen) && record.up === false;
  ui.daemonNote.hidden = !gone;
  if (!gone) return;
  ui.daemonNoteHead.textContent = record.why ? "The subtitle daemon cannot be reached." : "The subtitle daemon is not running.";
  ui.daemonNoteText.textContent =
    record.why || "The extension does the work itself meanwhile, and its log waits in the browser until the daemon is back. Start it with:";
  ui.daemonNoteHint.hidden = Boolean(record.why);
}

function setPill(text, className) {
  ui.daemonState.textContent = text;
  ui.daemonState.className = `pill ${className}`;
}

function block(message, hint, { settings = false } = {}) {
  ui.main.hidden = true;
  ui.blocker.hidden = false;
  ui.blockerMessage.textContent = message;
  ui.blockerHint.textContent = hint;
  ui.blockerHint.hidden = !hint;
  ui.blockerActions.hidden = !settings;
  if (ui.daemonState.textContent === "checking…") setPill("offline", "pill--bad");
}
