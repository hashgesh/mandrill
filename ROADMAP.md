# Mandrill — Yol haritası ve devir notu

> Yeni bir oturum bu dosyayla başlasın: önce bunu, sonra `VISION.md`'yi,
> `bench/RESULTS.md`'yi ve `bench/REAL-WORLD.md`'yi oku.
> Son güncelleme: 2026-11-17, PR #1 merge edildikten sonra.

## Durum

`VISION.md`'deki 6 aşamanın hepsi bitti ve `main`'de (PR #1):

| bileşen | komut | durum |
|---|---|---|
| Howler (review kapısı) | `mandrill review [--goal]` | hazır |
| Tarsier (indeks) | `mandrill index` | hazır |
| Capuchin + Macaque (iş + onarım) | `mandrill do` | hazır |
| Silverback + Troop (plan + zamanlayıcı) | `mandrill plan` / `run` / `status` | hazır |
| Gibbon (keşif düğümleri) | `run` içinde | hazır |
| Gözlemlenebilirlik | `mandrill stats`, `.mandrill/ledger/` | hazır |
| Benchmark | `npm run bench`, `bench/` | hazır |
| Marmoset (bağlam derleyici) | — | kısmen: yalnızca repo haritası |

Ölçülenler:

- **Benchmark** (4 görev × 3 tekrar, `bench/RESULTS.md`): Mandrill 12/12, ortalama $0.35,
  medyan 96 sn; rol tabanlı ekip temeli 12/12, $0.53, 149 sn.
- **Gerçek proje** (commander.js, `bench/REAL-WORLD.md`): 3 upstream değişikliği yeniden
  oynatıldı; ikisi `do` ile ilk denemede geçti, biri `plan`/`run` ile bir Mandrill hatası
  bulup (worktree'ler `.git/` altındaydı, Jest test bulamadı) düzeltildikten sonra geçti.
- **Son iki iyileştirme**, küçük denemelerle: büyük dosyalar aralıkla okunuyor (108 KB
  dosyada Capuchin $0.30 → $0.08); işçiler en küçük değişikliği yapıyor (commander.js
  yardım düzeltmesi +26/−8 → upstream ile aynı +6/−2).

## Açık işler (öncelik sırasıyla)

Her işin sonunda "bitti" ölçütü var. Canlı denemeler kullanıcının Claude planından düşer;
maliyeti önce söyle.

1. **"En küçük değişiklik" kuralının maliyete etkisini ölç.** Tek ölçümde commander.js
   `help-groups` yeniden oynatması $0.34 yerine $0.52 tuttu (13 → 21 tur). `bench/replay.sh`
   ile aynı denemeyi 2 kez daha çalıştır (≈ $1).
   *Bitti:* üç ölçümün ortalaması önceki $0.34'e yakınsa not et; belirgin pahalıysa
   Capuchin promptundaki kuralı yumuşat ve tekrar ölç.
2. **Yeniden oynatmaları benchmark'a bağla.** `bench/replay.sh` şu an elle çalışıyor.
   `bench/` altında bir "replay" görev türü: depo URL'si, düzeltme commit'i, gizli test yolu,
   hata tarifi, kapılar. `npm run bench` bunları da iki sisteme çalıştırsın.
   *Bitti:* REAL-WORLD.md'deki 3 deneme `npm run bench -- --tasks replay-*` ile tekrar
   üretilebiliyor; rol tabanlı ekip de aynı görevlerde ölçülüyor.
3. **Daha zor görevler.** Mevcut 4 görevi iki sistem de çözüyor; farkın nerede açıldığını
   görmek için daha büyük, belirsiz, çok dosyalı görevler ekle (örn. commander.js'ten
   `c324ea3` yardım grupları, `d660967` `Option.implies()`).
   *Bitti:* en az bir sistemin kaldığı görevler var ve nedenleri yazılı.
4. **Macaque'ı gerçek kodda sına.** Gerçek projede Macaque yalnızca bir ortam hatasında
   çağrıldı (doğru davrandı: değişiklik yapmadı). İlk denemede kapıdan kalan gerçek bir kod
   hatası gerekiyor.
   *Bitti:* Macaque'ın gerçek bir kapı hatasını onardığı (ya da onaramadığı) en az bir kayıt.
5. **Daha ucuz modeller.** İndeks ve review için Haiku dene (`index.model`, `review.model`);
   benchmark ile kaliteyi karşılaştır. Tarsier büyük repolarda maliyetin büyük kısmı
   (önbellek oranı ~%4, her paket farklı içerik).
   *Bitti:* hangi ajan için hangi modelin yettiği ölçülmüş ve config varsayılanları buna göre.
6. **Ajanlara sınırlı test çalıştırma.** Capuchin kendi kodunu çalıştıramıyor; testleri
   yalnızca kapılar çalıştırıyor. Kontratlı, yalnızca proje kapılarını çalıştırabilen bir
   araç onarım turlarını azaltabilir. Güvenlik modelini (shell yok) bozmadan tasarla.
7. **Marmoset'i tamamla.** Bağlam derleyici şu an sadece repo haritası veriyor; düğümün
   `reads`'ine göre ilgili dosya aralıklarını önceden derlemek okuma turlarını azaltabilir.
8. **Paketleme ve CI.** npm yayınına hazırlık (`license` şu an `UNLICENSED`), GitHub Actions:
   `typecheck`, `test`, `bench --self-check`.

## Bilinen sınırlamalar

- Howler, sınırdaki "biraz fazla yeniden yapılandırma"yı işaretlemiyor (bariz olanı
  işaretliyor). Bilerek bırakıldı; tek örneğe göre prompt zorlamak ezbere yol açar.
- Gibbon'un önerisi canlı grafa karşı kontrol ediliyor, ama Troop'un uygulamasıyla arasında
  çok kısa bir yarış penceresi var; olursa keşif düğümü "failed" olur, yeniden denenir.
- Düğüm commit'leri ve merge'ler `--no-verify` ile yapılıyor (projenin git hook'ları çalışmaz).
- Review diff'i gizli dosya filtresinden geçmiyor: commit edilmemiş bir `.env` değişikliği
  Howler'a gider (sırları okumak ise politika ile engelli).
- İptal edilen indeks paketlerinin maliyeti `index` çıktısında sayılmıyor (ledger'da sayılıyor).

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
- Bulut oturumunda: commander.js klonu ve `bench/results/` kalıcı değil; yeniden klonla,
  `npm ci` çalıştır. `bench/replays/` altında dual-long kabul testi ve büyük dosya
  fixture'ının üreticisi (`make_bigfile.py`) duruyor.
