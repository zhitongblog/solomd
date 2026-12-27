import type { DocsLocaleMessages } from '../docs';
import en from './en';

const ur: DocsLocaleMessages = {
  meta: {
    title: "SoloMD ہیلپ سینٹر — اپنے کام کے مطابق رہنمائی تلاش کریں",
    description: "نیچے اپنا مقصد منتخب کریں، زمرے دیکھیں یا تمام گائیڈز میں تلاش کریں۔",
  },
  ui: {
    ...en.ui,
    navDocs: "دستاویزات",
    home: "ہوم",
    heroKicker: "SoloMD ہیلپ سینٹر",
    heroTitle: "اپنے کام کے مطابق رہنمائی تلاش کریں",
    heroLead: "نیچے اپنا مقصد منتخب کریں، زمرے دیکھیں یا تمام گائیڈز میں تلاش کریں۔",
    searchPlaceholder: "گائیڈز، فیچرز، شارٹ کٹس تلاش کریں…",
    searchButton: "تلاش",
    searchLabel: "تلاش",
    searchTitle: "تلاش",
    searchDocs: "تلاش",
    allCategories: "سب",
    startHere: "SoloMD میں نئے ہیں؟ یہاں سے شروع کریں",
    startHereLead: "تیز آغاز کے لیے تین مختصر رہنما تحریریں۔",
    findTask: "آپ کیا کرنا چاہتے ہیں؟",
    findTaskLead: "اپنا ہدف چنیں اور سیدھے متعلقہ گائیڈ پر جائیں۔",
    allDocs: "تمام گائیڈز",
    readGuide: "گائیڈ پڑھیں",
    newBadge: "نیا",
    updatedBadge: "اپ ڈیٹ",
    onThisPage: "اس صفحے پر",
    prev: "پچھلا",
    next: "اگلا",
    backToDocs: "ہیلپ سینٹر پر واپس جائیں",
    browseDocs: "دستاویزات دیکھیں",
    browseMenu: "دستاویزات دیکھیں",
    close: "بند کریں",
    clear: "صاف کریں",
    languageNotice: "اس گائیڈ کا مکمل متن فی الحال انگریزی اور چینی میں دستیاب ہے؛ نیویگیشن، زمرے اور تلاش اردو میں ترجمہ شدہ ہیں۔",
  },
  categories: {
    start: "آغاز کریں",
    writing: "تحریر اور ایڈیٹر",
    files: "فائلیں، تصاویر اور ایکسپورٹ",
    sync: "سنک اور بیک اپ",
    automation: "AI، پلگ انز اور آٹومیشن",
    visual: "ڈرائنگ اور مائنڈ میپ",
  },
  tasks: {
    ...en.tasks,
    publish: "28+ پلیٹ فارمز پر ڈرافٹ شائع کریں یا پلگ انز انسٹال کریں",
  },
  docs: {
    ...en.docs,
    'plugins-publish': {
      title: "پلگ انز اور 28+ پلیٹ فارم پبلشنگ",
      lead: "ضرورت کے مطابق پلگ انز اور AI Skills انسٹال کریں اور 28+ پلیٹ فارمز پر ایک کلک میں ڈرافٹ بھیجیں۔",
      keywords: en.docs['plugins-publish'].keywords,
    },
  },
};

export default ur;
