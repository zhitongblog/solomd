import type { DocsLocaleMessages } from '../docs';
import en from './en';

const hu: DocsLocaleMessages = {
  meta: {
    title: "SoloMD Súgóközpont — Találd meg a célodhoz illő útmutatót",
    description: "Válassz feladatot alább, böngéssz kategóriák szerint, vagy keress minden útmutatóban.",
  },
  ui: {
    ...en.ui,
    navDocs: "Dokumentáció",
    home: "Kezdőlap",
    heroKicker: "SoloMD Súgóközpont",
    heroTitle: "Találd meg a célodhoz illő útmutatót",
    heroLead: "Válassz feladatot alább, böngéssz kategóriák szerint, vagy keress minden útmutatóban.",
    searchPlaceholder: "Útmutatók, funkciók, gyorsbillentyűk keresése…",
    searchButton: "Keresés",
    searchLabel: "Keresés",
    searchTitle: "Keresés",
    searchDocs: "Keresés",
    allCategories: "Összes",
    startHere: "Új vagy a SoloMD-ben? Kezdd itt",
    startHereLead: "Három rövid olvasmány a gyors induláshoz.",
    findTask: "Mit szeretnél csinálni?",
    findTaskLead: "Válaszd ki a célt, és ugorj rögtön a megfelelő leíráshoz.",
    allDocs: "Összes útmutató",
    readGuide: "Útmutató olvasása",
    newBadge: "Új",
    updatedBadge: "Frissítve",
    onThisPage: "Ezen az oldalon",
    prev: "Előző",
    next: "Következő",
    backToDocs: "Vissza a súgóközpontba",
    browseDocs: "Dokumentáció böngészése",
    browseMenu: "Dokumentáció böngészése",
    close: "Bezárás",
    clear: "Törlés",
    languageNotice: "Az útmutató részletes szövege angolul és kínaiul érhető el; a navigáció, a kategóriák és a keresés magyar nyelvű.",
  },
  categories: {
    start: "Első lépések",
    writing: "Írás és szerkesztő",
    files: "Fájlok, képek és export",
    sync: "Szinkron és mentés",
    automation: "AI, bővítmények és automatizálás",
    visual: "Rajz és gondolattérkép",
  },
  tasks: {
    ...en.tasks,
    publish: "Vázlatok közzététele 28+ platformra vagy bővítmények telepítése",
  },
  docs: {
    ...en.docs,
    'plugins-publish': {
      title: "Bővítmények és 28+ platformos publikálás",
      lead: "Telepíts bővítményeket és AI Skilleket igény szerint, és küldj vázlatokat 28+ platformra.",
      keywords: en.docs['plugins-publish'].keywords,
    },
  },
};

export default hu;
