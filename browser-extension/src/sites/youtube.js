/* What YouTube's own player is given, overheard.
 *
 * Runs in the PAGE's world (`"world": "MAIN"`, youtube.com only), like the
 * other ears. YouTube tells its player every caption track of a video in the
 * player response: `captions.playerCaptionsTracklistRenderer.captionTracks`,
 * one entry per track with `baseUrl` (the `/api/timedtext` URL), `languageCode`,
 * `name`, `vssId`, and `kind: "asr"` for the auto-generated one. The response
 * is inlined into the first page as `ytInitialPlayerResponse` and fetched as
 * `/youtubei/v1/player` on every navigation after that, since the site is one
 * page. Both are read; the one posted is for the video in the URL, because
 * the player fetches the next video's response ahead of time.
 *
 * Observed live on 2026-09-12 (a public video, no session): six tracks in that
 * shape, 156 `translationLanguages` beside them, and `baseUrl` with
 * `exp=xpe` in its query - which is the one thing that makes this ear more
 * than a list. Read in yt-dlp's extractor (`youtube/_video.py`, master
 * 2026-09-12): a `timedtext` URL whose `exp` is `xpe` or `xpv` answers an empty
 * body unless the request carries a proof-of-origin token, `pot=...&potc=1&
 * c=WEB`, which the page's player makes for itself (BotGuard) and appends to
 * its own timedtext requests. The same fetch from this sandbox got HTTP 200
 * and 0 bytes. So the player's own timedtext requests are overheard too, the
 * three parameters are taken off the first one that carries them, and every
 * track's URL is posted with them on - which means the list is fetchable
 * from the moment the viewer has the player's captions on, in any language,
 * and only then. The worker says so when it gets an empty file.
 *
 * Every track's URL asks for `fmt=vtt`, which the timedtext API serves along
 * with json3, srv1-3, ttml and srt (yt-dlp's `_SUBTITLE_FORMATS`), and the
 * worker reads with `subtitles/vtt.js`. Each track says whether YouTube will
 * translate it (`isTranslatable`) and the response names the languages it
 * translates into (`translationLanguages`); both are posted, and content.js
 * offers a translation for a language of the reader's that the video has no
 * track in. Nothing rewrites the player's own requests. When a file came back
 * empty for want of a token, the player is asked once to show captions; see
 * prime below. The URLs are never written anywhere.
 *
 * The token belongs to a video (yt-dlp, `youtube/pot/utils.py`, read
 * 2026-11-28: a subtitle token is bound to the video id), so it is kept by
 * the video its request named. It was one for the whole page, replaced only
 * when a player made a caption request, so a video watched with captions off
 * went out with the token of the last one watched with them on - in the
 * running log to 2026-11-28, 59 empty files were asked for with a token. */
