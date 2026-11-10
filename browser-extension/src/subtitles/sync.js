/* Keeping the extension's cache and the daemon's in step.
 *
 * The two cannot be one store. An extension has no filesystem, so it cannot
 * read or write subtitle-daemon/cache/, and the daemon cannot reach IndexedDB.
 * What matters is not that the bytes live in one place but that a download is
 * never spent twice, so the two stores are converged whenever the daemon is
 * reachable: anything either side holds and the other does not gets copied.
 *
 * Direction matters for different reasons.
 *
 * - **Push** is the one that protects quota. A subtitle the extension fetched
 *   while the daemon was stopped is invisible to the daemon, so the next search
 *   through the daemon would rank that upload, miss its cache, and spend a
 *   second download on a file already held.
 * - **Pull** is what makes the daemon's history usable offline. Without it, a
 *   film downloaded through the daemon last week would be re-downloaded by the
 *   extension the first time the daemon is not running.
 *
 * Both run on connect, before any search, so neither side can act on a stale
 * view of what is held.
 */

import * as cache from "./cache.js";

const toBase64 = (bytes) => {
  let binary = "";
  // In chunks: String.fromCharCode with a whole subtitle's worth of arguments
  // overflows the call stack.
  for (let i = 0; i < bytes.length; i += 8192) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192));
  }
  return btoa(binary);
};

/* The browser's own decoder where there is one, and otherwise atob with a
 * plain loop - never Uint8Array.from with a function called per character.
 *
 * That one pulled the daemon's store into a fresh profile at the cost of the
 * whole extension: 5.4s of the worker's 8.3s busy while one YouTube page
 * loaded, 2026-11-07, 481 subtitles of 32MB, and the "4s of CPU when the
 * extension starts" the cost survey of the same day measured was this. On 120
 * of those files under node: 420ms that way, 16ms with the loop, 2ms native,
 * bytes identical. */
export const fromBase64 = (text) => {
  if (typeof Uint8Array.fromBase64 === "function") return Uint8Array.fromBase64(text);
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
};

/**
 * Copy anything either side is missing. Returns what moved.
 *
 * Failures are counted, not thrown: a sync that cannot finish should cost the
 * convergence, not the search the user is waiting for.
 */
export async function converge(daemon, { thenPull = false } = {}) {
  const result = { deleted: 0, pushed: 0, pulled: 0, failed: 0 };

  /* Deletions first, and before anything is listed. A subtitle deleted here
   * while the daemon was stopped is still on the daemon, so pushing or pulling
   * before carrying the deletion out would copy it straight back and undo the
   * user's action. */
  for (const pending of await cache.pendingDeletions()) {
    try {
      await daemon.forget(pending.file_id);
      await cache.clearPendingDeletion(pending.file_id);
      result.deleted++;
    } catch {
      // Stays pending; it will be retried on the next convergence.
      result.failed++;
    }
  }

  let theirs;
  try {
    theirs = await daemon.cached();
  } catch {
    // The daemon went away between the health check and here. Nothing to do.
    return result;
  }
  const theirIds = new Set((theirs.subtitles || []).map((item) => item.file_id));

  /* Metadata to decide, bytes only for what actually moves.
   *
   * The list is here to answer two questions - which ids the daemon is
   * missing, and which ids we are missing - and neither needs a single byte of
   * a subtitle. Reading them anyway is the same cost the search path was
   * measured paying before `listMeta` existed: 40 subtitles at 90KB each is
   * 3.6MB read into a service worker that is killed for holding memory, and it
   * grows with everything ever downloaded. The steady state is the one that
   * matters, because it is the common one - both sides already agree, nothing
   * is pushed, and every one of those bytes was read to conclude that. */
  const mine = await cache.listMeta();
  const myIds = new Set(mine.map((item) => item.file_id));

  for (const entry of mine) {
    if (theirIds.has(entry.file_id)) continue;
    const record = await cache.getSubtitle(entry.file_id);
    // Deleted between the listing and here. Not a failure - there is nothing
    // left to push, and the deletion is the user's own.
    if (!record) continue;
    try {
      const response = await daemon.importSubtitle({
        file_id: record.file_id,
        content: toBase64(record.bytes),
        meta: record.meta,
      });
      if (response.imported) result.pushed++;
    } catch {
      result.failed++;
    }
  }

  /* The other direction is the slow half, and nothing a search needs.
   *
   * Measured 2026-09-14 against the daemon this repo is used with: 350 files
   * held, one copied in every 0.7s, so a fresh profile spends four minutes
   * here - and with the whole convergence awaited before any search, the
   * first "Looking for subtitles…" of a new install stood for four minutes
   * with nothing after it. The daemon ranks a search against its own store,
   * which the copies coming THIS way cannot change; only the deletions and
   * the pushes above can. So with `thenPull` the counts so far are returned
   * now with the copy still running behind `pulling`, and provider.js lets a
   * search go after the first half and makes the cache's own operations wait
   * for the whole. */
  const pulling = (async () => {
    for (const item of theirs.subtitles || []) {
      if (myIds.has(item.file_id)) continue;
      try {
        const response = await daemon.cachedOne(item.file_id, { content: true });
        if (!response.content) {
          result.failed++;
          continue;
        }
        const { file_id: fileId, ...meta } = item;
        await cache.importSubtitle(fileId, fromBase64(response.content), meta);
        result.pulled++;
      } catch {
        result.failed++;
      }
    }
    return result;
  })();
  if (thenPull) return { ...result, pulling };
  return pulling;
}
