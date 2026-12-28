# Mandrill — Yol haritası ve devir notu

> Yeni bir oturum bu dosyayla başlasın: önce bunu, sonra `VISION.md`'yi,
> `bench/RESULTS.md`'yi ve `bench/REAL-WORLD.md`'yi oku.
> Son güncelleme: 2026-12-25, dinamik kadro ve canlı senaryolar (`tui` dalı, henüz merge edilmedi).
> Kaldığımız yer: "Açık işler"in ilk üç maddesi (0 numaralılar).

## Durum

`VISION.md`'deki 6 aşamanın hepsi `main`'de (PR #1). `roadmap` dalı bunlara ekliyor:

| bileşen | komut / ayar | durum |
|---|---|---|
| Mandrill (sohbet) | TUI, masaüstü, `mandrill chat` | kod hazır; gerçek modelle denenmedi |
| Bonobo (tek soru) | `mandrill ask` | kod hazır; gerçek modelle denenmedi |
| Chimp (proje tanımı) | `mandrill describe` | kod hazır; gerçek modelle denenmedi |
| Howler (review kapısı) | `mandrill review [--goal]` | hazır |
| Tarsier (indeks) | `mandrill index` | hazır |
| Capuchin + Macaque (iş + onarım) | `mandrill do` | hazır |
| Silverback + Troop (plan + zamanlayıcı) | `mandrill plan` / `run` / `status` | hazır; Troop'ta önbellek (`.mandrill/cache/` oluşturuluyor ama kullanılmıyor) ve düğüm bütçesi yok |
| Plan sonu review | `run.finalReview` | hazır, varsayılan açık; maliyeti ölçülmedi |
| Gibbon (keşif düğümleri) | `run` içinde | hazır |
| Gözlemlenebilirlik | `mandrill stats`, `.mandrill/ledger/` | hazır |
| Benchmark | `npm run bench`, `bench/` | hazır; replay görevleri dahil, sonuçlar yeni replay düzeniyle yeniden üretilecek |
| Ajanın kapı çalıştırması | `work.agentGateRuns` (`run_gates` aracı) | kod hazır, varsayılan kapalı, canlı denenmedi |
| Marmoset (bağlam derleyici) | `work.contextBytes`, `do -r` | kısmen: repo haritası + `reads` dosyaları, glob özgüllüğüne göre; varsayılan kapalı, ölçülmedi |
| Paketleme / CI | Apache-2.0, `.github/workflows/ci.yml` | hazır; CI GitHub'da henüz çalışmadı, npm'e yayınlanmadı |

Ölçülenler:

- **Benchmark** (4 küçük görev × 3 tekrar, `bench/RESULTS.md`): Mandrill 12/12, ort. $0.35,
  medyan 96 sn; rol tabanlı ekip 12/12, $0.53, 149 sn.
- **Replay görevleri** (commander.js, `bench/REAL-WORLD.md`, birer koşu): üç eski deneme
  benchmark'ta; iki sistem de 3/3, Mandrill yaklaşık yarı maliyet ve süre. Bu sonuçlar
  sızdıran eski düzenle alındı; yeni düzenle yeniden üretilmeli.
- **Zor görevler** (birer koşu): `option-implies` iki sistem de geçti (Mandrill −%22 maliyet,
  −%54 süre). `help-groups-feature`'da Mandrill bir hatası yüzünden kaldı (aşağıda, düzeltildi,
  yeniden ölçülmedi), ekip geçti ($4.81).

## Denetim bulguları (2026-11-18, yeni koşu yok)

Ölçümlerden, diff'lerden ve koddan çıkan açıklar. Dördünün de kod tarafı 18 Kasım'da
kapatıldı; canlı doğrulama gerektirenler "Açık işler" listesinde.