(() => {
  const MARK = "sso-ear";
  if (window.__ssoYouTubeHooked) return;
  window.__ssoYouTubeHooked = true;

  const PLAYER = /\/youtubei\/v1\/player\b/;
  const TIMEDTEXT = /\/api\/timedtext\b/;
  const responses = new Map();
  const proofs = new Map(); // video id -> the player's token parameters for it
  let shown = "";

  const post = (message) => window.postMessage({ source: MARK, ...message }, location.origin);

  /* The watch page's own element says which video it shows, and says so
   * before the URL catches up on an autoplay into the next one. */
  const currentId = () => {
    const onPage = document.querySelector("ytd-watch-flexy[video-id]")?.getAttribute("video-id");
    if (onPage) return onPage;
    const inQuery = new URLSearchParams(location.search).get("v");
    if (inQuery) return inQuery;
    const inPath = /\/(?:shorts|embed|live|v)\/([\w-]{11})/.exec(location.pathname);
    return inPath ? inPath[1] : "";
  };

  const nameOf = (name) => {
    if (!name || typeof name !== "object") return "";
    if (typeof name.simpleText === "string") return name.simpleText;
    return (Array.isArray(name.runs) ? name.runs : []).map((run) => run?.text ?? "").join("");
  };

  const tracksIn = (response) => {
    const renderer = response?.captions?.playerCaptionsTracklistRenderer;
    const list = Array.isArray(renderer?.captionTracks) ? renderer.captionTracks : [];
    return list
      .filter((track) => track && typeof track.baseUrl === "string")
      .map((track) => ({
        language: track.languageCode ?? "",
        baseUrl: track.baseUrl,
        type: track.kind ?? "",
        displayName: nameOf(track.name),
        forced: false,
        translatable: track.isTranslatable === true,
        keys: Object.keys(track),
      }));
  };

  const translationsIn = (response) => {
    const list = response?.captions?.playerCaptionsTracklistRenderer?.translationLanguages;
    return (Array.isArray(list) ? list : []).map((one) => one?.languageCode).filter((code) => typeof code === "string");
  };

  /* The URL the worker will fetch: the track's, asking for WebVTT, with the
   * player's proof for this video on it when one has been seen. Built at post
   * time so a proof that arrives later reaches every track already listed. */
  const urlFor = (track, id) => {
    let url;
    try {
      url = new URL(track.baseUrl, location.href);
    } catch {
      return "";
    }
    url.searchParams.set("fmt", "vtt");
    for (const [key, value] of Object.entries(proofs.get(id) ?? {})) url.searchParams.set(key, value);
    return url.href;
  };

  const show = () => {
    const id = currentId();
    const found = responses.get(id);
    if (!found || shown === id) return;
    shown = id;
    post({
      type: "tracks",
      titleId: id,
      tracks: found.tracks.map((track) => ({ ...track, baseUrl: undefined, url: urlFor(track, id), format: "vtt" })).filter((track) => track.url),
      translations: found.translations,
      shape: [...found.shape, proofs.has(id) ? "pot" : "no-pot"],
    });
  };

  const noticed = (response) => {
    const id = response?.videoDetails?.videoId;
    if (typeof id !== "string" || !id) return;
    /* Recorded even when empty: a video with no captions must replace the
     * previous video's list, or the panel goes on offering it. */
    const tracks = tracksIn(response);
    let needsProof = false;
    try {
      // `exp` is a list: the player's own request on 2026-11-29 read
      // `exp=xwmhp,xpe`, which a test for the whole value called "no-exp".
      needsProof = tracks.some((track) =>
        (new URL(track.baseUrl, location.href).searchParams.get("exp") || "").split(",").some((one) => one === "xpe" || one === "xpv"),
      );
    } catch {
      // A URL the player could fetch parses.
    }
    responses.set(id, {
      tracks,
      translations: translationsIn(response),
      shape: [...Object.keys(response.captions?.playerCaptionsTracklistRenderer || {}), needsProof ? "exp=xpe" : "no-exp"],
    });
    if (shown === id) shown = "";
    show();
  };

  /* The player's own timedtext request, for its proof. */
  const overheard = (url) => {
    let parsed;
    try {
      parsed = new URL(url, location.href);
    } catch {
      return;
    }
    const pot = parsed.searchParams.get("pot");
    const video = parsed.searchParams.get("v") || currentId();
    if (!pot || !video || proofs.get(video)?.pot === pot) return;
    proofs.set(video, { pot, potc: parsed.searchParams.get("potc") || "1", c: parsed.searchParams.get("c") || "WEB" });
    if (shown === video) shown = "";
    show();
  };

  /* What the player's own caption request was answered with: the status, the
   * size, and the NAMES of what the request carried - never a value. Written
   * down because 59 files in the running log to 2026-11-28 came back empty
   * though their request carried a token, and the log cannot say why. Most
   * are probably the token of another video, which is how it was kept until
   * that day (see the top of this file); but nothing recorded whose token a
   * request carried, or whether the player itself was being served. From
   * here on a `pageFetch` line says `token`, and a `playerCaptions` line with
   * a size beside a `pageFetch` with none says the difference is in the
   * worker's request, where `names` says what the worker's lacks; two
   * empties say YouTube was serving nobody. One line per video, track and
   * outcome. */
  const answered = new Set();
  const noteAnswer = (url, via, status, size) => {
    let query;
    try {
      query = new URL(url, location.href).searchParams;
    } catch {
      return;
    }
    const video = query.get("v") || currentId();
    const key = [video, query.get("lang"), query.get("kind"), query.get("tlang"), status, size > 0].join("|");
    if (!video || answered.has(key)) return;
    answered.add(key);
    post({
      type: "captionAnswer",
      video,
      language: query.get("lang") || "",
      auto: query.get("kind") === "asr",
      translated: query.has("tlang"),
      format: query.get("fmt") || "",
      status,
      size,
      via,
      names: [...new Set(query.keys())].sort(),
    });
  };

  const originalFetch = window.fetch;
  window.fetch = function fetchWithEar(input, init) {
    const url = typeof input === "string" ? input : input?.url;
    const promise = originalFetch.apply(this, arguments);
    if (typeof url === "string") {
      if (PLAYER.test(url)) {
        promise
          .then((response) => response.clone().json().then((data) => noticed(data)))
          .catch(() => {});
      } else if (TIMEDTEXT.test(url)) {
        overheard(url);
        promise
          .then((response) => response.clone().text().then((text) => noteAnswer(url, "fetch", response.status, text.length)))
          .catch(() => {});
      }
    }
    return promise;
  };

  const originalOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function openWithEar(method, url) {
    const target = String(url ?? "");
    if (TIMEDTEXT.test(target)) {
      overheard(target);
      this.addEventListener("load", () => {
        let size = -1; // an answer of a kind that is not measured here
        try {
          const kind = this.responseType;
          if (kind === "" || kind === "text") size = this.responseText.length;
          else if (kind === "json") size = this.response == null ? 0 : JSON.stringify(this.response).length;
          else if (kind === "arraybuffer") size = this.response?.byteLength ?? 0;
          else if (kind === "blob") size = this.response?.size ?? 0;
        } catch {
          // The player's own handler runs regardless.
        }
        noteAnswer(target, "xhr", this.status, size);
      });
    }
    if (PLAYER.test(target)) {
      this.addEventListener("load", () => {
        try {
          const kind = this.responseType;
          if (kind === "" || kind === "text") noticed(JSON.parse(this.responseText));
          else if (kind === "json") noticed(this.response);
        } catch {
          // The player's own handler runs regardless.
        }
      });
    }
    return originalOpen.apply(this, arguments);
  };

  /* The first page's response is inlined, not fetched; and the video changes
   * without a navigation this script would see. Once a second covers both. */
  setInterval(() => {
    const initial = window.ytInitialPlayerResponse;
    const id = initial?.videoDetails?.videoId;
    if (typeof id === "string" && id && !responses.has(id)) noticed(initial);
    show();
  }, 1000);

  /* Captions off, the player makes no caption request and so no token, and the
   * file came back empty: 416 times in the running log to 2026-11-29, the most
   * common failure on YouTube. Asked by the worker after such an answer: turn
   * the player's captions on until its request goes by, then off again, with
   * the player's caption box hidden meanwhile and the viewer's stored caption
   * choice put back. Measured signed out on 2026-11-29 with captions off: the
   * request carried a token and the choice was still off after a reload. */
  const PRIME_LIMIT_MS = 4000;
  const captionChoices = () =>
    Object.fromEntries(Object.keys(localStorage).filter((key) => /caption/i.test(key)).map((key) => [key, localStorage.getItem(key)]));
  const restoreChoices = (saved) => {
    for (const key of Object.keys(captionChoices())) if (!(key in saved)) localStorage.removeItem(key);
    for (const [key, value] of Object.entries(saved)) localStorage.setItem(key, value);
  };
  const playerFor = (video) =>
    [...document.querySelectorAll(".html5-video-player")].find(
      (player) =>
        typeof player.toggleSubtitles === "function" &&
        typeof player.isSubtitlesOn === "function" &&
        player.getVideoData?.()?.video_id === video,
    );

  const proofArrives = async (video) => {
    for (let waited = 0; !proofs.has(video) && waited < PRIME_LIMIT_MS; waited += 100) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return proofs.has(video);
  };

  /* Answers how it ended as well as whether a token came: whether the viewer
   * pressed during it and whether captions were on when it let go. A prime
   * that left the player's captions on is the complaint this has had, and
   * the log is where it shows. */
  const prime = async (video) => {
    const player = playerFor(video);
    if (proofs.has(video) || !player) return { ok: proofs.has(video) };
    /* Captions on and no token: the player asked before this script could
     * hear it, which is what an extension installed under an open tab finds.
     * Told to reload them it asks again, and nothing the viewer set changes.
     * Measured 2026-11-30: one request, captions still on. */
    if (player.isSubtitlesOn()) {
      player.setOption?.("captions", "reload", true);
      return { ok: await proofArrives(video), reloaded: true };
    }
    const saved = captionChoices();
    const hidden = document.createElement("style");
    hidden.dataset.ssoPriming = "";
    hidden.textContent = ".ytp-caption-window-container { visibility: hidden !important }";
    document.documentElement.append(hidden);
    /* A press of the caption key or button while this runs is the viewer's,
     * and whatever it did is left as it did it: no toggle after it, and the
     * stored choice is the one their press wrote.
     *
     * It used to be read as a wish for captions, and they were switched back
     * on behind it. But the caption BUTTON shows captions on while this runs
     * - only the box is hidden - so a viewer who keeps them off presses it to
     * turn them off, which is the opposite wish; and being on, they stayed on
     * for the next video. In the running log from 2026-11-30 to 12-21, 2 of
     * the 51 videos after a primed one began with captions already on. A
     * viewer who pressed meaning "on" finds them off, and one more press does
     * it - where the old reading overrode an "off" and kept overriding it. */
    let asked = false;
    const noteViewer = (event) => {
      if (event.type === "keydown" ? String(event.key).toLowerCase() === "c" : Boolean(event.target?.closest?.(".ytp-subtitles-button"))) asked = true;
    };
    document.addEventListener("keydown", noteViewer, true);
    document.addEventListener("click", noteViewer, true);
    try {
      player.toggleSubtitles();
      await proofArrives(video);
    } finally {
      document.removeEventListener("keydown", noteViewer, true);
      document.removeEventListener("click", noteViewer, true);
      if (!asked) {
        if (player.isSubtitlesOn()) player.toggleSubtitles();
        restoreChoices(saved);
      }
      hidden.remove();
    }
    return { ok: proofs.has(video), viewer: asked, endedOn: player.isSubtitlesOn() };
  };

  /* One prime per video at a time: two tracks fetched at once ask twice and
   * one toggle answers both. Per video, because the answer for one was being
   * handed to the next when the viewer moved on meanwhile. */
  const priming = new Map();
  window.addEventListener("message", (event) => {
    if (event.source !== window || event.data?.source !== MARK) return;
    if (event.data.type === "prime") {
      const video = String(event.data.video || "");
      let going = priming.get(video);
      if (!going) {
        going = prime(video).catch(() => ({ ok: false })).finally(() => priming.delete(video));
        priming.set(video, going);
      }
      going.then((answer) => post({ type: "primed", video, ...answer }));
      return;
    }
    if (event.data.type !== "ask") return;
    shown = "";
    show();
  });
})();
