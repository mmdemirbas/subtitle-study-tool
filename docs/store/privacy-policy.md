# Subtitle Overlay privacy policy

Last updated: 30 November 2026. Turkish below.

Subtitle Overlay is a browser extension that puts subtitles on a video in your
tab and keeps the words you choose. Its developer runs no server for it and
receives none of your data. It has no analytics and no advertising.

## What is sent, to whom, and when

| What | To | When |
|---|---|---|
| The title, season, episode and film database number of what is playing; your API key | OpenSubtitles | When you search, and on its own when a film or episode of ten minutes or more starts. You can switch the automatic search off per site |
| The subtitle you chose to download | Requested from OpenSubtitles | When it is attached |
| A word or phrase from the subtitles | dictionaryapi.dev and MyMemory | While study mode is on, and when you look a word up |
| Requests for the subtitle files a page or player names | The page's own servers | When you or the automatic step take such a subtitle |
| Searches, words with their line and the film's name, and the running log | A companion program on your own computer (127.0.0.1) | Only if you installed and started it. It can send words and subtitle lines to Google if you give it a Google key |

Each request also carries what any web request carries, such as your IP
address. These services handle what they receive under their own policies.

## What is read in the browser

- The video's position, its length, the page's title and the information the
  page states about what is playing.
- Subtitle tracks of the page. On YouTube, Prime Video, Netflix, Disney+ and
  tabii, the extension reads the list of subtitle files from what the site's
  player receives. On YouTube it reuses the token the player itself sends with
  its caption request. When the player has sent none, the extension asks it to
  show captions for a moment, hidden, and then puts your caption setting back.
- The sound of the film, only to line a subtitle up with the speech. It is
  analysed on your device. It is not recorded, stored or sent. Where the sound
  of the tab is needed, the browser lets the extension hear it only after you
  press its button or a shortcut on that tab.

## What is kept on your device

- Settings and your OpenSubtitles API key.
- Downloaded subtitles and search results.
- Saved words, each with its line, the title, the time and the page's address.
- A running log for fault finding: page addresses and titles, which subtitle
  was attached, timing corrections, subtitle lines, commands and the
  extension's errors. It is on by default. Switch it off in the panel under
  "If this page is not working". It leaves your computer only if you send the
  file to somebody.

Browser extension storage is not encrypted. Removing the extension deletes what
it stored in the browser.

## How the data is used

Only to show subtitles, explain words, keep your word list and find faults.
Data is not sold, is not used for advertising or credit decisions, and is not
used for anything unrelated to that purpose. No person at the developer's end
reads it, because none of it arrives there. The use of information received
from browser APIs adheres to the Chrome Web Store User Data Policy, including
the Limited Use requirements.

## Contact

Questions: https://github.com/mmdemirbas/subtitle-study-tool/issues

---

# Subtitle Overlay gizlilik politikası

Son güncelleme: 30 Kasım 2026.

Subtitle Overlay, sekmenizdeki videoya altyazı koyan ve seçtiğiniz sözcükleri
saklayan bir tarayıcı eklentisidir. Geliştiricinin bu eklenti için sunucusu
yoktur ve hiçbir veriniz ona ulaşmaz. Ölçümleme ve reklam yoktur.

## Ne, kime, ne zaman gönderilir

| Ne | Kime | Ne zaman |
|---|---|---|
| Oynayan yapımın adı, sezonu, bölümü ve film veritabanı numarası; API anahtarınız | OpenSubtitles | Siz aradığınızda ve on dakika ya da daha uzun bir film veya bölüm başladığında kendiliğinden. Otomatik aramayı site bazında kapatabilirsiniz |
| Seçilen altyazının indirme isteği | OpenSubtitles | Altyazı eklenirken |
| Altyazıdan bir sözcük ya da söz öbeği | dictionaryapi.dev ve MyMemory | Çalışma kipi açıkken ve bir sözcüğe baktığınızda |
| Sayfanın ya da oynatıcının adını verdiği altyazı dosyalarının istekleri | Sitenin kendi sunucuları | Böyle bir altyazı alındığında |
| Aramalar, cümlesi ve yapım adıyla sözcükler, çalışma günlüğü | Kendi bilgisayarınızdaki yardımcı program (127.0.0.1) | Yalnızca kurup çalıştırdıysanız. Google anahtarı verirseniz sözcükleri ve altyazı satırlarını Google'a gönderebilir |

Her istek, IP adresi gibi her web isteğinde bulunan bilgileri de taşır. Bu
hizmetler aldıkları veriyi kendi politikalarına göre işler.

## Tarayıcıda ne okunur

- Videonun konumu ve süresi, sayfanın başlığı ve oynayan yapım hakkında
  sayfanın bildirdiği bilgiler.
- Sayfanın altyazıları. YouTube, Prime Video, Netflix, Disney+ ve tabii'de
  eklenti, altyazı dosyalarının listesini sitenin oynatıcısına gelen yanıttan
  okur. YouTube'da oynatıcının kendi altyazı isteğinde gönderdiği belirteci
  yeniden kullanır. Oynatıcı böyle bir istek göndermemişse eklenti ondan
  altyazıyı kısa bir an, görünmeden açmasını ister, sonra altyazı ayarınızı
  eski hâline getirir.
- Filmin sesi, yalnızca altyazıyı konuşmayla hizalamak için. Cihazınızda
  incelenir; kaydedilmez, saklanmaz, gönderilmez. Sekmenin sesi gerektiğinde
  tarayıcı, ancak o sekmede eklentinin düğmesine ya da bir kısayoluna
  bastıktan sonra izin verir.

## Cihazınızda ne saklanır

- Ayarlar ve OpenSubtitles API anahtarınız.
- İndirilen altyazılar ve arama sonuçları.
- Kaydedilen sözcükler: geçtiği cümle, yapımın adı, zaman ve sayfa adresiyle.
- Sorun gidermek için çalışma günlüğü: sayfa adresleri ve başlıkları, eklenen
  altyazı, zamanlama düzeltmeleri, altyazı satırları, komutlar ve eklentinin
  hataları. Varsayılan olarak açıktır; panelde "If this page is not working"
  bölümünden kapatın. Dosyayı siz birine göndermedikçe bilgisayarınızdan
  çıkmaz.

Eklenti deposu şifreli değildir. Eklentiyi kaldırmak, tarayıcıda
sakladıklarını siler.

## Verinin kullanımı

Yalnızca altyazı göstermek, sözcük açıklamak, sözcük listenizi tutmak ve hata
bulmak için kullanılır. Veri satılmaz; reklam, kredi değerlendirmesi ya da bu
amaçla ilgisiz bir iş için kullanılmaz. Tarayıcı API'lerinden alınan bilginin
kullanımı, Sınırlı Kullanım koşulları dahil Chrome Web Mağazası Kullanıcı
Verileri Politikası'na uyar.

## İletişim

Sorular: https://github.com/mmdemirbas/subtitle-study-tool/issues
