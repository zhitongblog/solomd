import type { DocsLocaleMessages } from '../docs';
import en from './en';

const hi: DocsLocaleMessages = {
  meta: {
    title: "SoloMD सहायता केंद्र — अपने काम के अनुसार सही गाइड खोजें",
    description: "नीचे कोई कार्य चुनें, श्रेणी देखें या सभी गाइड में खोजें।",
  },
  ui: {
    ...en.ui,
    navDocs: "दस्तावेज़",
    home: "मुख्य पृष्ठ",
    heroKicker: "SoloMD सहायता केंद्र",
    heroTitle: "अपने काम के अनुसार सही गाइड खोजें",
    heroLead: "नीचे कोई कार्य चुनें, श्रेणी देखें या सभी गाइड में खोजें।",
    searchPlaceholder: "गाइड, फ़ीचर, शॉर्टकट खोजें…",
    searchButton: "खोजें",
    searchLabel: "खोजें",
    searchTitle: "खोजें",
    searchDocs: "खोजें",
    allCategories: "सभी",
    startHere: "SoloMD में नए हैं? यहाँ से शुरू करें",
    startHereLead: "तेज़ी से शुरू करने के लिए तीन छोटे गाइड।",
    findTask: "आप क्या करना चाहते हैं?",
    findTaskLead: "सीधे अपना लक्ष्य चुनें और संबंधित गाइड पर जाएँ।",
    allDocs: "सभी गाइड",
    readGuide: "गाइड पढ़ें",
    newBadge: "नया",
    updatedBadge: "अपडेटेड",
    onThisPage: "इस पृष्ठ पर",
    prev: "पिछला",
    next: "अगला",
    backToDocs: "सहायता केंद्र पर लौटें",
    browseDocs: "दस्तावेज़ देखें",
    browseMenu: "दस्तावेज़ देखें",
    close: "बंद करें",
    clear: "साफ़ करें",
    languageNotice: "यह गाइड वर्तमान में अंग्रेज़ी और चीनी में उपलब्ध है; नेविगेशन, श्रेणियाँ और खोज हिन्दी में अनुवादित हैं।",
  },
  categories: {
    start: "शुरुआत करें",
    writing: "लेखन और एडिटर",
    files: "फ़ाइलें, चित्र और निर्यात",
    sync: "सिंक और बैकअप",
    automation: "AI, प्लगइन और ऑटोमेशन",
    visual: "ड्राइंग और माइंड मैप",
  },
  tasks: {
    ...en.tasks,
    publish: "28+ प्लेटफ़ॉर्म पर ड्राफ़्ट प्रकाशित करें या प्लगइन इंस्टॉल करें",
  },
  docs: {
    ...en.docs,
    'plugins-publish': {
      title: "प्लगइन और 28+ प्लेटफ़ॉर्म पब्लिशिंग",
      lead: "ज़रूरत के अनुसार प्लगइन व AI Skills इंस्टॉल करें और 28+ प्लेटफ़ॉर्म पर एक क्लिक में ड्राफ़्ट भेजें।",
      keywords: en.docs['plugins-publish'].keywords,
    },
  },
};

export default hi;
