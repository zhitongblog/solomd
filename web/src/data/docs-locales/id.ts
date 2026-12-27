import type { DocsLocaleMessages } from '../docs';
import en from './en';

const id: DocsLocaleMessages = {
  meta: {
    title: "Pusat Bantuan SoloMD — Temukan panduan sesuai kebutuhan Anda",
    description: "Pilih tugas di bawah, jelajahi kategori, atau cari seluruh panduan.",
  },
  ui: {
    ...en.ui,
    navDocs: "Dokumentasi",
    home: "Beranda",
    heroKicker: "Pusat Bantuan SoloMD",
    heroTitle: "Temukan panduan sesuai kebutuhan Anda",
    heroLead: "Pilih tugas di bawah, jelajahi kategori, atau cari seluruh panduan.",
    searchPlaceholder: "Cari panduan, fitur, pintasan…",
    searchButton: "Cari",
    searchLabel: "Cari",
    searchTitle: "Cari",
    searchDocs: "Cari",
    allCategories: "Semua",
    startHere: "Baru di SoloMD? Mulai di sini",
    startHereLead: "Tiga panduan singkat agar cepat produktif.",
    findTask: "Apa yang ingin Anda lakukan?",
    findTaskLead: "Pilih hasil yang diinginkan dan langsung ke panduannya.",
    allDocs: "Semua panduan",
    readGuide: "Baca panduan",
    newBadge: "Baru",
    updatedBadge: "Diperbarui",
    onThisPage: "Di halaman ini",
    prev: "Sebelumnya",
    next: "Berikutnya",
    backToDocs: "Kembali ke Pusat Bantuan",
    browseDocs: "Jelajahi dokumen",
    browseMenu: "Jelajahi dokumen",
    close: "Tutup",
    clear: "Hapus",
    languageNotice: "Isi panduan saat ini tersedia dalam bahasa Inggris dan Mandarin; navigasi, kategori, dan pencarian sudah berbahasa Indonesia.",
  },
  categories: {
    start: "Memulai",
    writing: "Menulis & editor",
    files: "File, gambar & ekspor",
    sync: "Sinkronisasi & cadangan",
    automation: "AI, plugin & otomasi",
    visual: "Gambar & peta pikiran",
  },
  tasks: {
    ...en.tasks,
    publish: "Terbitkan draf ke 28+ platform atau pasang plugin & Skills",
  },
  docs: {
    ...en.docs,
    'plugins-publish': {
      title: "Plugin & Publikasi ke 28+ Platform",
      lead: "Pasang plugin dan AI Skills sesuai kebutuhan lalu kirim draf ke 28+ platform dengan panduan login langsung dan log tersanitasi.",
      keywords: en.docs['plugins-publish'].keywords,
    },
  },
};

export default id;
