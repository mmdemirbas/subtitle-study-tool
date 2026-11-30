/* What the running log says about YouTube caption files that came back empty
 * though their request carried the player's token.
 *
 *   node tools/measure-youtube-captions.mjs [--from 2026-10-25] [--to 2026-11-28] [--logs <dir>]
 *
 * Counts only: no video id, no title and no line of text is printed.
 *
 * WHAT THE LOG CAN SAY DEPENDS ON WHEN THE LINE WAS WRITTEN.
 *
 * Until 2026-11-30 a `pageFetch` line did not say whether the request carried
 * a token. Two things stand in for it and neither is good:
 *   - an empty answer's own message says so ("even with the player's own
 *     token" against "turn the player's own captions on"), which is exact;
 *   - for a file that came, only the `pot` mark on the video's `pageSubtitles`
 *     line, which is written when a list is FIRST SEEN - before the token
 *     arrives for a first video, and already set for every later video of
 *     the page.
 * And until 2026-11-28 the token was kept for the page, not for the video: a
 * video whose player had made no caption request went out with the token of
 * the last video whose player had. Tokens are bound to their video, so those
 * requests were refused, and the log cannot tell them from a refusal of a
 * video's own token. The figures for that time say how often a request with
 * SOME token came back empty, and nothing about why.
 *
 * From 2026-11-30 the fetch says `token`, the token is the video's own, and
 * the ear writes a `playerCaptions` line for the player's own caption request.
 * The first and last tables read those: a file empty with `token: true` beside
 * a player that was served means the worker's request lacks something; both
 * empty means YouTube was serving nobody. */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const flag = (name, otherwise) => (args.includes(name) ? args[args.indexOf(name) + 1] : otherwise);
const here = path.dirname(fileURLToPath(import.meta.url));
const logs = path.resolve(flag("--logs", path.join(here, "..", "..", "subtitle-daemon", "logs")));
const from = flag("--from", "");
const to = flag("--to", "9999");

const rows = [];
for (const name of fs.readdirSync(logs).filter((file) => file.endsWith(".jsonl")).sort()) {
  const day = name.slice(0, 10);
  if (day < from || day > to) continue;
  for (const line of fs.readFileSync(path.join(logs, name), "utf8").split("\n")) {
    if (!/"(pageFetch|pageSubtitles|playerCaptions)"/.test(line)) continue;
    try {
      rows.push(JSON.parse(line));
    } catch {
      // A line cut short by a restart is not a record.
    }
  }
}

const YOUTUBE_FILE = /^page:([\w-]{11}):([^:]+):([^:]+)$/;
const KIND = { auto: "automatic", translated: "translated" };
const firstSeen = new Map(); // video -> the mark on its newest list line
const player = new Map(); // video -> what its player was answered
const said = []; // fetches whose own line says whether a token was carried
const unsaid = []; // older fetches
for (const row of rows) {
  const at = Date.parse(row.at);
  if (row.kind === "pageSubtitles" && row.site === "YouTube" && row.titleId && !row.dropped) {
    firstSeen.set(row.titleId, (Array.isArray(row.shape) ? row.shape : []).includes("pot"));
  } else if (row.kind === "playerCaptions" && row.titleId) {
    if (!player.has(row.titleId)) player.set(row.titleId, []);
    player.get(row.titleId).push({ at, language: row.language, auto: row.auto === true, served: row.size > 0 || row.size === -1 });
  } else if (row.kind === "pageFetch" && YOUTUBE_FILE.test(row.fileId || "")) {
    const [, video, language, kind] = YOUTUBE_FILE.exec(row.fileId);
    const fetch = { at, video, language, kind: KIND[kind] ?? "hand-written", fileId: row.fileId, came: !row.error, day: String(row.at).slice(5, 10) };
    if (typeof row.token === "boolean") {
      said.push({ ...fetch, token: row.token });
    } else {
      // Exact for an empty answer; a guess, from the list's mark, for one that came.
      const token = row.error ? /even with the player's own token/.test(row.error) : firstSeen.get(video) === true;
      const other = row.error && !/even with the player's own token|turn the player's own captions on/.test(row.error);
      if (!other) unsaid.push({ ...fetch, token });
    }
  }
}

const table = (title, of, key, order) => {
  const cells = new Map();
  for (const fetch of of) {
    const name = String(key(fetch));
    if (!cells.has(name)) cells.set(name, [0, 0]);
    cells.get(name)[fetch.came ? 0 : 1] += 1;
  }
  const names = order ? order.filter((name) => cells.has(name)) : [...cells.keys()].sort();
  console.log(`\n${title}`);
  if (!names.length) console.log("  nothing yet");
  for (const name of names) console.log(`  ${name.padEnd(30)} ${String(cells.get(name)[0]).padStart(4)} ${String(cells.get(name)[1]).padStart(5)}`);
};
const byKindAndToken = (fetch) => `${fetch.kind}, ${fetch.token ? "with a token" : "without"}`;

console.log(`logs ${logs}${from ? ` from ${from}` : ""}${to === "9999" ? "" : ` to ${to}`}`);
console.log(`YouTube files asked for: ${said.length + unsaid.length}; on lines that say whether a token was carried: ${said.length}`);
console.log("every table reads [came, empty]");

table("SINCE THE FETCH SAYS (token is the video's own)", said, byKindAndToken);

table("BEFORE (some token - the page's, not always the video's - and a guess for the files that came)", unsaid, byKindAndToken);
const withSome = unsaid.filter((fetch) => fetch.token && fetch.kind === "automatic");
table("before, automatic with some token, by day", withSome, (fetch) => fetch.day);

// The same file asked for more than once: does a second request help?
const byFile = new Map();
for (const fetch of [...withSome, ...said.filter((one) => one.token && one.kind === "automatic")]) {
  if (!byFile.has(fetch.fileId)) byFile.set(fetch.fileId, []);
  byFile.get(fetch.fileId).push(fetch);
}
const again = { "came after empty": [], "empty after empty": [], "empty after came": [], "came after came": [] };
for (const fetches of byFile.values()) {
  fetches.sort((a, b) => a.at - b.at);
  for (let i = 1; i < fetches.length; i++) {
    again[`${fetches[i].came ? "came" : "empty"} after ${fetches[i - 1].came ? "came" : "empty"}`].push(Math.round((fetches[i].at - fetches[i - 1].at) / 1000));
  }
}
console.log("\nthe same automatic file asked for again with a token, either time");
for (const [name, gaps] of Object.entries(again)) {
  const sorted = [...gaps].sort((a, b) => a - b);
  console.log(`  ${name.padEnd(30)} ${String(gaps.length).padStart(4)}${gaps.length ? `   ${sorted[0]} to ${sorted.at(-1)} seconds later` : ""}`);
}

// The player's own answer beside the worker's, within five minutes of it.
const beside = new Map();
for (const fetch of said.filter((one) => one.token)) {
  const near = (player.get(fetch.video) || []).filter((answer) => Math.abs(answer.at - fetch.at) < 300e3);
  const answer = near.find((one) => one.language === fetch.language && one.auto === (fetch.kind === "automatic")) ?? near[0];
  const name = answer ? `player ${answer.served ? "served" : "empty"}, worker ${fetch.came ? "served" : "empty"}` : `no player line, worker ${fetch.came ? "served" : "empty"}`;
  beside.set(name, (beside.get(name) || 0) + 1);
}
console.log("\nthe player's own caption request beside the worker's, for fetches with the video's token");
if (!beside.size) console.log("  nothing yet");
for (const [name, count] of [...beside].sort()) console.log(`  ${name.padEnd(30)} ${String(count).padStart(4)}`);
