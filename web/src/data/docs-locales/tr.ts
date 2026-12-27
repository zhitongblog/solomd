import type { DocsLocaleMessages } from '../docs';

const tr: DocsLocaleMessages = {
  meta: {
    title: 'SoloMD Yardım Merkezi — Rehberler, eğiticiler ve tam metin arama',
    description:
      'SoloMD’de göreve ve kategoriye göre yolunu bul: ilk adımlar, düzenleyici ipuçları, senkronizasyon ve yedekleme, yapay zekâ, çizim, snippet’ler, dışa aktarma, kısayollar ve daha fazlası — tam metin aramayla.',
  },
  ui: {
    navDocs: 'Belgeler',
    home: 'Ana sayfa',
    heroKicker: 'SoloMD Yardım Merkezi',
    heroTitle: 'Yapmak istediğiniz şeyin rehberini bulun',
    heroLead:
      'SoloMD’nin birçok özelliği var — hepsini tek seferde öğrenmeniz gerekmez. Aşağıdan bir görev seçin, kategoriye göre göz atın veya tüm rehberlerde arayın.',
    searchPlaceholder: 'Rehber, özellik, kısayol, hata ara…',
    searchButton: 'Ara',
    searchLabel: 'Yardım merkezinde ara',
    searchTitle: 'Yardım merkezinde ara',
    searchLead:
      'Tüm SoloMD rehberlerinde özellik, görev, kısayol, ayar veya hata mesajına göre arayın.',
    searchHint:
      'Başlıklarda, alt başlıklarda ve metnin tamamında aramak için anahtar kelimeler yazın.',
    searchDocs: 'Belgelerde ara',
    allCategories: 'Tümü',
    startHere: 'SoloMD’de yeni misiniz? Buradan başlayın',
    startHereLead: 'Hızlıca üretken olmak için üç kısa okuma.',
    findTask: 'Ne yapmak istiyorsunuz?',
    findTaskLead:
      'Özellik listesini okumaya gerek yok. İstediğiniz sonucu seçin ve doğrudan rehbere gidin.',
    allDocs: 'Tüm rehberler',
    readGuide: 'Rehberi oku',
    newBadge: 'Yeni',
    updatedBadge: 'Güncellendi',
    onThisPage: 'Bu sayfada',
    prev: 'Önceki',
    next: 'Sonraki',
    backToDocs: 'Yardım merkezine dön',
    browseDocs: 'Belgelere göz at',
    browseMenu: 'Belge menüsünü aç',
    close: 'Kapat',
    filterCategory: 'Kategoriye göre filtrele',
    resultsFor: 'Sonuçlar:',
    resultsCount: '{n} rehber bulundu',
    noResults: 'Eşleşen rehber yok',
    noResultsHint: 'Başka bir anahtar kelime deneyin veya kategorilere göz atın.',
    searchEmpty: 'Tüm SoloMD rehberlerinde arayın',
    searchEmptyHint:
      'Bir özellik adı, “telefonla senkronize et” gibi bir görev, bir kısayol veya hata mesajı yazın. Sonuçlar siz yazarken görünür.',
    searchLoading: 'Tüm rehberler aranıyor…',
    searchError: 'Arama dizini yüklenemedi. Sayfayı yenileyip tekrar deneyin.',
    clear: 'Temizle',
    stillNeedHelp: 'Hâlâ bulamadınız mı?',
    stillNeedHelpText:
      'Ne yapmaya çalıştığınızı söyleyin — GitHub’da bir issue açın veya tartışma başlatın, size yol gösterelim.',
    openIssue: 'Issue aç',
    askGithub: 'GitHub Discussions’ta sor',
    languageNotice:
      'Bu rehber şu anda İngilizce ve Basitleştirilmiş Çince olarak mevcuttur. Yardım merkezinin gezinmesi, kategorileri ve araması sizin dilinize yerelleştirilmiştir.',
    relatedDocs: 'İlgili rehberler',
  },
  categories: {
    start: 'İlk adımlar',
    writing: 'Yazma ve düzenleyici',
    files: 'Dosyalar, görseller ve dışa aktarma',
    sync: 'Senkronizasyon ve yedekleme',
    automation: 'Yapay zekâ ve otomasyon',
    visual: 'Çizim ve diyagramlar',
  },
  tasks: {
    featureMap: 'Çok fazla özellik — hangisini kullanmalıyım?',
    publish: "Taslakları 28+ platformda yayınla veya eklenti ve Skill kur",
    sync: 'Notlarımı telefon ve diğer bilgisayarlarla senkronize et',
    export: 'PDF, Word (.docx) veya HTML olarak dışa aktar',
    draw: 'Şekil, beyaz tahta veya zihin haritası çiz',
    ai: 'Notları yeniden yazmak veya düzenlemek için yapay zekâ kullan',
    shortcuts: 'Klavye kısayolu bul veya değiştir',
    snippets: 'Notları snippet’ler veya betiklerle otomatikleştir',
    images: 'Görsel ekle ve görsel barındırmayı yapılandır',
  },
  docs: {
    'getting-started': {
      title: 'İlk adımlar',
      lead: 'Kurulum, klasör açma, MRU sekme geçişi, dört görünüm modu ve tek tıkla güncelleme — üç dakikalık tur.',
    },
    'feature-map': {
      title: 'Özellik haritası: hangi rehbere ihtiyacım var?',
      lead: 'SoloMD özelliklerinden bunaldınız mı? Yapmak istediğiniz görevden başlayın ve doğrudan doğru rehbere gidin.',
    },
    linux: {
      title: 'Linux gereksinimleri',
      lead: 'SoloMD Linux’umda çalışır mı ve hangi paketi (.deb, .rpm, .AppImage) indirmeliyim? Akış diyagramı ve dağıtım tablosu.',
    },
    editor: {
      title: 'Düzenleyici',
      lead: 'Canlı işleme, iki aşamalı Ctrl+A ve listelerde girintili kod blokları, hücrelere hassas tıklama ve Excel yapıştırma, otomatik başlık numaralandırma, matematik, beyaz tahtalar ve çizim.',
    },
    'markdown-syntax': {
      title: 'Markdown sözdizimi başvurusu',
      lead: 'Otomatik numaralı başlıklar, ==vurgular==, alt/üst simge, listeler, kod blokları, tablolar, KaTeX/LaTeX matematiği, Mermaid, callout’lar, WikiLink’ler ve beyaz tahtalar.',
    },
    shortcuts: {
      title: 'Klavye kısayolları',
      lead: '60+ kısayolun tümü, Typora / Word ön ayarı (kalın için Ctrl+B), MRU sekme geçişi, noktalama dönüştürme ve fare ipuçları.',
    },
    settings: {
      title: 'Ayarlar başvurusu',
      lead: 'Ayar arama, sekme başlığı olarak ilk satır, kaydederken dosya denetimi, salt okunur koruma, noktalama dönüştürme, özel temalar ve DevTools.',
    },
    workspace: {
      title: 'Çalışma alanı ve düzenleme',
      lead: 'Sıralanabilir dosya ağacı, ana hat, tam metin arama, #etiketler, [[geri bağlantılar]], Bases özellik tablosu, günlük notlar, gelen kutusu ve iOS/Android kasaları.',
    },
    images: {
      title: 'Görseller, boyutlandırma ve barındırma',
      lead: 'Yapıştırılan ekran görüntülerinin yeri (_assets, nota başına, Typora şablonları), genişlik ön ayarları, sağ tıkla boyutlandırma ve PicGo / S3 / GitHub yükleme.',
    },
    export: {
      title: 'Dışa aktarma ve kopyalama',
      lead: 'Vektör PDF (içindekiler ve sayfa numaralarıyla), yerel DOCX, bağımsız HTML, PNG, Word olarak kopyala, zengin HTML kopyası ve Excel/Word yapıştırma.',
    },
    sync: {
      title: 'Senkronizasyon, geçmiş ve şifreli bulut yedeği',
      lead: 'Kişisel bulut için üç E2EE modu (WebDAV, yerel şifreli kasa klasörü, doğrudan bulut OpenAPI), GitHub senkronizasyonu ve yerel Git anlık görüntüleri.',
    },
    icloud: {
      title: 'iCloud ile senkronize et',
      lead: 'Hesap ve eklenti yok — not klasörünü iCloud Drive’a koyun. Mac / iPhone / iPad adımları ve çakışma uyarıları.',
    },
    ai: {
      title: 'Yapay zekâ özellikleri',
      lead: '14+ BYOK sağlayıcısı veya yerel Ollama; ajan paneli, zamanlanmış tarifler, yapay zekâ ile yeniden yazma ve RAG anlamsal arama.',
    },
    mcp: {
      title: 'MCP sunucusu',
      lead: 'Notlarınızı Claude Desktop, Claude Code, Codex CLI veya Cursor’dan yönetin — her MCP istemcisinden okuyun, arayın ve yazın.',
    },
    cli: {
      title: 'Komut satırı aracı',
      lead: 'solomd: open, new, list, search, cat — Markdown’ı kabuk ve işlem hatlarında yönetin.',
    },
    'snippets-scripts': {
      title: 'Snippet’ler ve betik snippet’leri',
      lead: 'Değişkenli yeniden kullanılabilir metin snippet’leri ekleyin veya düzenleyici, iletişim kutusu, ilerleme ve özel pencere API’leriyle JavaScript betikleri çalıştırın.',
    },
    'plugins-publish': {
      title: "Eklenti Pazarı ve 28+ Platformda Yayınlama",
      lead: "İsteğe bağlı eklenti ve AI Skill kurun; taslakları canlı giriş rehberi ve maskelenmiş tanılama günlükleriyle 28+ platforma (X, Reddit, Substack, Medium, Dev.to) tek tıkla gönderin.",
      keywords: "eklenti plugins skills yayınla publish unzoo x reddit substack medium",
    },
    'drawing-diagrams': {
      title: 'Çizim, beyaz tahtalar ve zihin haritaları',
      lead: 'Serbest ve şekil tuvaliyle çizin, tldraw beyaz tahtaları oluşturun, Markmap zihin haritalarını görsel olarak düzenleyin ve Mermaid veya PlantUML diyagramları oluşturun.',
    },
  },
};

export default tr;
