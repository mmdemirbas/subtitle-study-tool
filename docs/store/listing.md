# Store listing: Subtitle Overlay

Paste these into the Chrome dashboard. The name and the short summary come
from the package, so they are not typed in. The package name is "Subtitle
Overlay", which is what the extension calls itself on screen; the repository
and the website say "Subtitle Study Tool".

| Field | Value |
|---|---|
| Name | Subtitle Overlay |
| Category | Education |
| Language | English; add Turkish from the language list on the listing tab |
| Homepage URL | https://tools.mdemirbas.com/subtitle-study-tool/ |
| Support URL | https://github.com/mmdemirbas/subtitle-study-tool/issues |
| Privacy policy URL | https://github.com/mmdemirbas/subtitle-study-tool/blob/main/docs/store/privacy-policy.md |
| Mature content | No |

## Images

All in `images/`. Rebuild with `node browser-extension/tools/package.mjs`,
then `node browser-extension/tools/store-images.mjs`. The scene and the
subtitles are original to this repository.

| Upload as | File |
|---|---|
| Store icon, 128x128 | `icon-128.png` |
| Screenshot 1, 1280x800 | `screenshot-1-two-subtitles.png` |
| Screenshot 2 | `screenshot-2-study.png` |
| Screenshot 3 | `screenshot-3-panel.png` |
| Screenshot 4 | `screenshot-4-word-list.png` |
| Small promo tile, 440x280 | `promo-small-440x280.png` |
| Marquee, 1400x560 (optional) | `promo-marquee-1400x560.png` |

## Short summary

Taken from the package (109 and 108 characters).

- **EN:** Two subtitles in step over the video you are watching, rare words explained, and your own word list for Anki.
- **TR:** İzlediğiniz videoda iki altyazı birlikte akar; nadir sözcükler açıklanır, sözcük listeniz Anki'ye aktarılır.

## Detailed description, English

```text
Learn a language from what you watch. Put two subtitles on the video in your tab, in the language you are learning and the one you know, both following the player's own clock.

WHERE THE SUBTITLES COME FROM
- The video's own: subtitle tracks that a page offers in the standard way, and those that YouTube, Prime Video and tabii hand to their players.
- OpenSubtitles, with your own free API key, when the page has none. A free account allows a few downloads a day.

WHILE YOU WATCH
- Move the timing by keyboard or on a strip, or let the extension listen to the film and line the subtitle up with the speech.
- Study mode underlines the words that are rare in film dialogue (English and Turkish) and shows their meaning beside the picture.
- Keep a word with the line it was said in, the other subtitle's line, the title and the time.
- Export your words as TSV for Anki, or as JSON.

WHAT LEAVES YOUR BROWSER
- To OpenSubtitles: the title, season and episode of what is playing, and your API key. When a film or an episode of ten minutes or more starts, the extension searches without being asked once a key is set; you can switch this off for each site.
- To dictionaryapi.dev and MyMemory: words from the subtitles while study mode is on, to get their meaning and translation.
- Nothing goes to the developer. No analytics, no ads, no account with us.
- A running log for fault finding is kept in your browser, with page addresses, titles and subtitle lines. You can switch it off in the panel.

WHAT IT DOES NOT DO
- It does not give you films, unlock anything or remove protection. You need to be able to play the video already.
- It does not save video or audio.
- The interface is in English.

OPTIONAL
A companion program in the public repository can run on your own computer for more daily downloads and translation of a missing subtitle. Everything above works without it.

Open source (MIT): https://github.com/mmdemirbas/subtitle-study-tool
The word lists are CC BY-SA 4.0; their sources are listed in the package.
```

## Detailed description, Turkish

```text
İzlediklerinizden dil öğrenin. Sekmenizdeki videoya iki altyazı koyun: öğrendiğiniz dil ve bildiğiniz dil. İkisi de oynatıcının kendi saatine uyar.

ALTYAZILAR NEREDEN GELİR
- Videonun kendisinden: sayfanın standart yolla sunduğu altyazılar ile YouTube, Prime Video ve tabii'nin oynatıcısına verdiği altyazılar.
- Sayfada yoksa, kendi ücretsiz API anahtarınızla OpenSubtitles'tan. Ücretsiz hesap günde birkaç indirmeye izin verir.

İZLERKEN
- Zamanlamayı klavyeyle ya da şerit üzerinde kaydırın; isterseniz eklenti filmi dinleyip altyazıyı konuşmaya göre hizalasın.
- Çalışma kipi, film diyaloglarında nadir geçen sözcüklerin altını çizer (İngilizce ve Türkçe) ve anlamlarını görüntünün yanında gösterir.
- Sözcüğü, geçtiği cümle, öteki altyazıdaki karşılığı, yapımın adı ve zamanıyla birlikte saklayın.
- Sözcüklerinizi Anki için TSV ya da JSON olarak dışa aktarın.

TARAYICINIZDAN NE ÇIKAR
- OpenSubtitles'a: oynayan yapımın adı, sezonu, bölümü ve API anahtarınız. Anahtar tanımlıysa, on dakika ya da daha uzun bir film veya bölüm başladığında eklenti sormadan arama yapar; bunu her site için kapatabilirsiniz.
- dictionaryapi.dev ve MyMemory'ye: çalışma kipi açıkken, anlam ve çeviri almak için altyazıdaki sözcükler.
- Geliştiriciye hiçbir şey gitmez. Ölçümleme, reklam ve bizde hesap yoktur.
- Sorun gidermek için tarayıcınızda bir çalışma günlüğü tutulur; sayfa adresleri, başlıklar ve altyazı satırları içerir. Panelden kapatabilirsiniz.

NE YAPMAZ
- Film sağlamaz, kilit açmaz, korumayı kaldırmaz. Videoyu zaten oynatabiliyor olmanız gerekir.
- Görüntü ya da ses kaydetmez.
- Arayüz İngilizcedir.

İSTEĞE BAĞLI
Herkese açık depodaki yardımcı program, kendi bilgisayarınızda çalışarak günlük indirme sayısını artırır ve eksik altyazıyı çevirebilir. Yukarıdakilerin hepsi onsuz da çalışır.

Açık kaynak (MIT): https://github.com/mmdemirbas/subtitle-study-tool
Sözcük listeleri CC BY-SA 4.0 lisanslıdır; kaynakları paketin içinde yazılıdır.
```
