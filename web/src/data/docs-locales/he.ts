import type { DocsLocaleMessages } from '../docs';
import en from './en';

const he: DocsLocaleMessages = {
  meta: {
    title: "מרכז העזרה של SoloMD — מצאו את המדריך המתאים למשימה שלכם",
    description: "בחרו משימה למטה, דפדפו לפי קטגוריה או חפשו בכל המדריכים.",
  },
  ui: {
    ...en.ui,
    navDocs: "תיעוד",
    home: "בית",
    heroKicker: "מרכז העזרה של SoloMD",
    heroTitle: "מצאו את המדריך המתאים למשימה שלכם",
    heroLead: "בחרו משימה למטה, דפדפו לפי קטגוריה או חפשו בכל המדריכים.",
    searchPlaceholder: "חיפוש מדריכים, תכונות, קיצורי דרך…",
    searchButton: "חיפוש",
    searchLabel: "חיפוש",
    searchTitle: "חיפוש",
    searchDocs: "חיפוש",
    allCategories: "הכול",
    startHere: "חדשים ב-SoloMD? התחילו כאן",
    startHereLead: "שלושה מדריכים קצרים להתחלה מהירה.",
    findTask: "מה תרצו לעשות?",
    findTaskLead: "בחרו את התוצאה הרצויה ועברו ישירות למדריך.",
    allDocs: "כל המדריכים",
    readGuide: "קריאת המדריך",
    newBadge: "חדש",
    updatedBadge: "עודכן",
    onThisPage: "בעמוד זה",
    prev: "הקודם",
    next: "הבא",
    backToDocs: "חזרה למרכז העזרה",
    browseDocs: "עיון בתיעוד",
    browseMenu: "עיון בתיעוד",
    close: "סגירה",
    clear: "ניקוי",
    languageNotice: "תוכן המדריך זמין כעת באנגלית ובסינית; הניווט, הקטגוריות והחיפוש מתורגמים לעברית.",
  },
  categories: {
    start: "התחלה מהירה",
    writing: "כתיבה ועורך",
    files: "קבצים, תמונות וייצוא",
    sync: "סנכרון וגיבוי",
    automation: "AI, תוספים ואוטומציה",
    visual: "ציור ומפות חשיבה",
  },
  tasks: {
    ...en.tasks,
    publish: "פרסום טיוטות ל-28+ פלטפורמות או התקנת תוספים",
  },
  docs: {
    ...en.docs,
    'plugins-publish': {
      title: "תוספים ופרסום ל-28+ פלטפורמות",
      lead: "התקינו תוספים ו-AI Skills לפי צורך ושלחו טיוטות ל-28+ פלטפורמות עם הנחיית התחברות ויומנים מסוננים.",
      keywords: en.docs['plugins-publish'].keywords,
    },
  },
};

export default he;
