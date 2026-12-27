import type { DocsLocaleMessages } from '../docs';
import en from './en';

const ro: DocsLocaleMessages = {
  meta: {
    title: "Centrul de ajutor SoloMD — Găsește ghidul pentru ceea ce vrei să faci",
    description: "Alege o sarcină mai jos, răsfoiește categoriile sau caută în toate ghidurile.",
  },
  ui: {
    ...en.ui,
    navDocs: "Documentație",
    home: "Acasă",
    heroKicker: "Centrul de ajutor SoloMD",
    heroTitle: "Găsește ghidul pentru ceea ce vrei să faci",
    heroLead: "Alege o sarcină mai jos, răsfoiește categoriile sau caută în toate ghidurile.",
    searchPlaceholder: "Caută ghiduri, funcții, scurtături…",
    searchButton: "Caută",
    searchLabel: "Caută",
    searchTitle: "Caută",
    searchDocs: "Caută",
    allCategories: "Toate",
    startHere: "Nou în SoloMD? Începe aici",
    startHereLead: "Trei ghiduri scurte pentru un start rapid.",
    findTask: "Ce vrei să faci?",
    findTaskLead: "Alege obiectivul și mergi direct la ghidul potrivit.",
    allDocs: "Toate ghidurile",
    readGuide: "Citește ghidul",
    newBadge: "Nou",
    updatedBadge: "Actualizat",
    onThisPage: "Pe această pagină",
    prev: "Înapoi",
    next: "Înainte",
    backToDocs: "Înapoi la centrul de ajutor",
    browseDocs: "Răsfoiește documentația",
    browseMenu: "Răsfoiește documentația",
    close: "Închide",
    clear: "Șterge",
    languageNotice: "Conținutul detaliat al ghidului este disponibil în engleză și chineză; navigarea, categoriile și căutarea sunt în română.",
  },
  categories: {
    start: "Primii pași",
    writing: "Scriere și editor",
    files: "Fișiere, imagini și export",
    sync: "Sincronizare și backup",
    automation: "AI, pluginuri și automatizare",
    visual: "Desen și hărți mentale",
  },
  tasks: {
    ...en.tasks,
    publish: "Publică ciorne pe 28+ platforme sau instalează pluginuri",
  },
  docs: {
    ...en.docs,
    'plugins-publish': {
      title: "Pluginuri și publicare pe 28+ platforme",
      lead: "Instalează pluginuri și AI Skills la cerere și trimite ciorne pe 28+ platforme cu jurnale anonimizate.",
      keywords: en.docs['plugins-publish'].keywords,
    },
  },
};

export default ro;
