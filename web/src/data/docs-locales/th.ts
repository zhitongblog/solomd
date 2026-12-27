import type { DocsLocaleMessages } from '../docs';
import en from './en';

const th: DocsLocaleMessages = {
  meta: {
    title: "ศูนย์ช่วยเหลือ SoloMD — ค้นหาคู่มือตามงานที่คุณต้องการทำ",
    description: "เลือกงานด้านล่าง เรียกดูตามหมวดหมู่ หรือค้นหาคู่มือทั้งหมด",
  },
  ui: {
    ...en.ui,
    navDocs: "คู่มือ",
    home: "หน้าแรก",
    heroKicker: "ศูนย์ช่วยเหลือ SoloMD",
    heroTitle: "ค้นหาคู่มือตามงานที่คุณต้องการทำ",
    heroLead: "เลือกงานด้านล่าง เรียกดูตามหมวดหมู่ หรือค้นหาคู่มือทั้งหมด",
    searchPlaceholder: "ค้นหาคู่มือ ฟีเจอร์ คีย์ลัด…",
    searchButton: "ค้นหา",
    searchLabel: "ค้นหา",
    searchTitle: "ค้นหา",
    searchDocs: "ค้นหา",
    allCategories: "ทั้งหมด",
    startHere: "เพิ่งเริ่มใช้ SoloMD? เริ่มที่นี่",
    startHereLead: "3 บทความสั้น ๆ เพื่อเริ่มต้นอย่างรวดเร็ว",
    findTask: "คุณต้องการทำอะไร?",
    findTaskLead: "เลือกเป้าหมายแล้วไปที่คู่มือที่ตรงที่สุดทันที",
    allDocs: "คู่มือทั้งหมด",
    readGuide: "อ่านคู่มือ",
    newBadge: "ใหม่",
    updatedBadge: "อัปเดต",
    onThisPage: "ในหน้านี้",
    prev: "ก่อนหน้า",
    next: "ถัดไป",
    backToDocs: "กลับไปศูนย์ช่วยเหลือ",
    browseDocs: "เรียกดูเอกสาร",
    browseMenu: "เรียกดูเอกสาร",
    close: "ปิด",
    clear: "ล้าง",
    languageNotice: "เนื้อหาคู่มือฉบับเต็มให้บริการเป็นภาษาอังกฤษและจีน ส่วนเมนู หมวดหมู่ และการค้นหาแปลเป็นภาษาไทยแล้ว",
  },
  categories: {
    start: "เริ่มต้นใช้งาน",
    writing: "การเขียนและตัวแก้ไข",
    files: "ไฟล์ รูปภาพ และการส่งออก",
    sync: "ซิงก์และสำรองข้อมูล",
    automation: "AI ปลั๊กอิน และระบบอัตโนมัติ",
    visual: "วาดภาพและแผนผังความคิด",
  },
  tasks: {
    ...en.tasks,
    publish: "เผยแพร่ฉบับร่างไปยัง 28+ แพลตฟอร์ม หรือติดตั้งปลั๊กอิน",
  },
  docs: {
    ...en.docs,
    'plugins-publish': {
      title: "ปลั๊กอินและการเผยแพร่ 28+ แพลตฟอร์ม",
      lead: "ติดตั้งปลั๊กอินและ AI Skills ตามต้องการ และส่งฉบับร่างไปยัง 28+ แพลตฟอร์มพร้อมคำแนะนำการเข้าสู่ระบบและล็อกที่ปกปิดข้อมูลลับ",
      keywords: en.docs['plugins-publish'].keywords,
    },
  },
};

export default th;
