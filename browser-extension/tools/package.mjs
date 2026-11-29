/* The Chrome Web Store upload, in ../dist/store (ignored by git).
 *
 *   ./ctl build store          (or: node tools/package.mjs)
 *
 * The extension has no build step, so the package is the files it loads and
 * nothing else: no tests, tools or notes. LICENSE and THIRD_PARTY_NOTICES.md
 * go in because the word lists are CC BY-SA and ask for their attribution to
 * travel with them.
 *
 * One file of src/ is left out. sites/survey.js writes the shape of every
 * request a player makes, so that its author can learn a player nobody here
 * can watch. It serves no feature a user has, and a store review has to ask
 * why it is there. The unpacked extension keeps it.
 *
 * There is no Firefox target: see docs/store/submit.md.
 */
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const EXT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = path.resolve(EXT, "..");
const OUT = path.join(ROOT, "dist", "store");
const SURVEY = "src/sites/survey.js";

const manifest = JSON.parse(readFileSync(path.join(EXT, "manifest.json"), "utf8"));
const listed = manifest.content_scripts.filter((entry) => entry.js.includes(SURVEY));
// A renamed or moved survey must fail here rather than ship unnoticed.
if (listed.length !== 1) throw new Error(`${SURVEY} is listed ${listed.length} times in manifest.json, expected once`);
listed[0].js = listed[0].js.filter((file) => file !== SURVEY);

mkdirSync(OUT, { recursive: true });
const staged = mkdtempSync(path.join(OUT, "staged-"));
const zip = path.join(OUT, `subtitle-overlay-${manifest.version}-chrome.zip`);
try {
  for (const part of ["src", "icons", "_locales"]) cpSync(path.join(EXT, part), path.join(staged, part), { recursive: true });
  for (const file of ["LICENSE", "THIRD_PARTY_NOTICES.md"]) cpSync(path.join(ROOT, file), path.join(staged, file));
  rmSync(path.join(staged, SURVEY));
  rmSync(path.join(staged, "icons", "icon.svg"));
  writeFileSync(path.join(staged, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  rmSync(zip, { force: true });
  execFileSync("zip", ["-q", "-r", "-X", zip, ".", "-x", "*.DS_Store"], { cwd: staged });
} finally {
  rmSync(staged, { recursive: true, force: true });
}
console.log(`packaged → ${zip}`);
