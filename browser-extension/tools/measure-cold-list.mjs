/* How long the extension's subtitle store takes to answer "what is held" when
 * the service worker has just started - which is what every search waits for.
 *
 *   PLAYWRIGHT_PATH=<dir with playwright-core> node tools/measure-cold-list.mjs [--src <dir>] [--count N]
 *
 * A worker that wakes cold converges with the daemon before its first search
 * (provider.js, sync.js), and the convergence lists the store with
 * `cache.listMeta()`. The memo behind it lives in the worker's memory, so it
 * is empty after every start. This loads the real `subtitles/cache.js` from
 * --src (default: this checkout's src/) into a page on the loopback, fills the
 * store through the module's own `importSubtitle` with one record per
 * subtitle the daemon's cache holds - synthetic SRT text of each file's real
 * size, so nothing copyrighted is copied - then restarts the browser three
 * times on the same throwaway profile and times the first `listMeta()` of
 * each start, the second one in the same start, and `getAllKeys` alone.
 *
 * The page stands in for the worker: same IndexedDB, same module, a fresh
 * module instance per browser start. The OS file cache is not dropped, so a
 * machine that has not touched the profile for hours pays more than this.
 * Headless Brave on a throwaway profile under tmp/; nothing in the real
 * browser profile is read, loaded or written, and the daemon's cache is only
 * listed for its file sizes. */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const args = process.argv.slice(2);
const flag = (name, fallback) => {
	const at = args.indexOf(name);
	return at >= 0 ? args[at + 1] : fallback;
};
const EXTENSION = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const SRC = path.resolve(flag('--src', path.join(EXTENSION, 'src')));
const DAEMON_CACHE = path.resolve(EXTENSION, '..', 'subtitle-daemon', 'cache', 'subtitles');
const WORK = path.resolve(EXTENSION, '..', 'tmp', 'measure-cold-list');
const BRAVE = '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser';
const REAL = path.join(os.homedir(), 'Library/Application Support/BraveSoftware');

const require = createRequire(import.meta.url);
const { chromium } = require(require.resolve('playwright-core', { paths: [process.env.PLAYWRIGHT_PATH] }));

let sizes = fs.existsSync(DAEMON_CACHE)
	? fs.readdirSync(DAEMON_CACHE).filter((name) => name.endsWith('.srt')).map((name) => fs.statSync(path.join(DAEMON_CACHE, name)).size)
	: [];
const count = Number(flag('--count', sizes.length || 494));
if (!sizes.length) sizes = Array.from({ length: count }, () => 66_000);
sizes = Array.from({ length: count }, (_, i) => sizes[i % sizes.length]);

const page = `<!doctype html><title>cold list</title><script type="module">
import * as cache from '/src/subtitles/cache.js';
const WORDS = 'you me what this that know think going right just there here okay come want time look well yeah tell said never'.split(' ');
const stamp = (ms) => new Date(ms).toISOString().slice(11, 23).replace('.', ',');
function srt(size, seed) {
	let text = '', n = 1, at = 1000 + seed;
	while (text.length < size) {
		const words = Array.from({ length: 4 + ((n * 7 + seed) % 9) }, (_, i) => WORDS[(n * 31 + i * 17 + seed) % WORDS.length]);
		text += n + '\\n' + stamp(at) + ' --> ' + stamp(at + 2400) + '\\n' + words.join(' ') + '\\n\\n';
		n += 1; at += 3100;
	}
	return new TextEncoder().encode(text.slice(0, size));
}
window.fill = async (sizes) => {
	for (let i = 0; i < sizes.length; i++) {
		await cache.importSubtitle(1000 + i, srt(sizes[i], i), {
			file_name: 'file-' + i + '.srt', language: i % 2 ? 'tr' : 'en', imdb_id: 'tt' + (100000 + (i >> 1)),
			movie_name: 'Film ' + (i >> 1), release: 'Release.' + i, cached_at: 1700000000 + i,
		});
	}
	return (await cache.listMeta()).length;
};
window.timeReads = async () => {
	const t0 = performance.now();
	const keys = await new Promise((done, fail) => {
		const open = indexedDB.open('sso-subtitles');
		open.onsuccess = () => {
			const request = open.result.transaction('subtitles').objectStore('subtitles').getAllKeys();
			request.onsuccess = () => { open.result.close(); done(request.result.length); };
			request.onerror = () => fail(request.error);
		};
		open.onerror = () => fail(open.error);
	});
	const t1 = performance.now();
	const first = (await cache.listMeta()).length;
	const t2 = performance.now();
	const second = (await cache.listMeta()).length;
	const t3 = performance.now();
	return { keys, held: first, again: second, keysMs: Math.round(t1 - t0), firstListMs: Math.round(t2 - t1), secondListMs: Math.round(t3 - t2) };
};
window.ready = true;
</script>`;

const server = http.createServer((req, res) => {
	const url = new URL(req.url, 'http://x');
	if (url.pathname === '/') {
		res.setHeader('content-type', 'text/html');
		return res.end(page);
	}
	const file = path.resolve(SRC, '.' + url.pathname.replace(/^\/src/, ''));
	if (!url.pathname.startsWith('/src/') || !file.startsWith(SRC + path.sep) || !fs.existsSync(file)) {
		res.statusCode = 404;
		return res.end();
	}
	res.setHeader('content-type', 'text/javascript');
	res.end(fs.readFileSync(file));
});
// One port for the whole run: the store belongs to the origin, port included.
await new Promise((done) => server.listen(0, '127.0.0.1', done));
const ORIGIN = `http://127.0.0.1:${server.address().port}/`;

fs.mkdirSync(WORK, { recursive: true });
const profile = fs.mkdtempSync(path.join(WORK, 'profile-'));
if (profile.startsWith(REAL)) throw new Error(`refusing a path in the real profile: ${profile}`);

async function start() {
	const context = await chromium.launchPersistentContext(profile, {
		executablePath: BRAVE,
		headless: true,
		args: ['--disable-audio-output', '--no-first-run'],
	});
	const tab = context.pages()[0] || (await context.newPage());
	await tab.goto(ORIGIN);
	await tab.waitForFunction(() => window.ready === true);
	return { context, tab };
}

const result = { src: path.relative(path.resolve(EXTENSION, '..'), SRC) || '.', count, bytes: sizes.reduce((a, b) => a + b, 0), starts: [] };
{
	const { context, tab } = await start();
	const t = Date.now();
	result.filled = await tab.evaluate((list) => window.fill(list), sizes);
	result.fillMs = Date.now() - t;
	await context.close();
}
for (let run = 0; run < 3; run++) {
	const { context, tab } = await start();
	result.starts.push(await tab.evaluate(() => window.timeReads()));
	await context.close();
}
server.close();
fs.rmSync(profile, { recursive: true, force: true });
console.log(JSON.stringify(result));
