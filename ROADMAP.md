# Mandrill — Yol haritası ve devir notu

> Yeni bir oturum bu dosyayla başlasın: önce bunu, sonra `VISION.md`'yi,
> `bench/RESULTS.md`'yi ve `bench/REAL-WORLD.md`'yi oku.
> Son güncelleme: 2026-11-18, denetim bulgularının kod tarafı kapatıldı
> (henüz merge edilmedi, canlı ölçümler açık).

## Durum

`VISION.md`'deki 6 aşamanın hepsi `main`'de (PR #1). `roadmap` dalı bunlara ekliyor:

| bileşen | komut / ayar | durum |
|---|---|---|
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
- Review diff'i gizli dosya filtresinden geçmiyor: commit edilmemiş bir `.env` değişikliği
  Howler'a gider (sırları okumak ise politika ile engelli).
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
