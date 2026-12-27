import type { DocsLocaleMessages } from '../docs';
import en from './en';

const fa: DocsLocaleMessages = {
  meta: {
    title: "مرکز راهنمای SoloMD — راهنمای متناسب با کار خود را پیدا کنید",
    description: "کار مورد نظر را انتخاب کنید، دسته‌ها را ببینید یا در همه راهنماها جستجو کنید.",
  },
  ui: {
    ...en.ui,
    navDocs: "مستندات",
    home: "خانه",
    heroKicker: "مرکز راهنمای SoloMD",
    heroTitle: "راهنمای متناسب با کار خود را پیدا کنید",
    heroLead: "کار مورد نظر را انتخاب کنید، دسته‌ها را ببینید یا در همه راهنماها جستجو کنید.",
    searchPlaceholder: "جستجوی راهنماها، ویژگی‌ها، میانبرها…",
    searchButton: "جستجو",
    searchLabel: "جستجو",
    searchTitle: "جستجو",
    searchDocs: "جستجو",
    allCategories: "همه",
    startHere: "تازه‌وارد SoloMD هستید؟ از اینجا شروع کنید",
    startHereLead: "سه راهنمای کوتاه برای شروع سریع.",
    findTask: "می‌خواهید چه کاری انجام دهید؟",
    findTaskLead: "هدف خود را انتخاب کنید و مستقیماً به راهنمای مرتبط بروید.",
    allDocs: "همه راهنماها",
    readGuide: "مطالعه راهنما",
    newBadge: "جدید",
    updatedBadge: "به‌روزرسانی",
    onThisPage: "در این صفحه",
    prev: "قبلی",
    next: "بعدی",
    backToDocs: "بازگشت به مرکز راهنما",
    browseDocs: "مرور مستندات",
    browseMenu: "مرور مستندات",
    close: "بستن",
    clear: "پاک کردن",
    languageNotice: "متن کامل این راهنما فعلاً به انگلیسی و چینی است؛ منوها، دسته‌بندی‌ها و جستجو به فارسی ترجمه شده‌اند.",
  },
  categories: {
    start: "شروع کار",
    writing: "نوشتن و ویرایشگر",
    files: "فایل‌ها، تصاویر و خروجی",
    sync: "همگام‌سازی و پشتیبان",
    automation: "هوش مصنوعی، افزونه‌ها و خودکارسازی",
    visual: "طراحی و نقشه ذهنی",
  },
  tasks: {
    ...en.tasks,
    publish: "انتشار پیش‌نویس در ۲۸+ پلتفرم یا نصب افزونه‌ها",
  },
  docs: {
    ...en.docs,
    'plugins-publish': {
      title: "افزونه‌ها و انتشار در ۲۸+ پلتفرم",
      lead: "افزونه‌ها و مهارت‌های AI را نصب کنید و پیش‌نویس یادداشت‌ها را با یک کلیک به ۲۸+ پلتفرم بفرستید.",
      keywords: en.docs['plugins-publish'].keywords,
    },
  },
};

export default fa;
