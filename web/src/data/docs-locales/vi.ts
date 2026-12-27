import type { DocsLocaleMessages } from '../docs';
import en from './en';

const vi: DocsLocaleMessages = {
  meta: {
    title: "Trung tâm trợ giúp SoloMD — Tìm hướng dẫn theo việc bạn muốn làm",
    description: "Chọn tác vụ bên dưới, duyệt theo danh mục hoặc tìm kiếm toàn văn.",
  },
  ui: {
    ...en.ui,
    navDocs: "Tài liệu",
    home: "Trang chủ",
    heroKicker: "Trung tâm trợ giúp SoloMD",
    heroTitle: "Tìm hướng dẫn theo việc bạn muốn làm",
    heroLead: "Chọn tác vụ bên dưới, duyệt theo danh mục hoặc tìm kiếm toàn văn.",
    searchPlaceholder: "Tìm hướng dẫn, tính năng, phím tắt…",
    searchButton: "Tìm",
    searchLabel: "Tìm",
    searchTitle: "Tìm",
    searchDocs: "Tìm",
    allCategories: "Tất cả",
    startHere: "Mới dùng SoloMD? Bắt đầu tại đây",
    startHereLead: "Ba hướng dẫn ngắn để làm chủ nhanh.",
    findTask: "Bạn muốn làm gì?",
    findTaskLead: "Chọn mục tiêu để đi thẳng tới hướng dẫn.",
    allDocs: "Tất cả hướng dẫn",
    readGuide: "Đọc hướng dẫn",
    newBadge: "Mới",
    updatedBadge: "Cập nhật",
    onThisPage: "Trên trang này",
    prev: "Trước",
    next: "Tiếp",
    backToDocs: "Quay lại Trung tâm trợ giúp",
    browseDocs: "Duyệt tài liệu",
    browseMenu: "Duyệt tài liệu",
    close: "Đóng",
    clear: "Xóa",
    languageNotice: "Nội dung chi tiết hiện có bằng tiếng Anh và tiếng Trung; điều hướng, danh mục và tìm kiếm đã được Việt hóa.",
  },
  categories: {
    start: "Bắt đầu",
    writing: "Viết & trình soạn thảo",
    files: "Tệp, ảnh & xuất bản",
    sync: "Đồng bộ & sao lưu",
    automation: "AI, plugin & tự động hóa",
    visual: "Vẽ & sơ đồ tư duy",
  },
  tasks: {
    ...en.tasks,
    publish: "Đăng bản nháp lên 28+ nền tảng hoặc cài plugin & Skills",
  },
  docs: {
    ...en.docs,
    'plugins-publish': {
      title: "Plugin & đăng bài lên 28+ nền tảng",
      lead: "Cài đặt plugin/AI Skills theo nhu cầu và gửi bản nháp lên 28+ nền tảng blog & mạng xã hội kèm nhật ký ẩn danh.",
      keywords: en.docs['plugins-publish'].keywords,
    },
  },
};

export default vi;
