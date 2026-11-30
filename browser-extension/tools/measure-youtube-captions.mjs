/* What the running log says about YouTube caption files that were asked for
 * with the player's own token, and still came back empty.
 *
 *   node tools/measure-youtube-captions.mjs [--from 2026-10-25] [--to 2026-11-28] [--logs <dir>]
 *
 * Counts only: no video id, no title and no line of text is printed.
 *
 * A `pageSubtitles` line says whether a video's list carried the token (`pot`
 * in its `shape`), and a `pageFetch` line says whether the file had lines. A
 * fetch is counted when the newest list before it, for its video, carried the
 * token. Each table reads [came, empty].
 *
 * The last table is the one to read first on a new stretch of log: since
 * 2026-11-30 the ear writes a `playerCaptions` line for the player's own
 * caption request, and the table sets it beside the worker's fetch for the
 * same video. A player that was served while the worker was not means the
 * worker's request lacks something; both empty means nobody was served. */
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
const lists = new Map(); // video -> the lists posted for it, oldest first
const player = new Map(); // video -> what its player was answered
const asked = []; // every YouTube file asked for, whatever its list said
for (const row of rows) {
  const at = Date.parse(row.at);
  if (row.kind === "pageSubtitles" && row.site === "YouTube" && row.titleId && !row.dropped) {
    const shape = Array.isArray(row.shape) ? row.shape : [];
    if (!lists.has(row.titleId)) lists.set(row.titleId, []);
    lists.get(row.titleId).push({ at, token: shape.includes("pot"), xpe: shape.includes("exp=xpe") });
  } else if (row.kind === "playerCaptions" && row.titleId) {
    if (!player.has(row.titleId)) player.set(row.titleId, []);
    player.get(row.titleId).push({ at, language: row.language, auto: row.auto === true, served: row.size > 0 || row.size === -1 });
  } else if (row.kind === "pageFetch" && YOUTUBE_FILE.test(row.fileId || "")) {
    const [, video, language, kind] = YOUTUBE_FILE.exec(row.fileId);
    asked.push({ at, video, language, kind, fileId: row.fileId, came: !row.error, day: String(row.at).slice(5, 10) });
  }
}

const withToken = [];
for (const fetch of asked) {
  const before = (lists.get(fetch.video) || []).filter((list) => list.at <= fetch.at);
  const newest = before.at(-1);
  if (!newest?.token) continue;
  const firstWithToken = before.find((list) => list.token);
  withToken.push({
    ...fetch,
    xpe: newest.xpe,
    sinceToken: (fetch.at - firstWithToken.at) / 1000,
    hourBefore: asked.filter((other) => other.at < fetch.at && other.at > fetch.at - 3600e3).length,
  });
}
const automatic = withToken.filter((fetch) => fetch.kind === "auto");
const written = withToken.filter((fetch) => fetch.kind !== "auto" && fetch.kind !== "translated");

const table = (title, of, key, order) => {
  const cells = new Map();
  for (const fetch of of) {
    const name = String(key(fetch));
    if (!cells.has(name)) cells.set(name, [0, 0]);
    cells.get(name)[fetch.came ? 0 : 1] += 1;
  }
  const names = order ? order.filter((name) => cells.has(name)) : [...cells.keys()].sort();
  console.log(`\n${title}`);
  for (const name of names) console.log(`  ${name.padEnd(12)} ${String(cells.get(name)[0]).padStart(4)} ${String(cells.get(name)[1]).padStart(5)}`);
};
const tally = (of) => `${of.filter((fetch) => fetch.came).length} came, ${of.filter((fetch) => !fetch.came).length} empty`;

console.log(`logs ${logs}${from ? ` from ${from}` : ""}${to === "9999" ? "" : ` to ${to}`}`);
console.log(`YouTube files asked for: ${asked.length}; with the video's own token on the list: ${withToken.length}`);
console.log(`automatic captions with the token: ${automatic.length} over ${new Set(automatic.map((fetch) => fetch.video)).size} videos - ${tally(automatic)}`);
console.log(`hand-written captions with the token: ${written.length} - ${tally(written)}`);

table("automatic, by day                [came, empty]", automatic, (fetch) => fetch.day);
table("automatic, by YouTube files asked for in the hour before", automatic, (fetch) => (fetch.hourBefore === 0 ? "0" : fetch.hourBefore < 4 ? "1-3" : fetch.hourBefore < 10 ? "4-9" : "10+"), ["0", "1-3", "4-9", "10+"]);
table("automatic, by language", automatic, (fetch) => fetch.language);
table("automatic, by exp=xpe on the list", automatic, (fetch) => fetch.xpe);
table("automatic, by seconds since the token was first on the list", automatic, (fetch) => (fetch.sinceToken < 5 ? "<5" : fetch.sinceToken < 60 ? "5-60" : ">60"), ["<5", "5-60", ">60"]);

// The same file asked for more than once: does a second request help?
const byFile = new Map();
for (const fetch of automatic) {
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
console.log("\nthe same automatic file asked for again");
for (const [name, gaps] of Object.entries(again)) {
  const sorted = [...gaps].sort((a, b) => a - b);
  console.log(`  ${name.padEnd(18)} ${String(gaps.length).padStart(3)}${gaps.length ? `   ${sorted[0]} to ${sorted.at(-1)} seconds later` : ""}`);
}

// The player's own answer beside the worker's, within five minutes of it.
const beside = { "player served, worker served": 0, "player served, worker empty": 0, "player empty, worker served": 0, "player empty, worker empty": 0, "no player line": 0 };
for (const fetch of automatic) {
  const near = (player.get(fetch.video) || []).filter((answer) => Math.abs(answer.at - fetch.at) < 300e3);
  const answer = near.find((one) => one.language === fetch.language && one.auto) ?? near[0];
  if (!answer) beside["no player line"] += 1;
  else beside[`player ${answer.served ? "served" : "empty"}, worker ${fetch.came ? "served" : "empty"}`] += 1;
}
console.log("\nthe player's own caption request beside the worker's (playerCaptions lines, from 2026-11-30)");
for (const [name, count] of Object.entries(beside)) console.log(`  ${name.padEnd(30)} ${String(count).padStart(4)}`);
