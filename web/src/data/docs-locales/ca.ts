import type { DocsLocaleMessages } from '../docs';
import en from './en';

const ca: DocsLocaleMessages = {
  meta: {
    title: "Centre d’ajuda de SoloMD — Troba la guia per al que vols fer",
    description: "Tria una tasca a sota, navega per categoria o cerca en totes les guies.",
  },
  ui: {
    ...en.ui,
    navDocs: "Documentació",
    home: "Inici",
    heroKicker: "Centre d’ajuda de SoloMD",
    heroTitle: "Troba la guia per al que vols fer",
    heroLead: "Tria una tasca a sota, navega per categoria o cerca en totes les guies.",
    searchPlaceholder: "Cerca guies, funcions, dreceres…",
    searchButton: "Cerca",
    searchLabel: "Cerca",
    searchTitle: "Cerca",
    searchDocs: "Cerca",
    allCategories: "Tot",
    startHere: "Nou a SoloMD? Comença aquí",
    startHereLead: "Tres lectures breus per arrencar de pressa.",
    findTask: "Què vols fer?",
    findTaskLead: "Tria el resultat desitjat i ves directament a la guia.",
    allDocs: "Totes les guies",
    readGuide: "Llegeix la guia",
    newBadge: "Nou",
    updatedBadge: "Actualitzat",
    onThisPage: "En aquesta pàgina",
    prev: "Anterior",
    next: "Següent",
    backToDocs: "Torna al centre d’ajuda",
    browseDocs: "Explora la documentació",
    browseMenu: "Explora la documentació",
    close: "Tanca",
    clear: "Neteja",
    languageNotice: "El text detallat d’aquesta guia és en anglès i xinès; la navegació, categories i cerca estan en català.",
  },
  categories: {
    start: "Primers passos",
    writing: "Escriptura i editor",
    files: "Fitxers, imatges i exportació",
    sync: "Sincronització i còpies",
    automation: "IA, complements i automatització",
    visual: "Dibuix i mapes mentals",
  },
  tasks: {
    ...en.tasks,
    publish: "Publica esborranys a 28+ plataformes o instal·la complements",
  },
  docs: {
    ...en.docs,
    'plugins-publish': {
      title: "Complements i publicació a 28+ plataformes",
      lead: "Instal·la complements i AI Skills a demanda i envia esborranys a 28+ plataformes amb registres nets.",
      keywords: en.docs['plugins-publish'].keywords,
    },
  },
};

export default ca;
