# Mandrill — Vizyon

> Ajan işini bir ekip toplantısı gibi değil, bir build sistemi gibi yürüt.

## Tek cümlede

Mandrill, yazılım işini **kontratlı düğümlerden oluşan bir bağımlılık grafına** bölen,
bu grafı **deterministik bir zamanlayıcıyla** çalıştıran ve her düğümü **tek kullanımlık,
özel bağlamla başlatılmış bir ajana** yaptıran bir CLI'dır. Ajanlar birbiriyle konuşmaz;
paylaşılan durum üzerinden çalışır ve her çıktı bir doğrulama kapısından geçer.

## Problem

Bugünkü ajan ekiplerinin çoğu bir insan organizasyonunu taklit ediyor: rolleri olan
ajanlar (planlayıcı, geliştirici, reviewer…) birbirine mesaj atıyor, en üstte de bir
LLM yönetici duruyor. Bu model, pratikte şu sorunları getiriyor:

- **Context switching ve yavaşlık.** Her ajan diğerlerinin konuşmasını okumak zorunda
  kalıyor, bağlam şişiyor, maliyet katlanıyor.
- **Kırılganlık.** Koordinasyon bir LLM'in muhakemesine bağlı. Kilitlenme, döngüye
  girme ve zor işlerden kaçma sık görülüyor.
- **Süreklilik kaybı.** Uzun işlerde durum ajanın hafızasında tutuluyor. Bağlam
  sıfırlandığında tutarlılık kayboluyor.
- **Tekrarlanan iş.** Her değişiklikte kod tabanı baştan okunuyor, aynı işler baştan
  düşünülüyor.
- **Sonradan eklenen denetim.** Review ve güvenlik mimarinin parçası değil, sona
  eklenen bir adım olarak kalıyor.

Darboğaz artık modelin zekâsı değil, sistem mimarisi.

## İlkeler

1. **Konuşma yerine durum.** Ajanlar mesajlaşmaz. Grafı ve çıktıları okuyup yazarlar.
   Tek doğruluk kaynağı diskteki durumdur.
2. **Roller yerine kontratlar.** Bir iş birimini tanımlayan, "kim olduğu" değil;
   neyi okuduğu, ne ürettiği ve hangi kapıdan geçmesi gerektiğidir.
3. **LLM planlar, kod yönetir.** LLM grafı üretir ve yaprak işleri yapar. Zamanlama,
   bağımlılık çözümü, paralellik ve tekrar deneme kararları deterministik koddadır.
4. **Tek kullanımlık ajanlar.** Kalıcı persona yoktur. Her düğüm için temiz bir ajan,
   yalnızca o düğüme göre hazırlanmış (derlenmiş) bir bağlamla başlar.
5. **Artımlılık.** Girdilerinin içerik hash'i değişmeyen düğüm yeniden çalışmaz,
   sonucu önbellekten gelir. Değişiklik, grafta yalnızca etkilediği yere yayılır.
6. **Doğrulama birinci sınıf vatandaştır.** Her düğümün bir kapısı vardır. Kapıdan
   geçemeyen düğüm sohbetle değil, grafa eklenen bir **onarım düğümüyle** düzeltilir.
7. **İnsan kapıda, döngüde değil.** İnsan planı onaylar, kapılarda karar verir;
   ajanların arasında aracılık etmez.

## Mevcut yaklaşımlarla karşılaştırma

| | Mevcut ajan ekipleri | Mandrill |
|---|---|---|
| Koordinasyon | Ajanlar arası mesajlaşma | Paylaşılan durum (graf + çıktılar) |
| Yönetici | LLM orkestratör | Deterministik zamanlayıcı |
| İş tanımı | Roller | Kontratlar (girdi, çıktı, kapı) |
| Ajan ömrü | Kalıcı, bağlamı şişen personalar | Tek kullanımlık, derlenmiş bağlam |
| Süreklilik | Ajan hafızası | Diskteki graf durumu |
| Hata yönetimi | Sohbetle düzeltme | Onarım düğümü |
| Değişiklik | Her şey yeniden düşünülür | Hash tabanlı önbellek, artımlı çalışma |
| Review | Ayrı bir ajan / son adım | Mimarinin parçası olan kapılar |

## Mimari

```
          hedef ("JWT auth ekle")
                   │
                   ▼
   ┌──────────────────────────────┐
   │  Planlayıcı (LLM)            │──► görev grafı (onaya sunulur)
   └──────────────────────────────┘
                   │
                   ▼
   ┌──────────────────────────────┐      ┌──────────────────────┐
   │  Zamanlayıcı (deterministik) │◄────►│  Durum & önbellek    │
   └──────────────────────────────┘      │  (.mandrill/)        │
          │ hazır düğümler (paralel)     └──────────────────────┘
          ▼                                        ▲
   ┌──────────────────────────────┐                │
   │  Bağlam derleyici            │◄── Kod tabanı indeksi
   └──────────────────────────────┘
          │ düğüme özel bağlam
          ▼
   ┌──────────────────────────────┐
   │  İşçi ajan (tek kullanımlık) │──► çıktı (diff, dosya, rapor)
   └──────────────────────────────┘
          │
          ▼
   ┌──────────────────────────────┐
   │  Kapılar                     │──► geçti → bağımlıları serbest bırak
   │  test · tip · lint · review  │──► kaldı → onarım düğümü ekle
   └──────────────────────────────┘
```

