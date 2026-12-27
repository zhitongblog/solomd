import type { DocsLocaleMessages } from '../docs';
import en from './en';

const hr: DocsLocaleMessages = {
  meta: {
    title: "SoloMD Centar za pomoć — Pronađite vodič za ono što želite učiniti",
    description: "Odaberite zadatak ispod, pregledajte kategorije ili pretražite sve vodiče.",
  },
  ui: {
    ...en.ui,
    navDocs: "Dokumentacija",
    home: "Početna",
    heroKicker: "SoloMD Centar za pomoć",
    heroTitle: "Pronađite vodič za ono što želite učiniti",
    heroLead: "Odaberite zadatak ispod, pregledajte kategorije ili pretražite sve vodiče.",
    searchPlaceholder: "Pretražite vodiče, značajke, prečace…",
    searchButton: "Traži",
    searchLabel: "Traži",
    searchTitle: "Traži",
    searchDocs: "Traži",
    allCategories: "Sve",
    startHere: "Novi u SoloMD-u? Počnite ovdje",
    startHereLead: "Tri kratka vodiča za brz početak.",
    findTask: "Što želite učiniti?",
    findTaskLead: "Odaberite cilj i odmah otvorite odgovarajući vodič.",
    allDocs: "Svi vodiči",
    readGuide: "Pročitaj vodič",
    newBadge: "Novo",
    updatedBadge: "Ažurirano",
    onThisPage: "Na ovoj stranici",
    prev: "Prethodno",
    next: "Sljedeće",
    backToDocs: "Natrag na centar za pomoć",
    browseDocs: "Pregledaj dokumentaciju",
    browseMenu: "Pregledaj dokumentaciju",
    close: "Zatvori",
    clear: "Očisti",
    languageNotice: "Detaljan tekst vodiča dostupan je na engleskom i kineskom; navigacija, kategorije i pretraga prevedeni su na hrvatski.",
  },
  categories: {
    start: "Početak",
    writing: "Pisanje i uređivač",
    files: "Datoteke, slike i izvoz",
    sync: "Sinkronizacija i sigurnosna kopija",
    automation: "AI, dodaci i automatizacija",
    visual: "Crtanje i umne mape",
  },
  tasks: {
    ...en.tasks,
    publish: "Objavite skice na 28+ platformi ili instalirajte dodatke",
  },
  docs: {
    ...en.docs,
    'plugins-publish': {
      title: "Dodaci i objava na 28+ platformi",
      lead: "Instalirajte dodatke i AI vještine po potrebi te pošaljite skice na 28+ platformi uz anonimizirane zapise.",
      keywords: en.docs['plugins-publish'].keywords,
    },
  },
};

export default hr;
