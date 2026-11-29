# Submit Subtitle Overlay

`./ctl build store` writes `dist/store/subtitle-overlay-<version>-chrome.zip`.
It is the files the extension loads, without `src/sites/survey.js`.

## Before the upload

1. Unzip the package into a new folder and load that folder unpacked.
2. Try test instructions A, B and C in `review.md` on it. A has not been run
   on this package. It is the reviewer's only test without a key.
3. Make an OpenSubtitles API key for reviewers and paste it into the
   instructions in the dashboard only.

## Chrome Web Store

1. Register and pay the one-time fee: https://chrome.google.com/webstore/devconsole
   (https://developer.chrome.com/docs/webstore/register).
2. Turn on 2-Step Verification on that Google account.
3. Set the publisher name and verify the contact email
   (https://developer.chrome.com/docs/webstore/set-up-account).
4. Items > New item > upload the zip.
5. Store listing tab: `listing.md` and `images/`.
6. Privacy tab: `review.md`, and the privacy policy URL from `listing.md`.
7. Distribution tab: free. Unlisted first is a way to get through review before
   anybody finds the page; the review rules are the same.
8. Test instructions tab: `review.md`.
9. Submit for review. https://developer.chrome.com/docs/webstore/publish

## Risks of rejection

- **Copyrighted media.** The policy refuses products that "encourage,
  facilitate, or enable the unauthorized access, download, or streaming of
  copyrighted content". The extension plays nothing by itself, but it fetches
  subtitle files from streaming players and from OpenSubtitles.
- **YouTube's token.** Reusing the player's proof-of-origin token to fetch
  captions can be read as getting round a site's protection. Netflix, Disney+
  and tabii scripts wrap the page's own functions. Netflix and Disney+ have
  never been seen working on a live playback; leaving them out of the package
  removes questions about features nobody can demonstrate.
- **Breadth.** All sites, scripts in the page's world, tab capture: expect a
  slower, manual review (https://developer.chrome.com/docs/webstore/review-process).
- **Testing.** Search needs a key the reviewer does not have unless given one.
  A public demo page with a long video and `<track>` subtitles of our own
  would give a test that needs neither a key nor YouTube.

The companion daemon is not a reason for rejection: nothing needs it.

## Firefox Add-ons: not ready, do not upload

The extension has never run in Firefox. Mozilla's linter reports, on the
Chrome package: no `background.scripts` fallback for the service worker, no
add-on id, no data collection declaration, and no `tabCapture` or `offscreen`
APIs (so listening to protected video cannot work there). The styles are
applied with `adoptedStyleSheets` from content scripts, which also needs a
check in Firefox. It is a porting task with its own testing.
