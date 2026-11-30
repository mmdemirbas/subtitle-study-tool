# Review fields: Subtitle Overlay

## Single purpose (Chrome, Privacy tab)

```text
Watch a video with subtitles that help you learn its language: put subtitles on the video in the tab, keep them in time, explain the words in them and keep the ones the viewer chooses.
```

## Permission justifications (Chrome, Privacy tab)

| Permission | Paste |
|---|---|
| activeTab | The toolbar button and shortcuts act on the current tab. Chrome allows tab audio capture only for a tab the user has invoked the extension on. |
| scripting | Injects the subtitle overlay into tabs that were already open when the extension was installed or updated. |
| storage | Saves settings, the user's OpenSubtitles API key, saved words and timing corrections. |
| unlimitedStorage | Keeps downloaded subtitles, the saved word list and the local fault log, which together can pass the default quota. |
| webNavigation | Finds which frame of a page holds the video (players are often in nested cross-origin frames) and stops audio capture when the tab navigates. |
| downloads | Saves the extension's own fault log to a file when the user asks on the report page, or when the local buffer is full. |
| alarms | After the optional local companion stops answering, checks once a minute whether it is back. |
| tabCapture | Where the video element cannot be captured (protected video), the tab's sound is used to line the subtitle up with the speech. It is analysed on the device, never recorded or sent. |
| offscreen | The document that receives that tab sound, analyses it and plays it back; a service worker cannot. |

Host permission (one field for all of them):

```text
Videos with missing subtitles can be on any site, often inside a cross-origin frame, so the overlay has to be able to run on every page; it draws nothing on a page with no video. The same access fetches the subtitle files a page names and the words' meanings (api.dictionaryapi.dev, api.mymemory.translated.net). api.opensubtitles.com and opensubtitles.com/org are where subtitles are searched and downloaded with the user's own key. http://127.0.0.1:8794 is an optional companion program on the user's own computer. Scripts marked world MAIN run only on Prime Video/Amazon, Netflix, Disney+, tabii and YouTube; they read a copy of the subtitle list the player receives and change nothing about playback.
```

## Remote code

"No, I am not using remote code." Every script is in the package. Subtitle
files and dictionary answers are data, inserted as text.

## Data usage (Chrome checkboxes)

| Category | Tick | Why |
|---|---|---|
| Authentication information | Yes | The user's OpenSubtitles API key |
| Web history | Yes | Page addresses and titles with saved words and in the local log; titles sent to OpenSubtitles |
| User activity | Yes | Timing corrections and commands in the local log; the player's subtitle list is read from its network answers |
| Website content | Yes | Titles, subtitle text, the film's sound analysed on the device |
| Personally identifiable, health, financial, personal communications, location | No | |

Tick all three certifications.

## Test instructions (Chrome)

```text
No companion program is needed. The repository has an optional local daemon; the extension works fully without it, and nothing in this test uses it.

A. Without any key: open a public YouTube video longer than a minute that has captions. Turn the player's captions on once (YouTube gives its caption files only to a player that has asked for them; the extension asks the player itself when they are off, and turning them on by hand is the sure way). Open the panel with Ctrl+Shift+K (Mac: Command+Shift+K) or the CC button that appears over the video, and choose one of the video's own subtitles in Find.
B. With search: paste this OpenSubtitles test key in the extension's options: <PASTE A TEST KEY HERE, NEVER COMMIT IT>. Play any page with a video, open the panel, type a film title in Find and attach a result.
C. Study mode: in the panel, switch study on. Rare words are underlined and explained; Save keeps one; the options page lists it and exports TSV.
```

## Policy pages these answers follow

- https://developer.chrome.com/docs/webstore/cws-dashboard-privacy
- https://developer.chrome.com/docs/webstore/program-policies/policies
- https://developer.chrome.com/docs/webstore/program-policies/limited-use
- https://developer.chrome.com/docs/webstore/program-policies/user-data-faq
- https://developer.chrome.com/docs/webstore/program-policies/mv3-requirements
- https://developer.chrome.com/docs/webstore/troubleshooting
- https://developer.chrome.com/docs/webstore/images
