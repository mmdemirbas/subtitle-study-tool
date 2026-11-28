/* Client for the local subtitle-daemon.
 *
 * The daemon is preferred but no longer required: provider.js falls back to
 * doing the same work inside the extension when nothing is listening on the
 * port. This file is only the daemon half of that - it should keep throwing
 * DaemonDownError rather than handling the fallback itself, so there is exactly
 * one place that decides which side answers.
 */

import { describeRelease, looksLikeRelease, releaseAffinity } from "./subtitles/release.js";
import { guess } from "./subtitles/titles.js";
import { tokens } from "./subtitles/matching.js";

/* Where the daemon listens, named once for the whole extension.
 *
 * It was 8791 and moved, because 8791 collided: a static file server from
 * another project sat on it for two days and answered every gloss request with
 * an HTML error page. Nothing crashed - the extension fell back to doing the
 * work itself, which is the designed behaviour - so the only symptom was that
 * every translation arrived late and knew nothing about the line it came from.
 *
 * It is a constant rather than a setting because `host_permissions` in the
 * manifest has to name the origin, and a manifest cannot read a setting. The
 * only way to make it configurable is to ask for `http://127.0.0.1/*`, which is
 * every service on the reader's machine - too much to spend on a port number.
 * The daemon's own `port` in config.local.json has to match this. */
export const DAEMON_ORIGIN = "http://127.0.0.1:8794";

export class DaemonDownError extends Error {
  /* `foreign` separates the two reasons, because the advice differs and a
   * caller cannot tell them apart from the message without matching on prose.
   * Nothing listening is answered by starting the daemon; something else
   * listening makes that fail with the port already in use. */
  constructor(message, { foreign = false } = {}) {
    super(message || "The subtitle daemon is not running. Start it with subtitle-daemon/run.sh");
    this.name = "DaemonDownError";
    this.foreign = foreign;
  }
}

/* Something is listening on the port and it is not the daemon.
 *
 * Worth its own words rather than the message above, because the advice
 * differs: starting the daemon on top of this fails with the port already in
 * use, and the reader has to find what is holding it first. */
const FOREIGN = `Something other than the subtitle daemon is listening on ${DAEMON_ORIGIN}.`;

/* `timeoutMs` is a guard against a hang, not a latency control.
 *
 * There was none at all, and /gloss is allowed to hold a request for three
 * minutes by design - so a lookup that went wrong left the study rail waiting
 * on it with nothing to show and no way back. The ops that are meant to be
 * quick pass a deadline; the ones that are meant to be slow do not. */