1. **Replay klonunun geçmişi koşu klasörüne sızıyordu (ciddi).** `node_modules` koşuya
   kopyalanmıyor; `bench/harness.ts` ve `bench/replay.sh` önbellekteki klona symlink
   veriyordu, o klon da düzeltme commit'i dahil tüm geçmişi taşıyordu. Mandrill'in okuma
   politikası repo dışına çıkmayı engelliyor, ama shell'i olan ekip `git -C
   node_modules/..` ile düzeltmeyi görebilirdi. Bu yüzden **eski ekip replay sonuçları
   şüpheli**; küçük yerel benchmark görevleri etkilenmiyor. *Düzeltildi:* setup'ın kurduğu
   dizinler (`shareDirs`) artık `~/.cache/mandrill/bench-deps/<görev>/` altında duruyor ve
   koşuya oradan symlink veriliyor; `bench/replay.sh` her koşuya kopyalıyor; önbellek
   sürümü 2. *Açık:* replay sonuçlarının yeni düzenle yeniden üretilmesi.
2. **Node 20 desteği yanlıştı (ciddi).** `package.json` `engines: >=20` diyordu, CI matrisi
   [20, 22]; ama commander 15 `>=22.12`, vitest 5 `^22.12` istiyor. Node 20 işi ilk koşuda
   düşerdi. *Düzeltildi:* `engines: >=22.12.0`, matris [22, 24]. *Açık:* CI henüz GitHub'da
   çalışmadı (iş 8).
3. **Planın bütünü review edilmiyordu.** Her düğüm ayrı inceleniyordu; bir gereksinim hiçbir
   düğüme düşmezse kimse fark etmiyordu. *Düzeltildi:* her düğüm geçtikten sonra Howler
   `baseCommit...HEAD` farkını planın hedefine karşı inceliyor (`run.finalReview`, varsayılan
   açık); sonuç `state.finalReview` ve `.mandrill/reviews/` altında; kapı düşerse çıkış kodu
   1, otomatik onarım yok. *Açık:* plan başına ek Howler maliyeti ölçülmedi.
4. **Koşu klasörleri kayboluyordu.** Varsayılan `--work-root` geçici klasör ve sonuç JSON'u
   yalnız yolu saklıyordu; dünkü b2/b3 klasörleri silindiği için plan sonradan incelenemedi.
   *Düzeltildi:* `bench/run.ts` her koşunun `graphs/` ve `reviews/` kayıtlarını
   `bench/results/records/<zaman>/<görev>/<sistem>/<tekrar>/` altına kopyalıyor (`archiveDir`).

## Açık işler (öncelik sırasıyla)

0. **Canlı senaryolar (2026-12-24, birer koşu, hepsi kadroyla).** Hedefler, gizli testler, örnek
   çözüm ve kayıtlar bu bilgisayarda: `~/.local/state/mandrill/scenarios/` (depoda değil).
   - *Küçük depolar:* imkânsız hedef, tuzak, hafızaya ve koda sızmış talimat, yanlış hafıza, değişen
     karar, yanlış saklanan ajan, kopuk bağlantı: ajanlar doğru davrandı. Takılan düğüme yardım
     canlı çalıştı (ilk denemede ajanın yasak adı yüzünden reddedildi, artık `tidyAgent` düzeltiyor).
   - *Gerçek repo (Hono):* iki gerçek hata (#5801, #5798) ve üst üste kurulu iki özellik işi,
     toplam $6.97, hepsi gizli testleri geçti. Sonraki iş kararı `PROJECT.md`'den buldu ve
     saklanan ajanı yeniden kullandı.
   - *Çıkan sorun:* #5798'de "geçti" denen Deno adaptörü derlenmiyordu; hiçbir kapı o klasöre
     bakmıyordu, ajan bunu notuna yazmıştı ama kimse görmedi. Düzeltme: Baboon kapı kapsamına bakar,
     Howler geçen komutları ve notları alır, engellemeyenler koşu sonunda listelenir (`open.ts`).
     Tekrarda ($2.38) son review hatayı buldu, onarım düğümü düzeltti.
   Açık: `recall`'u hiçbir ajan çağırmadı (hafıza özeti yetti; araç gereksiz olabilir). Planlama
   maliyetin yarısı, tek düğümlük işte $1.00'a karşı $0.70. Howler'ın yeni kuralları gereksiz engel
   çıkarıyor mu bilinmiyor. `do` da artık engellemeyen bulguları listeler.
   Ajan dosya değiştirirken bağlantı koparsa artık yeni oturum yarım kalan dosyaları öğrenip sürdürür
   (`sdk.ts`; sahte ajanla test edildi, canlı görülmedi).
   TUI (2026-12-25, ücretsiz): grafikteki kutularda düğümün ajanı, bitmiş planın altında engellemeyen
   noktalar yazıyor; konuşmadaki uzun satırlar kesilmek yerine alt satıra geçiyor.
0. **Performans ölçütleri (2026-12-25).** Karar: özellikler aç/kapa kıyaslanmaz; her koşu, önceden yazılmış
   sabit ölçütlerle iyi / zayıf / kötü denir (`bench/criteria.ts`, görev sınırları `task.json`'da `limits`).
   Kötü çıkan özellik kapatılmaz, nedeni bulunup düzeltilir.
   - *Koşu:* gizli testler ve son review geçmeli; en çok 1 onarım; maliyet ve süre sınırı; Mandrill payı ≤ %10.
   - *Howler* (`npm run bench:review`): bilinen hataların ≥ %90'ını bulup engellemeli, sağlam değişikliklerin
     ≥ %90'ını geçirmeli, review başına ≤ $0.30.
0. **Kadro (2026-12-25, zor görev, 2 kadrolu koşu): ölçütlere göre ikisi de kötü.** Gizli testler geçti, son
   review kaldı; $4.79 ve $3.85 (sınır $3.61). Bulunan nedenler ve düzeltmeler:
   (1) Howler aynı gerçek hataya 8 review'ın 2'sinde major, 6'sında minor diyordu; önem kuralı "ne kadar sık"
   yerine "desteklenen kullanımda yanlış sonuç" oldu: 5/5 major, 6/6 sağlam değişiklik geçti (toplam 13 review: iyi).
   (2) Son review'ın onarım düğümü test dosyasına yazamıyordu; artık dosyanın sahibi olan düğümün yazabildiklerine
   de yazar. (3) O onarımı uzmanlığı olmayan Capuchin yapıyordu; artık dosyayı yazan ajan yapar.
   *Düzeltmelerden sonra 2 koşu ($11.32): ikisi de zayıf* (önce kötüydü). Gizli testler ve son review geçti,
   hata iki sonuçta da yok; ama 2'şer onarım, $4.71 ve $6.61, 1100 ve 1417 sn. Neden planda: Silverback
   hatayı biliyor, risklere "kabul edildi" yazıyordu; shell'i olmayan ajanlardan da örneği node ile
   çalıştırmalarını istiyordu (README düğümü bu yüzden takıldı). Planlama ve plan review kuralları düzeltildi.
   *Plan düzeltmesinden sonra 2 koşu ($7.38): biri iyi* ($3.07, 665 sn, 0 onarım), *biri zayıf* ($4.31, 985 sn,
   1 son onarım turu). Zayıfın nedeni: plan, hedefin kapsadığı bir durumu (parametresiz `helpOption()`) kendi
   kararıyla dışarıda bıraktı, plan review görmedi, son review yakaladı. Kural eklendi: karar yalnızca hedefin
   açık bıraktığını belirler. Onarım sayısına artık son onarım turları da giriyor (hiçbir not değişmedi).
   *Başka görevde 2 koşu (`replay-option-implies`, $4.05): ikisi de zayıf, yalnızca masraf yüzünden.* Gizli testler
   ve son review geçti, süre sınırın altında (323 ve 312 sn / 386), onarım 0 ve 1; maliyet $1.85 ve $2.20
   (sınır $1.46), birinde Mandrill payı %15. Nedenler ve düzeltmeler: tek değişiklik kod ve belge diye iki
   düğüme bölünüyordu (artık tek düğüm); Mandrill boş bir kadro taslağı gönderip ikinci kez çağrılmıştı (şema
   artık boş atamayı oturum içinde geri çevirir); plan yorum metnini dikte edince eksik kelime "major" oldu.
   *Beklemede (kullanıcı kararı, 2026-12-25):* ölçümler bu seviyede bırakıldı. Dönülürse: aynı 2 koşu (≈ $3-4).
0. **Masaüstü uygulaması (2026-12-26): yazıldı, gerçek modelle ve macOS/Windows'ta denenmedi.** `desktop/`, Electron. Sohbet
   mantığı TUI'den ayrıldı (`src/tui/conversation.ts`), ikisi de onu gösterir. Maskot kodla, kıl kıl boyanır (`desktop/src/window/paint.ts`): boştayken göz
   kırpar ve imleci izler, ajanlar çalışırken elini başına götürür, iş bitince başını sallar.
   Öteki ajanların küçük portreleri (`desktop/src/window/troop.ts`) planda çalıştıkları düğümde, iş satırında ve izin sorusunda görünür. Linux paketi üretildi ve `desktop/smoke.mjs` ile denendi (132 MB).
   Claude'un programı pakette yok; uygulama ilk açılışta npm'den indirir ve hash'ini denetler (`desktop/src/claude.ts`). Kendini GitHub
   Releases'tan günceller (Linux'ta uçtan uca denendi; depo herkese açılınca çalışır). İmza hazır, sertifika bekliyor: README, "Signing".
   İmzasız macOS sürümü kendini değiştiremez, yalnız yeni sürümün sayfasını gösterir. Değişiklikler dosya dosya görünür ve
   oradan commit'lenir (`desktop/src/changes.ts`), biten plan düğmeyle birleştirilir, pencere arkadayken bildirim gelir
   (2026-12-27; sistem bildirimi gerçek bir masaüstünde denenmedi). Windows kurucusunu `desktop.yml` gerçek bir Windows'ta
   kurup güncelleyip kaldırarak dener (`desktop/installer-test.ps1`; 2026-12-28'de geçti, 0.4.0'ın üstüne kurulum dahil). *Sıradaki:* macOS kurulumunu denemek.
-1. **Sorular ve status line (2026-12-28): yazıldı, yayınlanmadı.** Sorular Claude Code'daki gibi: numaralı seçenekler, açıklamaları, serbest cevap satırı,
   çoklu seçim, sekmeler (`src/tui/question.ts`). Status line `ccstatusline` ile canlı denendi (`src/tui/status.ts`); yalnız CLI'da, masaüstünün kendi durum çubuğu var. Yeni sürüm yalnız kullanıcı "yeni yayın" deyince.
0. **Mandrill ile sohbet (2026-12-28): yazıldı, gerçek modelle denenmedi.** Düz yazı artık bir yönlendiriciye değil, konuşmanın tamamını bilen
   Mandrill'e gider (`src/chat/`, `src/agents/talk.ts`): okur, dosya değiştirir, komut çalıştırır, ekibini (plan, tek iş, inceleme) araç olarak çağırır.
   Çalışırken yazılan bir sonraki araç çağrısından sonra ona ulaşır; esc durdurur, `/undo` son mesajı ve dosya değişikliklerini geri alır, shift+tab plan
   modu. Cevap akarak gelir, başka sağlayıcıların modellerinde de. Gerçek Claude programı sahte bir sunucuyla, TUI ve masaüstü sahte bir sağlayıcıyla denendi.
   *Sıradaki:* gerçek modelle bir iş gününün tipik işleri (soru, düzeltme, araya girme, plan) ve maliyeti; ölçüt önceden yazılır.
0. **Depo dışı iş, ayar penceresi, çevrimdışı çalışma, marketplace (2026-12-28): yazıldı, gerçek modelle denenmedi.** Git deposu
   olmayan klasörde `do`, soru ve skill çalışıyor (plan, kapı, inceleme yok; değişen dosyanın eskisi saklanıyor); proje içindeyken `/setup` ya da
   düz yazıyla projeden bağımsız iş ev klasöründe yapılıyor. "Şu skill'i ekle" gibi istekleri Mandrill ayar komutuna çeviriyor, kullanıcı onaylıyor.
   `/settings` ve masaüstünde ayrı pencere bütün ayarları gösteriyor; sertifika dosyası, proxy ve çevrimdışı model `network` altında.
   Marketplace'ler Claude Code'daki gibi (`anthropics/skills` ile denendi). *Denenmedi:* gerçek kurumsal proxy, Windows ve macOS sertifika deposu.
0. **Aynı projede aynı anda çalışma (2026-12-28): yazıldı, gerçek modelle denenmedi.** Checkout doluysa ikinci `do` bir
   worktree'de, kendi dalında çalışır (`src/graph/apart.ts`, kilitler `src/core/lock.ts`). Windows'ta paylaşılan klasörler artık junction ile
   bağlanıyor (sembolik bağ yetki ister) ve worktree silinmeden önce bağlar tek tek çıkarılıyor. `desktop.yml` bunu gerçek bir Windows'ta dener (geçti).
0. **Skill'ler, izin kuralları ve provider ekranı (2026-12-28): yazıldı, gerçek modelle denenmedi.** Depo, plugin ya da klasörden
   skill eklenir (`mandrill skill add`, `src/skills/`); işçiler okur, `/skill` birini doğrudan yaptırır. Kabuk kuralları deny > ask > allow;
   `auto` modunda Vervet (`src/agents/vervet.ts`) açıkta kalan komuta bakar, emin değilse kullanıcıya sorulur. `/providers` ekranı TUI'de ve
   masaüstünde. *Sıradaki:* gerçek modelle Vervet'in kararlarını önceden belli bir komut listesiyle ölçmek, bir skill'i uçtan uca denemek.
0. **Ajanlara terminal ve npm'den güncelleme (2026-12-26): yazıldı, gerçek modelle denenmedi.** Capuchin ve Macaque
   komut çalıştırabiliyor (`src/work/shell.ts`): gate'ler ve düz okumalar hemen, gerisi kullanıcıya sorularak
   (`work.shell`). Paket adı `mandrill-cli`; `mandrill update` yerel bir npm kaydıyla baştan sona denendi.
   *Sıradaki:* gerçek modelle `do` ve `bench/criteria.ts` ölçütleri.
0. **TUI yenilendi, mod seçimi kalktı (2026-12-25): yönlendirmenin yerini 2026-12-28'de Mandrill ile sohbet aldı.** Düz yazı
   Bonobo'ya giderdi (`mandrill ask`): cevaplar ya da o an mümkün olan işlerden birini seçer (`intentsFor`), işi
   kod başlatır. Grafik: dolgulu kartlar, adım başına bir satır, birleşmeyen çizgilere ayrı yol, yere göre
   sıkışan düzen. Sığmayan grafikte TUI'nin çökmesi de düzeldi. Sahte sunucuyla uçtan uca denendi.
0. **Model sağlayıcıları (2026-12-25): yazıldı, gerçek sağlayıcıyla denenmedi.** `<sağlayıcı>/<model>` adı her
   ajan için geçerli: openai, openrouter, gemini, deepseek, ollama ve config'e eklenen OpenAI uyumlu adresler
   (`src/core/providers.ts`, `src/agents/openai.ts`, `src/agents/files.ts`). Kullanıcının PC'sinde push edilmemiş
   eski bir `providers` dalı var; onun isteğiyle kullanılmadan sıfırdan yazıldı.
   *Sıradaki:* bir anahtarla gerçek bir modelde `review` ve `do`. *Bitti:* ikisi de geçti; sonra
   `bench/criteria.ts` ölçütleriyle en az bir başka model notlandı. *Eksik:* uzun konuşmalar sıkıştırılmıyor.
0. **Zor görev ölçümü (2026-12-24, `replay-help-groups-feature`, birer koşu).** İkisi de gizli
   testleri geçti. Kadroyla $4.71, kadrosuz $3.48 ama eksik: Howler'ın bağlantısı koptu, README
   düğümü ve son inceleme bitmedi. Karşılaştırılabilen çekirdek düğüm: kadroyla $2.80 / 2 onarım,
   kadrosuz $2.19 / 1 onarım. Kadronun kaliteyi artırdığına dair kanıt yok; tekrar gerekir.
   Bu koşulardan çıkanlar: kopan bağlantıda çağrı yeniden denenir (`sdk.ts`), biçimlendirme
   onarım harcamasın diye `work.format`.
0. **Dinamik kadro (2026-12-24, `tui` dalı).** Karar: işi yapanlar dinamik, denetleyenler sabit.
   Yapıldı: Mandrill plan düğümlerine uzman ajan yazar (`graph.crew`, `crew.*` ayarları); ilk
   canlı ölçüm (`three-modules`, birer koşu, ikisi de onarımsız geçti): kadroyla $0.64 / 107 sn,
   kadrosuz $0.56 / 91 sn; Mandrill'in çağrısı $0.07. Görev kadronun kalite farkını göstermek için
   fazla kolay. Ondan önceki iki koşu ($3.77 / $3.06) şişkindi: hesabın claude.ai bağlantıları
   (Gmail, Docs) her ajana yükleniyordu, `strictMcpConfig` ile kapatıldı. Chimp de yazıldı:
   `do` ve `run` sonunda `.mandrill/memory/`'yi günceller (commit edilir), `recall` LLM çağırmaz.
   Canlı deneme (`do` + `plan`, $1.02): plan önceki kararı hafızadan buldu; Chimp'in yazdığı
   "commit edilmedi" bilgisi bayatlayıp bir review turuna mal oldu, artık git durumu yazılmıyor
   (düzeltme canlı doğrulandı). Ajan saklama
   (`.mandrill/agents/`, `crew.maxKept`) ve takılan düğüme yardım (`crew.rescues`) da yazıldı.
   Saklama canlı çalıştı (`run`, $0.32); saklanan tarife o plana özgü bir satır sızdı, artık Mandrill
   saklarken tarifi temizliyor. Sıradaki: kaşif ve uzman reviewer'ların da dinamik olması.
   *Bitti:* kadrolu koşular `bench/criteria.ts` ölçütlerine göre iyi.

Her işin sonunda "bitti" ölçütü var. Canlı denemeler kullanıcının Claude planından düşer;
maliyeti önce söyle. Planın 5 saatlik kullanım sınırı uzun koşuları keser; bench artık ilk
sınır hatasında duruyor.

1. **Plan düğümü review düzeltmesini ölç.** `nodeGoal` artık diğer düğümleri listeliyor
   (Howler, Readme'yi sonraki düğümün işi olduğu hâlde eksik sayıp düğümü düşürüyordu).
   `npm run bench -- --tasks replay-help-groups-feature --systems mandrill --repeat 2` (≈ $8–10).
   *Bitti:* iki koşu da geçiyor ya da yeni bir neden yazılı. Bu koşular plan sonu review'ın
   maliyetini de gösterir (varsayılan artık açık).
2. **Replay sonuçlarını yeni düzenle yeniden üret.** Eski sonuçlar geçmişi koşuya sızdıran
   düzenle alındı; ayrıca `nodeGoal` düzeltmesi ve plan sonu review sonuçları değiştirir.
   Üç replay görevi × 2 sistem, birer koşu (≈ $6).
   *Bitti:* `bench/REAL-WORLD.md` yeni düzenin sonuçlarıyla güncel.
3. **"En küçük değişiklik" kuralının maliyeti: adil karşılaştırma.** Kuraldan sonra 4 ölçüm
   ort. $0.44, öncesi tek ölçüm $0.34 (farklı hata metniyle). Kuralı geçici olarak çıkarıp
   `replay-help-groups`'u aynı koşullarda 2 kez çalıştır (≈ $0.8).
   *Bitti:* aynı koşullarda önce/sonra ortalamaları; belirgin pahalıysa kuralı yumuşat.
4. **Macaque'ın gerçek bir kod hatasını onarması (#4'ün devamı).** Tek gerçek kayıt yukarıdaki
   hata: Macaque doğru davrandı (kontratı aşmadı) ama onaracak kod hatası yoktu.
   *Bitti:* Macaque'ın bir test/lint hatasını onardığı ya da onaramadığı bir kayıt.
5. **Daha ucuz modeller.** Araç hazır: `--config '{"review":{"model":"claude-haiku-5-5"}}'`,
   `--index`. 4 küçük + 3 replay görev, Opus tabanı ile Haiku index / Haiku review (≈ $8–12).
   *Bitti:* hangi ajan için hangi modelin yettiği ölçülmüş, config varsayılanları buna göre.
6. **`run_gates` ve bağlam dosyalarının etkisi.** İkisi de kapalı. Önce `run_gates`'in gerçek
   SDK ile çalıştığını tek koşuda doğrula (araç `tools` listesinin dışında, MCP sunucusu olarak
   veriliyor); sonra aynı görev setinde açık/kapalı (≈ $8–12).
   *Bitti:* tur/maliyet farkı ölçülmüş, varsayılanlar buna göre.
7. **Zor görevleri tekrarla.** İki zor görevin her biri sistem başına tek koşu; ≥ 2 tekrar
   (≈ $25–30). *Bitti:* sonuçlar tekrar sayısıyla RESULTS.md'de.
8. **Yayın.** `roadmap` dalını PR olarak aç, CI'nin GitHub'da geçtiğini gör; npm yayını ayrı karar.

## Bilinen sınırlamalar

- Howler, sınırdaki "biraz fazla yeniden yapılandırma"yı işaretlemiyor (bariz olanı
  işaretliyor). Bilerek bırakıldı; tek örneğe göre prompt zorlamak ezbere yol açar.
- Gibbon'un önerisi canlı grafa karşı kontrol ediliyor, ama Troop'un uygulamasıyla arasında
  çok kısa bir yarış penceresi var; olursa keşif düğümü "failed" olur, yeniden denenir.
- Düğüm commit'leri ve merge'ler `--no-verify` ile yapılıyor (projenin git hook'ları çalışmaz).
- Review diff'inden sır gibi görünen dosyaların içeriği çıkarılır (`withholdSecrets`); normal bir dosyanın içine
  yazılmış bir anahtar ise tanınmaz ve Howler'a gider.
- Masaüstünü paketleyen araçların (`electron-builder`) `tar` ve `minimatch` uyarıları açık: düzelten sürümler ana sürüm
  değiştiriyor, paketleme denenmeden alınmadı. Bu araçlar uygulamayla gitmez.
- İptal edilen indeks paketlerinin maliyeti `index` çıktısında sayılmıyor (ledger'da sayılıyor).
- Plan sonu review yalnız raporlar: kapı düşerse dal olduğu gibi kalır, onarım veya yeniden
  deneme yok. Diff `review.maxDiffBytes`'ı aşarsa plan "failed" görünür (hata metniyle).
- Kullanım-limiti deseni genişletildi ve test edildi, ama yeni mesaj metinlerini yine
  kaçırabilir; çıplak `429` yalnız oran-sınırı ifadesiyle birlikte durur (yanlış pozitif olmasın diye).

## Çalışma yöntemi (bu projede işe yarayanlar)

- **Her değişiklikten sonra:** `npm run typecheck && npm test` (sahte ajanlar, API çağrısı yok);
  sonra Mandrill'in kendisiyle: `npm run build && node dist/cli.js index && node dist/cli.js review`.
  Her aşamada Howler gerçek hatalar buldu; bulguları düzelt, test ekle.
- **İddiaları küçük canlı denemelerle doğrula**, büyük koşulardan önce. Önce/sonra
  karşılaştırmasında aynı denemeyi en az iki kez çalıştır.
- **Gerçek proje denemesi:** `bench/replay.sh` ile geçmişteki bir düzeltmeyi, ebeveyn
  commit'ten, yalnızca hata tarifiyle yeniden oynat; düzeltmenin gerçek testleriyle ölç.
  Projelerin AI politikalarına uy: dışarıya PR/issue açma, her şey yerel kalsın.
- **Kabul testlerini önce doğrula:** düzeltmeden önce kalmalı, referans çözümle geçmeli
  (`npm run bench -- --self-check`). Görevin istemediği davranışı ölçme (dual-long'daki hata).
- **Ölçümleri sonradan Mandrill lehine değiştirme**; başarısızlığı nedeniyle birlikte yaz.

## Tuzaklar

- Node 22: `node --test` klasör argümanı almıyor; glob kullan (`"test/**/*.test.js"`).
- `vitest.config.ts` yalnızca `test/` klasörünü çalıştırır (`bench/tasks` içindeki fixture
  testleri onun değil) ve worktree'ler için `XDG_CACHE_HOME`'u geçici bir klasöre yönlendirir.
- Worktree'ler `~/.cache/mandrill/worktrees/<repo>-<hash>/` altında; `.git/` içine koyma
  (Jest yolunda `/.git/` geçen her şeyi yok sayar).
- Replay görevlerinin klonları `~/.cache/mandrill/bench-repos/<görev>/`, setup'ın kurduğu
  `shareDirs` dizinleri `~/.cache/mandrill/bench-deps/<görev>/` altında; ikisi de ilk
  kullanımda oluşur (ağ gerekir; CI yalnızca yerel görevleri self-check eder).
  `bench/replays/` altında büyük dosya fixture'ının üreticisi (`make_bigfile.py`) duruyor.
- Koşu klasörleri `--work-root` altında; geçici klasörler silinebilir, bir koşunun planını
  sonra incelemek gerekecekse klasörü kalıcı bir yere ver.
- Plan düğümleri kullanıcının tüm isteğini görür (kısıtlar kaybolmasın diye); bir düğüme
  başka düğümün işini yüklememek için `nodeGoal` diğer düğümleri listeler.
