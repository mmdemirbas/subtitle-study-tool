/* A search in front of a convergence that never ends. `node tests/stalled-sync.mjs`
 * from browser-extension.
 *
 * From the running log on 2026-11-11: a search waited 26.5 seconds for a
 * convergence that moved nothing, in front of a call the daemon answered in
 * 0.4. The wait is now three seconds, and this is what holds it there.
 *
 * It is its own file because of what it needs. worker.mjs gives the extension
 * a store that refuses every open, cache.js keeps the first answer it gets,
 * and a convergence that fails is over at once - so nothing in that file can
 * make one stall. Here the store accepts the open and never answers it. What
 * stalled in the log was the daemon; the wait in front of the search is the
 * same one either way.
 */
const kept = {};
globalThis.chrome = {
  storage: {
    local: {
      get: async (key) => (typeof key === "string" && key in kept ? { [key]: kept[key] } : {}),
      set: async (items) => void Object.assign(kept, items),
      remove: async (key) => void delete kept[key],
    },
    onChanged: { addListener() {} },
  },
  action: {
    setBadgeText: async () => {},
    setBadgeBackgroundColor: async () => {},
    setTitle: async () => {},
  },
  alarms: { create: async () => {}, clear: async () => {}, get: async () => null },
  runtime: { getManifest: () => ({ version: "test" }), sendMessage: async () => {} },
};
globalThis.indexedDB = { open: () => ({}) };

let searches = 0;
globalThis.fetch = async (url) => {
  const answer = (body) => ({ ok: true, status: 200, json: async () => body });
  if (String(url).endsWith("/health")) return answer({ default_languages: ["en"] });
  if (String(url).includes("/search")) {
    searches += 1;
    return answer({ used: { query: "A Film" }, results: [{ file_id: 7, language: "en", release: "A.Film" }] });
  }
  throw new TypeError("Failed to fetch");
};

// Neither the store nor a timer that is not there keeps Node alive, and a
// process that ends in the middle of the wait reports nothing.
const awake = setInterval(() => {}, 1000);
// Without the limit the search below never returns, and neither would this.
setTimeout(() => {
  console.log("FAIL - a search was still waiting for the convergence after 15 seconds");
  process.exit(1);
}, 15000);
const provider = await import("../src/provider.js");

const results = [];
const t = (name, ok, detail = "") => results.push({ name, ok: Boolean(ok), detail });

t("the daemon is there", (await provider.daemonUp({ force: true })) === true);
let started = Date.now();
const first = await provider.search({ query: "A Film", languages: ["en"] });
let took = Date.now() - started;
t("a search waits three seconds for a convergence, not for as long as it takes",
  took >= 2500 && took < 4500, `${took}ms`);
t("and is then answered by the daemon, which was there all along",
  first?.served_by === "daemon" && first?.results?.[0]?.file_id === 7 && searches === 1,
  `served by ${first?.served_by}, ${searches} calls`);

started = Date.now();
await provider.search({ query: "A Film", languages: ["en"] });
took = Date.now() - started;
t("the search after it does not pay the same three seconds again",
  took < 500 && searches === 2, `${took}ms, ${searches} calls`);

clearInterval(awake);
for (const r of results) console.log(r.ok ? "PASS" : "FAIL", "-", r.name, r.ok ? "" : `→ ${r.detail}`);
console.log(`\n${results.filter((r) => r.ok).length}/${results.length} passed`);
process.exit(results.every((r) => r.ok) ? 0 : 1);