async function call(path, { timeoutMs = 0, ...options } = {}) {
  let response;
  try {
    response = await fetch(`${DAEMON_ORIGIN}${path}`, {
      ...options,
      ...(timeoutMs ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
    });
  } catch (error) {
    /* A deadline is not the same as nothing listening, and telling the reader
     * to start a daemon that is running and merely slow sends them to fix the
     * wrong thing. */
    if (error?.name === "TimeoutError") {
      const late = new Error(`The daemon did not answer within ${Math.round(timeoutMs / 1000)}s.`);
      // Carried apart from the sentence, for the same reason `status` is below.
      late.timedOut = true;
      throw late;
    }
    // fetch only rejects on a transport failure, which here means nothing is
    // listening on the port. Distinguish it so the UI can say something useful
    // instead of "failed to fetch".
    throw new DaemonDownError();
  }

  const payload = await response.json().catch(() => ({}));
  if (!response.ok && !payload.error) {
    const failed = new Error(`Daemon returned HTTP ${response.status}`);
    // Carried separately because health() has to report the number and cannot
    // get it out of the sentence without matching on prose.
    failed.status = response.status;
    throw failed;
  }
  return payload;
}

/* Whether the daemon is there - and it has to be the daemon, not merely an
 * answer.
 *
 * The probe asked "did something reply". Ports collide, and this one is on
 * the reader's own machine: a dev server left running there answers 200 with
 * its index page for every path it does not know, so nothing fails, nothing
 * parses, and every search went to it and came back empty while the
 * extension's own search - which works, and is the ordinary path now - never
 * ran. It reads as "no subtitles for anything" with nothing saying why.
 * `python3 -m http.server` on the same port is the other shape, answering 404,
 * and was already observed once - see study.js on the same port.
 *
 * `default_languages` is the cheapest thing in the reply that a page cannot
 * produce by accident: the daemon always sends the list, and a document, an
 * empty body and an unrelated JSON API all fail it. */
/* How long the question "are you there" may take.
 *
 * It had no limit, and everything waits on it: a search asks it first.
 * Measured from the running log on 2026-11-14: one probe took 53.4 seconds in
 * front of a search the daemon then answered in 2.0. /health reads nothing and
 * asks nobody, so a daemon that has not said so in three seconds is not going
 * to be quicker about the search - and the extension can do the search itself. */
const HEALTH_TIMEOUT_MS = 3000;

export async function health() {
  let payload;
  try {
    payload = await call("/health", { timeoutMs: HEALTH_TIMEOUT_MS });
  } catch (error) {
    /* Late is "not there" for this request, and it is not the foreign case
     * below: nothing answered, so nothing wrong answered. The plain error sends
     * the work to the extension's own path and leaves the advice alone. */
    if (error?.timedOut) throw new DaemonDownError(error.message);
    /* An HTTP error from /health is something else on the port, not a daemon
     * with a problem - the daemon has no failing path here, and a crash inside
     * one closes the connection rather than answering.
     *
     * What it answered goes into the message. The sentence on its own names no
     * program and no number, so a reader looking at "something other than the
     * subtitle daemon is listening" had nothing to search for and no way to
     * tell a stranger on the port from a daemon that had grown one of these. */
    if (error instanceof DaemonDownError) throw error;
    const status = error.status ? ` It answered HTTP ${error.status}.` : "";
    throw new DaemonDownError(`${FOREIGN}${status}`, { foreign: true });
  }
  if (!Array.isArray(payload.default_languages)) {
    const said = typeof payload.error === "string" ? ` It answered: "${payload.error}".` : "";
    throw new DaemonDownError(`${FOREIGN}${said}`, { foreign: true });
  }
  return payload;
}

/** Search for subtitles. Free — this never costs download quota. */
export function search({
  title,
  query,
  languages,
  year,
  season,
  episode,
  imdb_id: imdbId,
  altTitles = [],
}) {
  const params = new URLSearchParams();
  if (title) params.set("title", title);
  if (query) params.set("query", query);
  if (languages?.length) params.set("languages", languages.join(","));
  if (year) params.set("year", String(year));
  if (season != null) params.set("season", String(season));
  if (episode != null) params.set("episode", String(episode));
  /* The daemon has always accepted this and nothing ever sent it, so the one
   * caller that had an id - the panel, re-searching after a title resolved -
   * silently got the fuzzy path back whenever the daemon was up, while the
   * no-daemon path used the id. Two answers to one question, decided by
   * whether a background process happened to be running. */
  if (imdbId) params.set("imdb_id", imdbId);
  // Repeated rather than comma-separated: a title may contain a comma, and a
  // delimiter that can appear inside a value is not a delimiter.
  for (const name of altTitles) params.append("alt", name);
  return call(`/search?${params.toString()}`);
}

/**
 * Fetch cues for a file_id. Costs one unit of daily quota on a cache miss.
 *
 * `context` tells the daemon which film the file belongs to. Without it the
 * cache cannot recognise that a later search for the same title is asking for
 * something already downloaded, and a second upload of the same film would
 * cost another download.
 */
export function fetchSubtitle(fileId, context = {}) {
  return call("/fetch", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ file_id: fileId, ...context }),
  });
}

/** The title context to record alongside a downloaded subtitle. */
export function subtitleContext(result, resolved) {
  const number = (value) => (Number.isInteger(value) ? value : null);
  return {
    imdb_id: resolved?.imdb_id || null,
    language: result.language || null,
    movie_name: result.movie_name || null,
    release: result.release || null,
    /* Which episode this is, stated, so the daemon can later say "the last
     * one you fetched for this show was S01E02" on a page that does not say
     * which episode is playing. Both names above carry the numbers too, but
     * those are the uploader's claim; these are what the search asked for. */
    season: number(result.season),
    episode: number(result.episode),
  };
}

/**
 * A word's dictionary entry, and its translation when the daemon has a
 * translator configured. Free, cached daemon-side, no download quota involved.
 */
export function lookup(
  query,
  language = "en",
  target = "",
  sentence = "",
  { film = "", before = "", after = "" } = {},
) {
  const params = new URLSearchParams({ q: query, lang: language });
  if (target) params.set("to", target);
  // The line the word was said in, which is what tells "spare a minute" from
  // "a spare tyre". Optional: without it the daemon answers what it always did.
  if (sentence) params.set("sentence", sentence);
  /* The rest of what the caller knows: which programme this is, and the lines
   * either side of it. Same rule - each one is sent when it is known and left
   * out when it is not, so a page that says nothing about itself asks exactly
   * the request it always asked. */
  if (film) params.set("film", film);
  if (before) params.set("before", before);
  if (after) params.set("after", after);
  /* A hover has a reader waiting on it. The daemon's own worst legitimate case
   * is the archive's timeout plus the grace it gives the dictionary, which is
   * inside ten seconds; past that something has gone wrong and the rail is
   * better told so than left spinning. */
  return call(`/lookup?${params.toString()}`, { timeoutMs: 12000 });
}

