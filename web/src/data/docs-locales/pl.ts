import type { DocsLocaleMessages } from '../docs';

const pl: DocsLocaleMessages = {
  meta: {
    title: 'Centrum pomocy SoloMD — Poradniki, samouczki i wyszukiwanie pełnotekstowe',
    description:
      'Znajdź swoją drogę w SoloMD według zadania i kategorii: pierwsze kroki, triki edytora, synchronizacja i kopia zapasowa, AI, rysowanie, fragmenty, eksport, skróty i więcej — z wyszukiwaniem pełnotekstowym.',
  },
  ui: {
    navDocs: 'Dokumentacja',
    home: 'Start',
    heroKicker: 'Centrum pomocy SoloMD',
    heroTitle: 'Znajdź poradnik do tego, co chcesz zrobić',
    heroLead:
      'SoloMD ma wiele funkcji — nie musisz uczyć się wszystkiego naraz. Wybierz zadanie poniżej, przeglądaj według kategorii lub przeszukaj wszystkie poradniki.',
    searchPlaceholder: 'Szukaj poradników, funkcji, skrótów, błędów…',
    searchButton: 'Szukaj',
    searchLabel: 'Szukaj w centrum pomocy',
    searchTitle: 'Szukaj w centrum pomocy',
    searchLead:
      'Przeszukuj wszystkie poradniki SoloMD według funkcji, zadania, skrótu, ustawienia lub komunikatu błędu.',
    searchHint: 'Wpisz słowa kluczowe, aby szukać w tytułach, nagłówkach i całym tekście.',
    searchDocs: 'Szukaj w dokumentacji',
    allCategories: 'Wszystkie',
    startHere: 'Pierwszy raz w SoloMD? Zacznij tutaj',
    startHereLead: 'Trzy krótkie teksty, by szybko być produktywnym.',
    findTask: 'Co chcesz zrobić?',
    findTaskLead:
      'Pomiń listę funkcji. Wybierz efekt, jaki chcesz osiągnąć, i przejdź prosto do poradnika.',
    allDocs: 'Wszystkie poradniki',
    readGuide: 'Przeczytaj poradnik',
    newBadge: 'Nowe',
    updatedBadge: 'Zaktualizowane',
    onThisPage: 'Na tej stronie',
    prev: 'Poprzedni',
    next: 'Następny',
    backToDocs: 'Wróć do centrum pomocy',
    browseDocs: 'Przeglądaj dokumentację',
    browseMenu: 'Otwórz menu dokumentacji',
    close: 'Zamknij',
    filterCategory: 'Filtruj według kategorii',
    resultsFor: 'Wyniki dla',
    resultsCount: 'Znaleziono {n} poradników',
    noResults: 'Brak pasujących poradników',
    noResultsHint: 'Spróbuj innego słowa kluczowego lub przejrzyj kategorie.',
    searchEmpty: 'Przeszukaj wszystkie poradniki SoloMD',
    searchEmptyHint:
      'Wpisz nazwę funkcji, zadanie, np. „synchronizacja z telefonem”, skrót lub komunikat błędu. Wyniki pojawiają się podczas pisania.',
    searchLoading: 'Przeszukiwanie wszystkich poradników…',
    searchError:
      'Nie udało się załadować indeksu wyszukiwania. Odśwież stronę i spróbuj ponownie.',
    clear: 'Wyczyść',
    stillNeedHelp: 'Nadal czegoś brakuje?',
    stillNeedHelpText:
      'Powiedz nam, co próbujesz zrobić — otwórz zgłoszenie lub rozpocznij dyskusję na GitHub, a poprowadzimy Cię.',
    openIssue: 'Otwórz zgłoszenie',
    askGithub: 'Zapytaj na GitHub Discussions',
    languageNotice:
      'Ten poradnik jest obecnie dostępny w języku angielskim i chińskim uproszczonym. Nawigacja, kategorie i wyszukiwanie centrum pomocy są zlokalizowane w Twoim języku.',
    relatedDocs: 'Powiązane poradniki',
  },
  categories: {
    start: 'Pierwsze kroki',
    writing: 'Pisanie i edytor',
    files: 'Pliki, obrazy i eksport',
    sync: 'Synchronizacja i kopia zapasowa',
    automation: 'AI i automatyzacja',
    visual: 'Rysowanie i diagramy',
  },
  tasks: {
    featureMap: 'Za dużo funkcji — której użyć?',
    publish: "Publikować szkice na 28+ platformach lub instalować wtyczki",
    sync: 'Synchronizuj notatki z telefonem i innymi komputerami',
    export: 'Eksportuj do PDF, Word (.docx) lub HTML',
    draw: 'Rysuj kształty, tablice lub mapy myśli',
    ai: 'Użyj AI do przepisania lub uporządkowania notatek',
    shortcuts: 'Znajdź lub zmień skrót klawiszowy',
    snippets: 'Automatyzuj notatki za pomocą fragmentów lub skryptów',
    images: 'Wstawiaj obrazy i skonfiguruj hosting obrazów',
  },
  docs: {
    'getting-started': {
      title: 'Pierwsze kroki',
      lead: 'Instalacja, otwieranie folderu, przełączanie kart MRU, cztery tryby widoku i aktualizacja jednym kliknięciem — trzyminutowy przewodnik.',
    },
    'feature-map': {
      title: 'Mapa funkcji: którego poradnika potrzebuję?',
      lead: 'Przytłacza Cię liczba funkcji SoloMD? Zacznij od zadania, które chcesz wykonać, i przejdź prosto do właściwego poradnika.',
    },
    linux: {
      title: 'Wymagania Linux',
      lead: 'Czy SoloMD działa na moim Linuxie i który pakiet (.deb, .rpm, .AppImage) pobrać? Schemat blokowy i tabela dystrybucji.',
    },
    editor: {
      title: 'Edytor',
      lead: 'Podgląd na żywo, dwuetapowe Ctrl+A i wcięte bloki kodu na listach, dokładne klikanie w komórki i wklejanie z Excela, automatyczna numeracja nagłówków, matematyka, tablice i rysowanie.',
    },
    'markdown-syntax': {
      title: 'Dokumentacja składni Markdown',
      lead: 'Nagłówki z automatyczną numeracją, ==podświetlenia==, indeksy dolne i górne, listy, bloki kodu, tabele, matematyka KaTeX/LaTeX, Mermaid, callouty, WikiLinki i tablice.',
    },
    shortcuts: {
      title: 'Skróty klawiszowe',
      lead: 'Wszystkie 60+ skrótów, preset Typora / Word (Ctrl+B na pogrubienie), przełączanie kart MRU, konwersja interpunkcji i triki myszy.',
    },
    settings: {
      title: 'Dokumentacja ustawień',
      lead: 'Wyszukiwanie ustawień, pierwsza linia jako tytuł karty, sprawdzanie pliku przy zapisie, blokada tylko do odczytu, konwersja interpunkcji, własne motywy i DevTools.',
    },
    workspace: {
      title: 'Przestrzeń robocza i organizacja',
      lead: 'Sortowalne drzewo plików, konspekt, wyszukiwanie pełnotekstowe, #tagi, [[linki zwrotne]], tabela właściwości Bases, notatki dzienne, skrzynka odbiorcza i skarbce iOS/Android.',
    },
    images: {
      title: 'Obrazy, rozmiar i hosting',
      lead: 'Gdzie trafiają wklejone zrzuty (_assets, per notatka, szablony Typora), gotowe szerokości, zmiana rozmiaru prawym przyciskiem i wysyłka do PicGo / S3 / GitHub.',
    },
    export: {
      title: 'Eksport i kopiowanie',
      lead: 'Wektorowy PDF (ze spisem treści i numerami stron), natywny DOCX, samodzielny HTML, PNG, Kopiuj jako Word, kopiowanie bogatego HTML i wklejanie z Excela/Worda.',
    },
    sync: {
      title: 'Synchronizacja, historia i szyfrowana kopia w chmurze',
      lead: 'Trzy tryby E2EE na prywatnej chmurze (WebDAV, lokalny szyfrowany folder skarbca, bezpośrednie chmurowe OpenAPI), synchronizacja GitHub i lokalne snapshoty Git.',
    },
    icloud: {
      title: 'Synchronizacja z iCloud',
      lead: 'Bez konta i wtyczek — umieść folder notatek w iCloud Drive. Kroki dla Mac / iPhone / iPad i uwagi o konfliktach.',
    },
    ai: {
      title: 'Funkcje AI',
      lead: 'Ponad 14 dostawców BYOK lub lokalny Ollama; panel agenta, zaplanowane przepisy, przepisywanie AI i wyszukiwanie semantyczne RAG.',
    },
    mcp: {
      title: 'Serwer MCP',
      lead: 'Steruj notatkami z Claude Desktop, Claude Code, Codex CLI lub Cursor — czytaj, szukaj i pisz z dowolnego klienta MCP.',
    },
    cli: {
      title: 'Narzędzie wiersza poleceń',
      lead: 'solomd: open, new, list, search, cat — obsługuj Markdown w powłoce i potokach.',
    },
    'snippets-scripts': {
      title: 'Fragmenty i fragmenty skryptów',
      lead: 'Wstawiaj wielokrotnego użytku fragmenty tekstu ze zmiennymi lub uruchamiaj skrypty JavaScript z API edytora, dialogów, postępu i własnych okien.',
    },
    'plugins-publish': {
      title: "Wtyczki i publikacja na 28+ platformach",
      lead: "Instaluj wtyczki i AI Skills na żądanie i wysyłaj szkice na 28+ platform (X, Reddit, Substack, Medium, Dev.to, Ghost) z podpowiedziami logowania i zanonimizowanymi logami.",
      keywords: "wtyczki plugins skills publikacja publish unzoo x reddit substack medium",
    },
    'drawing-diagrams': {
      title: 'Rysowanie, tablice i mapy myśli',
      lead: 'Rysuj na tablicy odręcznej i kształtów, twórz tablice tldraw, edytuj wizualnie mapy myśli Markmap i renderuj diagramy Mermaid lub PlantUML.',
    },
  },
};

export default pl;