### 1. Kod tabanı indeksi

Her dosya için kalıcı bir özet tutulur: ne yaptığı, dışa açtığı semboller, bağımlılıkları.
Özetler içerik hash'ine bağlıdır; yalnızca değişen dosyalar yeniden özetlenir. Planlayıcı
ve bağlam derleyici kodun tamamını değil, bu indeksi okur.

### 2. Planlayıcı

Hedefi ve indeksi alır, bir görev grafı üretir. Her düğümün türü şunlardan biridir:

- **work** — kod/dosya üretir veya değiştirir.
- **explore** — kodu inceler ve grafı genişletir. Önceden parçalanamayan işler için.
- **repair** — kapıdan geçemeyen bir düğümün çıktısını düzeltir. Zamanlayıcı ekler.

### 3. Zamanlayıcı

LLM kullanmaz. Bağımlılıkları çözer, bağımsız düğümleri paralel çalıştırır, önbelleği
kontrol eder, tekrar deneme ve bütçe sınırlarını uygular. Her durum değişikliği diske
yazılır; süreç kesilse de `mandrill run` kaldığı yerden devam eder.

### 4. Bağlam derleyici

Bir düğüm için gereken bağlamı derler: düğümün kontratı, ilgili dosyaların tam metni,
çevresindeki dosyaların özetleri, bağımlı olduğu düğümlerin çıktıları. Fazlası verilmez.

### 5. Kapılar

Her düğümün bir veya birden fazla kapısı vardır:

- **command** — test, tip kontrolü, lint gibi bir komutun çıkış kodu.
- **review** — repodaki kurallara göre çalışan LLM reviewer; yapılandırılmış bulgular üretir.
- **human** — insan onayı.

## Ajan kadrosu

Mandrill'in bileşenleri primat isimleri taşır. Bunlar sohbet eden personalar değil,
grafın içindeki iş türlerinin adlarıdır: her LLM bileşeni tek kullanımlıktır, bazıları
ise hiç LLM kullanmaz. Güncel liste: `mandrill agents`.

| İsim | Hayvan | Görev | LLM | Durum |
|---|---|---|---|---|
| **Vervet** | Vervet maymunu | Gözcü: `auto` modunda, kuralların açık bıraktığı komuta bakar; zararsızı geçirir, gerisini kullanıcıya sordurur | evet | hazır (gerçek modelle denenmedi) |
| **Bonobo** | Bonobo | Tek soru: koddan cevaplar, işse hangi komutun işi olduğunu söyler | evet | hazır (`mandrill ask`) |
| **Howler** | Uluyan maymun | Review kapısı: diff'i inceler, yapılandırılmış bulgular üretir | evet | hazır |
| **Tarsier** | Tarsier (iri gözlü) | Kod tabanı indeksi: dosya başına kalıcı özetler | evet | hazır |
| **Silverback** | Gümüş sırtlı goril | Planlayıcı: soru sorar, hedefi görev grafına çevirir, revize eder | evet | hazır (`mandrill plan`, `--questions`, `--revise`) |
| **Mandrill** | Mandril | Baş: kullanıcıyla konuşur, işi kendi yapar ya da ekibine verir. Danışman: her work düğümü için uzman ajan üretir ve atar, takılan düğüme yeni ajan önerir, iyi çalışanları projede saklar | evet | hazır (TUI, masaüstü, `mandrill chat`; `mandrill plan`, `mandrill run`) |
| **Chimp** | Şempanze | Proje hafızası: projenin tanımı, biten işin notu ve projenin son durumu; ajanlar okur | evet | hazır (`mandrill do`, `mandrill run`, `mandrill describe`, `mandrill memory`) |
| **Troop** | Maymun sürüsü | Zamanlayıcı: bağımlılık, paralellik, önbellek | hayır | kısmen (`mandrill run`: bağımlılık, paralellik, devam; önbellek ve düğüm bütçesi yok) |
| **Marmoset** | Marmoset | Bağlam derleyici: düğüme gereken bağlamı toplar | hayır | kısmen (repo haritası, `reads` dosyaları varsayılan kapalı; bağımlılık çıktıları yok) |
| **Capuchin** | Kapuçin (alet kullanır) | İşçi: work düğümlerini uygular | evet | hazır (`mandrill do`) |
| **Gibbon** | Jibon (ağaçlar arası gezer) | Kaşif: explore düğümleri, grafı genişletir | evet | hazır (`mandrill run`) |
| **Orangutan** | Orangutan | Plan reviewer: planı hedefe ve cevaplara karşı denetler (eksik, çelişki, istenmemiş iş) | evet | hazır (`mandrill plan`) |
| **Baboon** | Babun | Plan reviewer: planın andığı dosyaları ve uygulanabilirliğini denetler | evet | hazır (`mandrill plan`) |
| **Macaque** | Makak | Onarıcı: kapıdan geçemeyen çıktıyı düzeltir | evet | hazır (`mandrill do`) |