/**
 * Many words at once, each with the line it was said in.
 *
 * The one call the overlay makes before it needs anything: it holds the whole
 * subtitle file, so the words it is going to mark are known long before they
 * are said, and answering them ahead is what turns a lookup that arrives after
 * its line has gone into a disk read.
 */
export function gloss(items, language = "en", target = "", film = "") {
  return call("/gloss", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    // One request is one programme, so the film is said once rather than on
    // every item. Each item carries its own two neighbouring lines.
    body: JSON.stringify({ language, target, film, items }),
  });
}

export function cached() {
  return call("/cached");
}

/** One cached subtitle. `content` also returns the raw bytes, base64, for sync. */
export function cachedOne(fileId, { content = false } = {}) {
  return call(`/cached/${fileId}${content ? "?content=1" : ""}`);
}

/* A deletion either happened or it did not, so a refusal is raised.
 *
 * `call` returns any answer that carries an `error`, whatever its status, which
 * is right for the endpoints whose refusals are part of the answer - "no API
 * key configured" is a fact about the search, not a broken request. It is wrong
 * for these two: the caller records the deletion as propagated and drops the
 * queue entry that would have retried it, so the file comes back on the next
 * convergence. Observed: DELETE answered HTTP 500 "cache is locked by another
 * writer", cacheDelete reported everywhere:true, and the daemon still held it.
 */
const mustHaveDone = async (payload) => {
  if (payload && payload.error) throw new Error(String(payload.error));
  return payload;
};

/** Delete one subtitle from the daemon's cache. */
export function forget(fileId) {
  return call(`/cached/${fileId}`, { method: "DELETE" }).then(mustHaveDone);
}

/** Delete everything, or only the cached searches. */
export function forgetAll({ searchesOnly = false } = {}) {
  return call(`/cached${searchesOnly ? "?searches_only=1" : ""}`, { method: "DELETE" })
    .then(mustHaveDone);
}

/** Hand the daemon a subtitle the extension downloaded while it was stopped. */
/* --- a whole subtitle, translated by the daemon in the background ------------
 *
 * Started once, polled by whoever is watching, and finished whether or not
 * anybody is: the job lives in the daemon's cache directory and outlives the
 * tab. `translateStatus` with `cues` is the whole file as it stands, the
 * translated lines where a chunk has landed and the source where it has not,
 * which is what gets attached while the rest arrives. */
