/**
 * Mandrill's agent roster. Agents are not personas that chat with each other;
 * each name labels one kind of single-use worker (or a deterministic component)
 * in the task graph. See VISION.md → "Ajan kadrosu".
 */
export const ROSTER = {
  bonobo: {
    name: "Bonobo",
    animal: "Bonobo",
    role: "Tek soru: koda bakarak cevaplar, işse hangi komutun işi olduğunu söyler.",
    llm: true,
    status: "available",
  },
  mandrill: {
    name: "Mandrill",
    animal: "Mandril",
    role: "Baş: kullanıcıyla konuşur, işi kendi yapar ya da ekibine verir. Danışman: planın her work düğümü için uzman ajan üretir ve atar, takılan düğüme yeni ajan önerir, iyi çalışanları projede saklar.",
    llm: true,
    status: "available",
  },
  howler: {
    name: "Howler",
    animal: "Uluyan maymun (howler monkey)",
    role: "Review kapısı: diff'i inceler, yapılandırılmış bulgular üretir.",
    llm: true,
    status: "available",
  },
  tarsier: {
    name: "Tarsier",
    animal: "Tarsier",
    role: "Kod tabanı indeksi: dosya başına kalıcı, hash'e bağlı özetler.",
    llm: true,
    status: "available",
  },
  chimp: {
    name: "Chimp",
    animal: "Şempanze",
    role: "Proje hafızası: projenin tanımını, biten her işin notunu ve projenin son durumunu yazar; ajanlar bunları okur.",
    llm: true,
    status: "available",
  },
  silverback: {
    name: "Silverback",
    animal: "Gümüş sırtlı goril",
    role: "Planlayıcı: önce netleştirici sorular sorar, hedefi kontratlı düğümlerden oluşan bir görev grafına çevirir, geri bildirimle revize eder.",
    llm: true,
    status: "available",
  },
  orangutan: {
    name: "Orangutan",
    animal: "Orangutan",
    role: "Plan reviewer (boşluk analizi): planı hedefe ve cevaplara karşı denetler; eksik gereksinim, çelişki, istenmemiş iş, doğrulanamayan kriter arar.",
    llm: true,
    status: "available",
  },
  baboon: {
    name: "Baboon",
    animal: "Babun",
    role: "Plan reviewer (uygulanabilirlik): planın andığı dosya ve kodların gerçekten var olduğunu, her düğümün tek başına başlatılabildiğini ve kabul kriterlerinin çalıştırılabildiğini denetler.",
    llm: true,
    status: "available",
  },
  troop: {
    name: "Troop",
    animal: "Maymun sürüsü",
    role: "Zamanlayıcı (LLM değil): bağımlılıkları çözer, paralel çalıştırır, kaldığı yerden devam eder.",
    llm: false,
    status: "partial", // no result cache (.mandrill/cache/ is created but unused) and no per-node budget yet
  },
  marmoset: {
    name: "Marmoset",
    animal: "Marmoset",
    role: "Bağlam derleyici (LLM değil): düğüme yalnızca gereken dosya ve özetleri toplar.",
    llm: false,
    status: "partial", // the repository map, and a node's reads files up front (work.contextBytes, off by default)
  },
  capuchin: {
    name: "Capuchin",
    animal: "Kapuçin maymunu",
    role: "İşçi: bir work düğümünü uygular (alet kullanan maymun).",
    llm: true,
    status: "available",
  },
  gibbon: {
    name: "Gibbon",
    animal: "Jibon",
    role: "Kaşif: explore düğümlerinde kodu gezer, grafı genişletir.",
    llm: true,
    status: "available",
  },
  macaque: {
    name: "Macaque",
    animal: "Makak",
    role: "Onarıcı: kapıdan geçemeyen düğümün çıktısını düzeltir.",
    llm: true,
    status: "available",
  },
  vervet: {
    name: "Vervet",
    animal: "Vervet maymunu",
    role: "Gözcü: auto modunda, kuralların açık bıraktığı kabuk komutunun hangi konulara girdiğini söyler; çalışır mı, sorulur mu, reddedilir mi kullanıcının seviye ve konu ayarları belirler.",
    llm: true,
    status: "available",
  },
} as const;

export type AgentId = keyof typeof ROSTER;