## Düğüm kontratı (taslak)

```ts
type NodeKind = "work" | "explore" | "repair";

interface TaskNode {
  id: string;
  kind: NodeKind;
  goal: string;                 // düğümün tek cümlelik amacı
  dependsOn: string[];          // önce tamamlanması gereken düğümler
  reads: string[];              // glob'lar: bağlam derleyicinin dahil edeceği dosyalar
  writes: string[];             // glob'lar: düğümün değiştirmesine izin verilen dosyalar
  gates: Gate[];                // geçmesi gereken kapılar
  budget?: { maxTurns?: number; maxRetries?: number };
}

type Gate =
  | { type: "command"; run: string }
  | { type: "review"; rules?: string }   // ör. ".mandrill/review-rules.md"
  | { type: "human"; prompt: string };

type NodeStatus = "pending" | "ready" | "running" | "passed" | "failed" | "cached";
```

`writes` alanı hem güvenlik sınırıdır (ajan izin verilmeyen dosyaya dokunamaz) hem de
zamanlayıcının çakışan düğümleri aynı anda çalıştırmamasını sağlar.

## Durum düzeni

```
.mandrill/
  index/          dosya özetleri (hash'e göre)
  graphs/<id>/    graph.json, düğüm durumları, çıktılar, kapı sonuçları
  cache/          girdi hash'i → çıktı eşlemesi
  config.json     model seçimi, bütçeler, varsayılan kapılar
  review-rules.md reviewer kapısının kuralları
```

## CLI

```
mandrill index                    # kod tabanı indeksini oluştur / güncelle
mandrill plan "<hedef>"           # görev grafını üret, onaya sun
mandrill run [graph]              # grafı çalıştır (kaldığı yerden devam eder)
mandrill status [graph]           # düğüm durumları, kapı sonuçları, maliyet
mandrill review [diff|PR]         # tek düğümlük hızlı mod: yalnızca review kapısı
mandrill do "<küçük iş>"          # tek düğümlük hızlı mod: plan + çalıştır + kapı
```

## Teknoloji

- **Dil:** TypeScript (strict), Node.js LTS.
- **Ajan çalışma zamanı:** Claude Agent SDK. Her işçi ajan ayrı bir SDK oturumudur;
  araç izinleri düğümün `reads`/`writes` alanlarından türetilir.
- **Durum:** Düz dosyalar (JSON). Sonradan gerekirse SQLite.
- **Dağıtım:** npm paketi (`npx mandrill`).

## Yol haritası

1. **Temel + review kapısı.** Proje iskeleti, `.mandrill/` düzeni, `mandrill review`.
   Tek başına kullanılabilir ilk değer.
2. **İndeks.** `mandrill index`; hash tabanlı, artımlı dosya özetleri.
3. **Tek düğümlük çalıştırma.** `mandrill do`: bağlam derleyici + işçi ajan + kapılar +
   onarım döngüsü.
4. **Graf.** `mandrill plan` / `run` / `status`; deterministik zamanlayıcı, paralellik,
   önbellek, kaldığı yerden devam.
5. **Keşif düğümleri ve dinamik graf.** Çalışma sırasında genişleyen planlar.
6. **Gözlemlenebilirlik.** Düğüm başına maliyet, süre ve kapı istatistikleri (`mandrill stats`, `.mandrill/ledger/`).

## Kapsam dışı (şimdilik)

- Ajanlar arası serbest sohbet ve kalıcı personalar.
- IDE eklentisi; Mandrill önce bir CLI'dır.

## Riskler

- **Plan kalitesi.** Her şey grafın kalitesine bağlı. Önlem: planın insan onayına
  sunulması, keşif düğümleri ve onarım döngüsü.
- **Küçük işlerde ek yük.** Kontrat yazmak küçük işler için ağır olabilir. Önlem:
  `mandrill do` ve `mandrill review` gibi tek düğümlük hızlı modlar.
- **Önbellek doğruluğu.** Girdi hash'i, çıktıyı etkileyen her şeyi kapsamalı (dosyalar,
  kontrat, kurallar, model ayarları). Aksi hâlde bayat sonuçlar gelir.

## Başarı ölçütleri

Ölçüm düzeneği: [bench/](bench/README.md) — aynı model ve görevlerle Mandrill'i rol
tabanlı bir ekip temeline (LLM lider + planner/developer/reviewer alt ajanları)
karşı çalıştırır; sonuçları yalnızca gizli kabul testleri belirler.


- Aynı işte, rol tabanlı bir ajan ekibine göre daha düşük token maliyeti ve süre.
- Kesintiye uğrayan uzun bir işin, kayıpsız devam edebilmesi.
- Kapılardan geçen çıktıların insan review'unda kabul oranı.