export function translateStart(body) {
  return call("/translate", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

export function translateStatus(job, { cues = false } = {}) {
  return call(`/translate/${encodeURIComponent(job)}${cues ? "?cues=1" : ""}`);
}

export function translateList() {
  return call("/translate");
}

/** Go on with a job from its key alone: a stopped one from its next chunk, a
 * finished one with the lines it kept in the source language. Nothing is
 * sent but the key, since the daemon has the source on its disk - which is
 * what makes this possible for a page's own track it never held as a file. */
export function translateResume(job) {
  return call(`/translate/${encodeURIComponent(job)}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  });
}

export function translateCancel(job, { forget = false } = {}) {
  return call(`/translate/${encodeURIComponent(job)}${forget ? "?forget=1" : ""}`, { method: "DELETE" });
}

export function importSubtitle(body) {
  return call("/cached", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

/* Offsets are stored per subtitle file, not per page: the correction belongs to
 * the subtitle's timing, so it should follow that file to any tab. */
export function offsetKey(fileId) {
  return `sso:offset:${fileId}`;
}

// --- talking to the page ----------------------------------------------------

async function frameIds(tabId) {
  const frames = await chrome.webNavigation?.getAllFrames?.({ tabId }).catch(() => null);
  return frames ? frames.map((frame) => frame.frameId) : [undefined];
}

function options(frameId) {
  return frameId === undefined ? {} : { frameId };
}

/** Push cues into the content script, trying every frame until one takes them. */
export async function attachToTab(tabId, { cues, label, fileId, language, slot = 0, automatic = null }) {
  let lastReason = "no frame on this page has a playable video";

  for (const frameId of await frameIds(tabId)) {
    try {
      const result = await chrome.tabs.sendMessage(
        tabId,
        { type: "sso:attach", payload: { cues, label, fileId, language, slot, automatic } },
        options(frameId),
      );
      /* The frame with the film said no because the reader chose since the
       * run began: an answer, not a frame to try the next one after. */
      if (result?.ok || result?.refused) return result;
      if (result?.reason) lastReason = result.reason;
    } catch {
      // Frame has no content script (chrome:// pages, cross-origin edge cases).
    }
  }
  throw new Error(lastReason);
}

/* Ask every frame for status; return the first one that holds a video.
 *
 * A frame drawing the controls for a video in another frame answers with that
 * video's state and says `mirrored`, which is what the panel it draws needs and
 * exactly the wrong answer here: an attach or a detach sent to it would arrive
 * at a document with no video in it. So the search is for the frame that
 * actually holds the film, and where the controls are is reported alongside
 * rather than instead - the keyboard shortcut that opens the panel needs it.
 */
export async function tabStatus(tabId) {
  let fallback = null;
  let chromeFrameId = null;
  let found = null;
  for (const frameId of await frameIds(tabId)) {
    try {
      const status = await chrome.tabs.sendMessage(tabId, { type: "sso:status" }, options(frameId));
      if (status?.mirrored) {
        chromeFrameId = frameId;
        continue;
      }
      if (status?.hasVideo && !found) {
        found = { ...status, frameId };
        // Both answers are wanted, and the order frames arrive in is not
        // promised - so stop early only once the other one is in hand.
        if (chromeFrameId != null) break;
        continue;
      }
      if (status && !fallback) fallback = { ...status, frameId };
    } catch {
      // no content script in this frame
    }
  }
  const answer = found || fallback;
  return answer && { ...answer, chromeFrameId };
}

/**
 * The best guess at what the tab is playing.
 *
 * The tab title is the weakest signal available: Prime Video titles a detail
 * page "Prime Video: Crime 101", and other sites bolt on episode numbers and
 * marketing. og:title and JSON-LD are what the site tells crawlers the page is
 * about, so the content script's candidates are preferred and the tab title is
 * only the fallback.
 */
/* How much a source is worth, low is better. Structured metadata is what the
 * site tells crawlers the page is about; a document title is whatever the page
 * felt like calling itself. */
/* The series outranks the episode's own name, and that order is the point.
 *
 * An episode page states two names: "Baggage" and "The Americans". Only the
 * second one can be searched - subtitles are indexed under the series, with the
 * season and episode as numbers beside it, so the episode's own title is the
 * one piece of the metadata that cannot be used to find anything. Reported as
 * a local catalogue app whose search went out as "Baggage".
 *
 * `json-ld-series` only exists when the page said `partOfSeries`, so this
 * cannot affect a film. */
const SOURCE_RANK = {
  "json-ld-series": 0,
  "json-ld": 1,
  "og:title": 2,
  "twitter:title": 3,
  /* What the page told the browser it is playing. A statement, like the two
   * above and unlike the two below - but an untyped one, since no standard
   * says which of the three fields carries the programme's name. */
  "mediaSession.title": 4,
  "mediaSession.artist": 5,
  "mediaSession.album": 6,
  h1: 7,
  "document.title": 8,
};

/**
 * What the tab is playing, gathered from every frame at once.
 *
 * This does not choose a frame, and that is the whole point. Choosing one is
 * wrong in both directions, measured on the same site: a player embedded from
 * one host titles its frame "The Americans (2013) (2013) S01E01" - the only
 * place on the page that names the episode - while the same site's other player
 * has an empty title, and the page's own metadata is the only thing left. Ask
 * for the top frame and the first case loses its episode; ask for the video's
 * frame and the second case falls back to the tab title and resolves nothing.
 *
 * So every frame contributes candidates and the choice is made between the
 * candidates. One that names an episode wins, because that is the fact which
 * cannot be recovered further down the pipeline - a title can be cleaned up,
 * a missing episode number cannot be guessed.
 */
export async function pageContextForTab(tab, videoFrameId = null) {
  const reports = [];
  for (const frameId of await frameIds(tab.id)) {
    try {
      const info = await chrome.tabs.sendMessage(tab.id, { type: "sso:pageInfo" }, options(frameId));
      if (info?.candidates) reports.push({ frameId, info });
    } catch {
      // A frame with no content script contributes nothing, which is fine.
    }
  }

  const candidates = reports.flatMap(({ frameId, info }) =>
    info.candidates.map((candidate) => ({ ...candidate, frameId, year: info.year ?? null })),
  );

  candidates.sort((a, b) => {
    const byEpisode = Number(Boolean(b.episode)) - Number(Boolean(a.episode));
    if (byEpisode !== 0) return byEpisode;
    const rank = (SOURCE_RANK[a.source] ?? 9) - (SOURCE_RANK[b.source] ?? 9);
    if (rank !== 0) return rank;
    // Among equals, the frame holding the video is describing what is loaded.
    return Number(b.frameId === videoFrameId) - Number(a.frameId === videoFrameId);
  });

  /* What the page actually offered, not just how many things it offered.
   *
   * The count alone cannot answer the question it gets asked. Recorded on
   * 2026-08-12: auto-attach refused with `Nothing matched "The Americans Full
   * Episodes"`, context `candidateCount: 4, episodeSource: null` - four
   * candidates, and no way to tell whether the page named the episode
   * somewhere this missed, or genuinely never said. Those are different bugs
   * and the log could not separate them.
   *
   * Capped and trimmed: this rides every autoAttach entry, and the entry
   * already carries the ranked results. */
  const offered = candidates.slice(0, 8).map((candidate) => ({
    source: candidate.source,
    frameId: candidate.frameId,
    text: String(candidate.text || "").slice(0, 120),
    episode: candidate.episode ?? null,
  }));

  /* A page that announces what it is playing has answered all of this, and
   * better than a ranking can.
   *
   * The ranking exists because a page states several names and labels none of
   * them: "Baggage" and "The Americans" are both on an episode page and only
   * the second finds a subtitle. An announcement is labelled - the title is
   * the one subtitles are indexed under, the season and episode are numbers
   * rather than digits scraped out of a string, and an IMDb id turns the
   * search from fuzzy into exact. There is nothing here for a rank to improve
   * on, so nothing is ranked.
   *
   * Still gathered from every frame rather than from the top one, for the
   * reason everything else here is: a player embedded from another host
   * announces in its own frame and the page around it knows nothing. Where two
   * frames announce, the one holding the video wins - it is describing what
   * was actually loaded, not what the page is about.
   *
   * The candidates travel with it unchanged. They are what makes "it announced
   * the wrong thing" answerable from the log, and dropping them would leave a
   * wrong announcement looking exactly like a right one. */
  const announced =
    reports.find((report) => report.frameId === videoFrameId && report.info.announced)?.info
      .announced ?? reports.find((report) => report.info.announced)?.info.announced ?? null;

  /* Every other name any frame offered, in the order they were found.
   *
   * Not ranked, because they are not competing answers: the index holds one
   * title per upload and it is whichever one the uploader typed, so each of
   * these is a separate way in. Capped, because they are appended to a query
   * string and a page with a long list of them is a page guessing rather than
   * stating. */
  const altTitles = [];
  for (const report of reports) {
    for (const name of report.info.altTitles || []) {
      if (!altTitles.includes(name) && altTitles.length < 6) altTitles.push(name);
    }
  }
  /* An id the page linked to with schema.org `sameAs`. Below an announcement
   * and above nothing, which is what the field held before. */
  const linkedImdb =
    reports.find((report) => report.frameId === videoFrameId && report.info.statedImdb)?.info
      .statedImdb ?? reports.find((report) => report.info.statedImdb)?.info.statedImdb ?? null;

  /* Where the stream comes from, for the release a page never names: a stream
   * on a service is that service's WEB-DL (platformOfHost). */
  let host = "";
  try { host = new URL(tab.url || "").hostname; } catch { /* no url, no host */ }

  if (announced) {
    return {
      host,
      title: announced.title,
      altTitles: [...new Set([...(announced.altTitles || []), ...altTitles])].slice(0, 6),
      titleSource: "the page's now-playing announcement",
      year: announced.year,
      season: announced.season,
      episode: announced.episode,
      episodeSource: announced.season === null ? null : "the page's now-playing announcement",
      imdbId: announced.imdb || linkedImdb,
      announced,
      candidateCount: candidates.length,
      framesAsked: reports.length,
      candidates: offered,
    };
  }

  const best = candidates[0];
  const episode = pickEpisode(reports, videoFrameId);

  return {
    host,
    // The tab title is the last resort and a worse signal than any of the
    // above, so it is worth knowing in the report when it was what got used.
    title: best?.text || tab.title || "",
    altTitles,
    titleSource: best ? `${best.source} (frame ${best.frameId})` : "tab.title (fallback)",
    // The year travels with the title. Without it a common name like "Mercy"
    // cannot be resolved to one film - the index holds eighteen of them.
    year: best?.year ?? reports.map((r) => r.info.year).find((y) => y != null) ?? null,
    season: episode?.season ?? null,
    episode: episode?.episode ?? null,
    episodeSource: episode?.source ?? null,
    // No longer always null: a page that links to its IMDb entry with
    // schema.org `sameAs` has stated the one fact that ends the title
    // question, and nothing was reading it.
    imdbId: linkedImdb,
    announced: null,
    candidateCount: candidates.length,
    framesAsked: reports.length,
    candidates: offered,
  };
}

/* Which statement about the episode to believe, most authoritative first.
 *
 * The player's own frame title outranks the page, because it describes what was
 * actually loaded into the player - if a viewer picked one episode and the
 * embed served another, that is the one on screen. Structured metadata comes
 * next: a page that states `episodeNumber` is not guessing, and it is the only
 * source here that cannot be confused by a digit in a title. Then the marked
 * control: it is what the viewer chose, and on a site whose player says nothing
 * it is the only answer there is.
 */
function pickEpisode(reports, videoFrameId) {
  const at = (frameId) => reports.find((report) => report.frameId === frameId)?.info.episode;
  const fromVideoTitle = at(videoFrameId)?.fromTitle;
  if (fromVideoTitle) return { ...fromVideoTitle, source: "the player frame's title" };

  /* What the player wrote inside its own chrome, and only from the frame that
   * holds the video: an overlay in some other frame is describing some other
   * player. Ahead of the page's metadata, because on a series page that
   * metadata describes the series and the overlay describes what is playing -
   * Prime Video plays an episode in place on the show's own page, where the
   * address, the title and everything typed about the page stay the show's. */
  const fromPlayer = at(videoFrameId)?.fromPlayer;
  if (fromPlayer) return { ...fromPlayer, source: "the player's own overlay" };

  for (const key of ["fromMetadata", "fromMarker", "fromTitle", "fromUrl"]) {
    const hit = reports.map((report) => report.info.episode?.[key]).find(Boolean);
    if (hit) {
      return {
        ...hit,
        source: {
          fromMetadata: "the page's schema.org metadata",
          fromMarker: "the control marked as chosen on the page",
          fromTitle: "a frame title",
          fromUrl: "the address",
        }[key],
      };
    }
  }
  return null;
}

/**
 * Choose the subtitle to attach without asking.
 *
 * Language preference wins first — an excellent subtitle in the wrong language
 * is not a result. Then how well it matches what was asked for, because
 * OpenSubtitles' fuzzy search will confidently return an unrelated film. Only
 * then does "already downloaded" break ties, since preferring a cached file
 * over a better match would keep re-attaching the wrong subtitle.
 *
 * The caller still has to check `match_score` against the threshold: this
 * returns the best candidate, not necessarily a good one.
 */
/* --- the subtitles the page carries for itself ------------------------------
 *
 * A file the page's own player was handed is timed to the picture and named
 * for the title actually playing, which are the two facts every refusal in
 * planFor is about the lack of. So they are ranked as results, in the same
 * shape the search returns, and everything that ranks, attaches and reports
 * a result treats them as one - with an id the worker can tell apart, because
 * fetching one is a different act from downloading one.
 */
export const PAGE_FILE = /^page:/;

export function isPageFile(fileId) {
  return typeof fileId === "string" && PAGE_FILE.test(fileId);
}

/* One result per preferred language the page covers, in preference order.
 *
 * A plain subtitle over a [CC] one where the title has both, because the sound
 * descriptions are a second thing on screen for a viewer who can hear; an
 * auto-generated one (YouTube's speech recognition) after both, since it has
 * no punctuation and the odd wrong word; never a forced-narrative track,
 * which carries only the lines spoken in another language. All are still
 * offered by name in the panel. */
const KIND_RANK = { subtitle: 0, sdh: 1, auto: 2, translated: 3 };

const KIND_SUFFIX = { sdh: " [CC]", auto: " (auto)", translated: " (auto-translated)" };

export function pageResults(own, languages) {
  const tracks = own?.tracks?.filter((track) => track.kind in KIND_RANK) ?? [];
  const results = [];
  for (const language of languages || []) {
    const mine = tracks
      .filter((track) => track.language === language)
      .sort((a, b) => KIND_RANK[a.kind] - KIND_RANK[b.kind]);
    if (mine[0]) results.push(pageResult(own, mine[0]));
  }
  return results;
}

/* The search-result shape for one track, so the panel's rows and the worker's
 * plan need no second code path. `cached` because it costs no download. */
export function pageResult(own, track) {
  return {
    file_id: track.id,
    language: track.language,
    release: `${own.site}${KIND_SUFFIX[track.kind] || ""}`,
    movie_name: track.displayName || "",
    identified: true,
    match_score: 1,
    cached: true,
    page: true,
    kind: track.kind,
  };
}

/**
 * The subtitle to attach, from a list of results.
 *
 * `video` is what the page says about the picture (videoRelease in
 * subtitles/release.js) and `threshold` the score at which a result counts as
 * this programme. Among the results that are this programme - identified, or
 * scoring at the bar - the one whose release agrees with the video's wins
 * before the score is consulted at all, because past the bar the score stops
 * measuring which film it is and starts measuring how the uploader named the
 * file. On Zodiac that put "Zodiac (2007)", 1.0, ahead of a director's-cut
 * file at 0.81 for a director's-cut video, and the subtitle was right for 45
 * minutes and then two minutes out by the end. Without either option this is
 * the ranking it always was.
 */
/* Words a release name puts after the title that do not make it another
 * film: an edition, a part number of this one, a quality word. */
const NOT_ANOTHER_TITLE = new Set([
  "1", "i", "hd", "extended", "remastered", "unrated", "uncut", "directors", "director", "cut",
  "theatrical", "imax", "special", "edition", "final", "proper", "repack", "limited", "internal", "dc", "se",
]);

/**
 * The film a release name says it is, when that is not the film being
 * watched - or null.
 *
 * OpenSubtitles files a subtitle under the title its uploader chose, and the
 * search trusts that filing: an id search hands back everything filed under
 * the id, all of it "identified". Reported on The Matrix (1999), tt0133093,
 * 2026-10-24: the Turkish file the plan put up on every refresh was
 * "The.Matrix.Revolutions.2003.REMASTERED.1080p.BluRay.X264-AMIABLE", filed
 * under 1999, and it won because its release shared "BluRay" with the video.
 * Lined up against the page's own English subtitle the night before, it
 * matched 13.7% of its lines (a right pair matches 76% to 90%).
 *
 * Two readings, and only where the name says enough. A year more than one
 * off the film's is another film - a release names the year of what it is.
 * With no year, a name that is a scene release and starts with the film's
 * title (or another of its titles) and goes on with more words is a sequel
 * named the way sequels are: "The.Matrix.Revolutions.AC3.XviD". A name that
 * does not start with the title says nothing either way, and neither does a
 * name with a year that agrees - "Dune Part One 2021" is Dune (2021). `film`
 * is { title, year, altTitles, season, episode }.
 */
export function namesAnotherFilm(release, film) {
  if (!release || !film?.title) return null;
  const said = guess(release);
  if (!said?.query) return null;
  /* Not for a series: its releases name the year the show began
   * ("The.Americans.2013.S03E13") where the page names the episode's, and
   * which episode it is has a rule of its own (forEpisode). */
  if (said.season != null || said.episode != null || film.season != null || film.episode != null) return null;
  if (said.year && film.year) return Math.abs(said.year - film.year) > 1 ? `${said.query} (${said.year})` : null;
  if (said.year || !looksLikeRelease(release)) return null;
  const named = tokens(said.query);
  let another = null;
  for (const title of [film.title, ...(film.altTitles || [])]) {
    const own = tokens(title);
    if (!own.length || own.some((word, index) => named[index] !== word)) continue;
    const more = named.slice(own.length).filter((word) => !NOT_ANOTHER_TITLE.has(word) && !looksLikeRelease(word));
    if (!more.length) return null;
    another ??= said.query;
  }
  return another;
}

export function pickBest(results, languages, { video = null, threshold = null, film = null } = {}) {
  if (!results?.length) return null;

  const languageRank = (result) => {
    const index = languages.indexOf(result.language);
    return index === -1 ? languages.length : index;
  };
  const isThis = (result) => threshold == null || result.identified || (result.match_score ?? 0) >= threshold;
  const affinity = new Map(results.map((result) => [result, video
    ? releaseAffinity(video, describeRelease(result.release, { title: result.movie_name }))
    : 0]));

  // Last within its language, so any file that is this film wins; see namesAnotherFilm.
  const elsewhere = new Map(results.map((result) => [result, film ? Boolean(namesAnotherFilm(result.release, film)) : false]));
  /* And after those, a file of the forced narratives alone - the lines spoken
   * in another language, which OpenSubtitles marks foreign_parts_only. On
   * Salt, 2026-10-26, the automatic plan put one up as the second subtitle:
   * 42 lines where the film's other files hold a median of 996, flagged in
   * the result it was picked from. The panel marks such a row; the pick did
   * not look. Ranked last, so it is the pick only when nothing else is left,
   * and the callers refuse it then (onlyForeignParts). */
  const partial = (result) => Number(Boolean(result.foreign_parts_only));

  return [...results].sort((a, b) => {
    const byLanguage = languageRank(a) - languageRank(b);
    if (byLanguage !== 0) return byLanguage;

    const byFilm = Number(elsewhere.get(a)) - Number(elsewhere.get(b));
    if (byFilm !== 0) return byFilm;

    const byWhole = partial(a) - partial(b);
    if (byWhole !== 0) return byWhole;

    const byThis = Number(isThis(b)) - Number(isThis(a));
    if (byThis !== 0) return byThis;
    if (isThis(a)) {
      const byRelease = affinity.get(b) - affinity.get(a);
      if (byRelease !== 0) return byRelease;
    }

    // Bucket the score so near-equal matches fall through to the daemon's
    // trust-and-popularity ordering rather than splitting hairs.
    const byScore = Math.round((b.match_score ?? 0) * 10) - Math.round((a.match_score ?? 0) * 10);
    if (byScore !== 0) return byScore;

    return Number(Boolean(b.cached)) - Number(Boolean(a.cached));
  })[0];
}

/* The release the second subtitle should agree with: the video's, with
 * whatever it leaves unsaid filled in from the first subtitle, which was chosen
 * against it - or, on a page track, is timed to this very picture. */
function pairRelease(video, first) {
  if (!first?.release) return video;
  const told = describeRelease(first.release, { title: first.movie_name });
  if (!video) return told;
  return {
    ...video,
    edition: video.edition ?? told.edition,
    platform: video.platform ?? told.platform,
    source: video.source ?? told.source,
    group: video.group ?? told.group,
  };
}

/**
 * The second language of a pair, and why there is not one.
 *
 * Reported: "I am using EN+TR subtitle pair but next time either TR or both are
 * not loaded. I need to add manually each time."
 *
 * `match_score` compares the query against the uploader's own movie_name and
 * release string. That is the right guard for the FIRST subtitle, where it is
 * all that stands between a fuzzy search and an unrelated film. It is close to
 * meaningless for the second: once the search has resolved to an imdb id every
 * result in the response is already this title, and what the score then
 * measures is how a Turkish uploader chose to name their file. A Turkish
 * release named in Turkish scores badly against an English query and was
 * dropped - silently, which was the other half of the report.
 *
 * So with a resolved title the second language is judged on the thing the name
 * score cannot see and that actually matters: whether it is the episode being
 * watched. pickBest ranks by language and score and does NOT require episode
 * agreement, so the filter happens before it rather than being trusted to it.
 * Without a resolved title there is no such guarantee and the score is still
 * the only guard there is.
 *
 * The same reasoning now covers the FIRST subtitle - see planAutoAttach in
 * background.js. It was written here because this is where the silence was
 * reported; it was never true only of the second one.
 *
 * Returns `{ result, reason }`. `reason` is empty when a subtitle was found and
 * otherwise says what to do about it, because silence here reads as the pair
 * being broken rather than as one language being unavailable.
 */
/**
 * The results that are the episode being watched.
 *
 * "The result does not say" is not a mismatch: an upload carrying no episode
 * metadata cannot be ruled out by it. With nothing asked for, every result
 * qualifies.
 *
 * One function, because both halves of a pair need the same answer and a
 * second copy of this rule is how the two come to disagree - and because a
 * search that resolved to a title can still hand back other episodes. When the
 * episode has no subtitles at all the daemon falls back to the series as a
 * whole rather than reporting nothing, so "resolved" and "the right instalment"
 * are two questions, not one.
 */
export function forEpisode(results, used) {
  const list = results || [];
  if (used?.season == null && used?.episode == null) return [...list];
  return list.filter((item) => {
    if (item.season == null && item.episode == null) return true;
    return (
      (used.season == null || item.season === used.season) &&
      (used.episode == null || item.episode === used.episode)
    );
  });
}

/* Why the pick was refused when the only file left in a language is one of
 * forced narratives; see `partial` in pickBest. */
export function onlyForeignParts(language) {
  return `the only ${String(language || "").toUpperCase()} subtitle found carries only the lines spoken in another language`;
}

export function pickSecondLanguage({ results, languages, taken, used, resolved, threshold, query, video = null, first = null, film = null }) {
  const against = pairRelease(video, first);
  const others = (languages || []).filter((language) => language !== taken);
  if (!others.length) return { result: null, reason: "" };

  let reason = `no ${others.join(" or ").toUpperCase()} subtitle came back for this`;
  for (const language of others) {
    const inLanguage = (results || []).filter((r) => r.language === language);
    if (!inLanguage.length) continue;
    const usable = forEpisode(inLanguage, used);
    if (!usable.length) {
      reason = `every ${language.toUpperCase()} subtitle found is for another episode`;
      continue;
    }
    const pick = pickBest(usable, [language], { video: against, threshold: resolved ? null : threshold, film });
    if (!pick) continue;
    // Ranked last, so it is the pick only when nothing else is left.
    const another = namesAnotherFilm(pick.release, film);
    if (another) {
      reason = `the only ${language.toUpperCase()} subtitle found is named for ${another}`;
      continue;
    }
    if (pick.foreign_parts_only) {
      reason = onlyForeignParts(language);
      continue;
    }
    if (resolved || (pick.match_score ?? 0) >= threshold) return { result: pick, reason: "" };
    reason = `no ${language.toUpperCase()} subtitle matched ${JSON.stringify(query)} well enough`;
  }
  return { result: null, reason };
}
