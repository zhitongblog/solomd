import type { DocsLocaleMessages } from '../docs';
import en from './en';

const ms: DocsLocaleMessages = {
  meta: {
    title: "Pusat Bantuan SoloMD — Cari panduan mengikut tugasan anda",
    description: "Pilih tugasan di bawah, semak kategori, atau cari semua panduan.",
  },
  ui: {
    ...en.ui,
    navDocs: "Dokumentasi",
    home: "Utama",
    heroKicker: "Pusat Bantuan SoloMD",
    heroTitle: "Cari panduan mengikut tugasan anda",
    heroLead: "Pilih tugasan di bawah, semak kategori, atau cari semua panduan.",
    searchPlaceholder: "Cari panduan, ciri, pintasan…",
    searchButton: "Cari",
    searchLabel: "Cari",
    searchTitle: "Cari",
    searchDocs: "Cari",
    allCategories: "Semua",
    startHere: "Baharu dengan SoloMD? Mula di sini",
    startHereLead: "Tiga panduan ringkas untuk bermula pantas.",
    findTask: "Apa yang ingin anda lakukan?",
    findTaskLead: "Pilih hasil yang diingini dan terus ke panduannya.",
    allDocs: "Semua panduan",
    readGuide: "Baca panduan",
    newBadge: "Baharu",
    updatedBadge: "Dikemas kini",
    onThisPage: "Di halaman ini",
    prev: "Sebelumnya",
    next: "Seterusnya",
    backToDocs: "Kembali ke Pusat Bantuan",
    browseDocs: "Semak dokumen",
    browseMenu: "Semak dokumen",
    close: "Tutup",
    clear: "Kosongkan",
    languageNotice: "Isi panduan kini dalam bahasa Inggeris dan Cina; navigasi, kategori dan carian telah dilokalkan ke Bahasa Melayu.",
  },
  categories: {
    start: "Permulaan",
    writing: "Penulisan & editor",
    files: "Fail, imej & eksport",
    sync: "Segerak & sandaran",
    automation: "AI, pemalam & automasi",
    visual: "Lukisan & peta minda",
  },
  tasks: {
    ...en.tasks,
    publish: "Terbitkan draf ke 28+ platform atau pasang pemalam & Skills",
  },
  docs: {
    ...en.docs,
    'plugins-publish': {
      title: "Pemalam & Penerbitan 28+ Platform",
      lead: "Pasang pemalam dan AI Skills mengikut keperluan serta hantar draf ke 28+ platform dengan log diagnostik selamat.",
      keywords: en.docs['plugins-publish'].keywords,
    },
  },
};

export default ms;
