import type { DocsLocaleMessages } from '../docs';

const ko: DocsLocaleMessages = {
  meta: {
    title: 'SoloMD 도움말 센터 — 가이드, 튜토리얼, 전체 텍스트 검색',
    description:
      '작업과 카테고리별로 SoloMD 사용법을 찾아보세요: 시작하기, 편집기 팁, 동기화와 백업, AI, 그리기, 스니펫, 내보내기, 단축키 등 전체 텍스트 검색 지원.',
  },
  ui: {
    navDocs: '문서',
    home: '홈',
    heroKicker: 'SoloMD 도움말 센터',
    heroTitle: '하고 싶은 일에서 가이드를 찾으세요',
    heroLead:
      'SoloMD에는 기능이 많지만 한 번에 모두 배울 필요는 없습니다. 아래 작업을 고르거나 카테고리로 둘러보거나 모든 가이드를 검색하세요.',
    searchPlaceholder: '가이드, 기능, 단축키, 오류 검색…',
    searchButton: '검색',
    searchLabel: '도움말 센터 검색',
    searchTitle: '도움말 센터 검색',
    searchLead: '기능명, 작업, 단축키, 설정 이름, 오류 메시지로 모든 SoloMD 가이드를 검색합니다.',
    searchHint: '키워드를 입력하면 제목, 소제목, 본문을 함께 검색합니다.',
    searchDocs: '문서 검색',
    allCategories: '전체',
    startHere: 'SoloMD가 처음인가요? 여기서 시작하세요',
    startHereLead: '짧은 글 세 편으로 빠르게 익혀 보세요.',
    findTask: '무엇을 하고 싶으신가요?',
    findTaskLead: '기능 목록을 다 읽지 않아도 됩니다. 원하는 결과를 고르고 해당 가이드로 바로 이동하세요.',
    allDocs: '모든 가이드',
    readGuide: '가이드 읽기',
    newBadge: '신규',
    updatedBadge: '업데이트',
    onThisPage: '이 페이지 목차',
    prev: '이전',
    next: '다음',
    backToDocs: '도움말 센터로 돌아가기',
    browseDocs: '문서 둘러보기',
    browseMenu: '문서 메뉴 열기',
    close: '닫기',
    filterCategory: '카테고리로 필터',
    resultsFor: '검색 결과:',
    resultsCount: '{n}개 가이드',
    noResults: '일치하는 가이드가 없습니다',
    noResultsHint: '다른 키워드를 시도하거나 아래 카테고리를 둘러보세요.',
    searchEmpty: '모든 SoloMD 가이드 검색',
    searchEmptyHint:
      '기능 이름, 작업(예: “휴대폰과 동기화”), 단축키 또는 오류 메시지를 입력하세요. 입력하는 동안 결과가 표시됩니다.',
    searchLoading: '모든 가이드 검색 중…',
    searchError: '검색 색인을 불러오지 못했습니다. 새로고침 후 다시 시도하세요.',
    clear: '지우기',
    stillNeedHelp: '아직 찾지 못하셨나요?',
    stillNeedHelpText:
      '하려던 일을 GitHub Issue 또는 Discussions에 알려 주세요. 알맞은 답변으로 안내해 드립니다.',
    openIssue: 'Issue 열기',
    askGithub: 'GitHub Discussions에서 질문',
    languageNotice:
      '이 가이드 본문은 현재 영어와 중국어 간체로 제공됩니다. 도움말 센터의 탐색, 카테고리, 검색은 사용자의 언어로 현지화되어 있습니다.',
    relatedDocs: '관련 가이드',
  },
  categories: {
    start: '시작하기',
    writing: '글쓰기와 편집기',
    files: '파일, 이미지, 내보내기',
    sync: '동기화와 백업',
    automation: 'AI와 자동화',
    visual: '그리기와 다이어그램',
  },
  tasks: {
    featureMap: '기능이 너무 많아 헷갈려요 — 어떤 걸 써야 하나요?',
    publish: "28개 이상 블로그·SNS로 일괄 초안 발행 또는 플러그인 설치하기",
    sync: '노트를 휴대폰과 다른 컴퓨터에 동기화하기',
    export: 'PDF, Word(.docx), HTML로 내보내기',
    draw: '도형, 화이트보드, 마인드맵 그리기',
    ai: 'AI로 노트를 다듬거나 정리하기',
    shortcuts: '키보드 단축키 찾기 또는 변경하기',
    snippets: '스니펫이나 스크립트로 노트 자동화하기',
    images: '이미지 삽입 및 이미지 호스팅 설정',
  },
  docs: {
    'getting-started': {
      title: '시작하기',
      lead: '설치, 폴더 열기, MRU 탭 전환, 4가지 보기 모드, 원클릭 업데이트 — 3분 안에 둘러보기.',
    },
    'feature-map': {
      title: '기능 지도: 어떤 가이드를 봐야 할까요?',
      lead: '기능이 너무 많아 막막할 때, 하려는 일에서 해당 가이드로 바로 이동하세요.',
    },
    linux: {
      title: 'Linux 요구 사항',
      lead: '내 Linux에서 실행되나요? .deb, .rpm, .AppImage 중 무엇을 받아야 하나요? 흐름도와 배포판 표.',
    },
    editor: {
      title: '편집기',
      lead: '실시간 렌더링, 코드 블록 2단계 Ctrl+A, 표 셀 클릭과 Excel 붙여넣기, 제목 자동 번호, 수식, 화이트보드, 그리기.',
    },
    'markdown-syntax': {
      title: 'Markdown 문법 참고',
      lead: '제목 자동 번호, ==강조==, 위/아래 첨자, 목록, 코드 블록, 표, KaTeX/LaTeX, Mermaid, 콜아웃, WikiLink, 화이트보드.',
    },
    shortcuts: {
      title: '키보드 단축키',
      lead: '60개 이상의 단축키, Typora / Word 프리셋(Ctrl+B 굵게), MRU 탭 전환, 문장부호 변환, 마우스 팁.',
    },
    settings: {
      title: '설정 참고',
      lead: '설정 검색, 탭 제목에 첫 줄 사용, 저장 시 파일 확인, 읽기 전용 보호, 문장부호 변환, 사용자 테마, DevTools.',
    },
    workspace: {
      title: '작업 공간과 정리',
      lead: '순서 변경 가능한 파일 트리, 개요, 전체 텍스트 검색, #태그, [[백링크]], Bases 속성 표, 데일리 노트, 받은편지함.',
    },
    images: {
      title: '이미지, 크기 조정, 이미지 호스팅',
      lead: '붙여넣은 스크린샷 저장 위치, 기본 너비, 우클릭 크기 조정, PicGo / S3 / GitHub 업로드.',
    },
    export: {
      title: '내보내기와 복사',
      lead: '벡터 PDF(목차와 페이지 번호 포함), 기본 DOCX, 단일 HTML, PNG, Word로 복사, 리치 HTML 복사, Excel/Word 붙여넣기.',
    },
    sync: {
      title: '동기화, 기록, 암호화 클라우드 백업',
      lead: '3가지 개인 클라우드 E2EE 동기화(WebDAV, 로컬 암호화 볼트, 클라우드 OpenAPI 직결), GitHub 동기화, Git 스냅샷.',
    },
    icloud: {
      title: 'iCloud로 동기화',
      lead: '계정도 플러그인도 필요 없습니다 — 노트 폴더를 iCloud Drive에 넣으세요. Mac / iPhone / iPad 단계와 충돌 주의사항.',
    },
    ai: {
      title: 'AI 기능',
      lead: '14개 이상 BYOK 제공자 또는 로컬 Ollama. 에이전트 패널, AI 다시 쓰기, 예약 레시피, RAG 시맨틱 검색.',
    },
    mcp: {
      title: 'MCP 서버',
      lead: 'Claude Desktop, Claude Code, Codex CLI, Cursor에서 노트 사용 — 모든 MCP 클라이언트에서 읽기, 검색, 쓰기.',
    },
    cli: {
      title: '명령줄 도구',
      lead: 'solomd: open / new / list / search / cat — 셸과 파이프라인에서 Markdown을 다루세요.',
    },
    'snippets-scripts': {
      title: '스니펫과 스크립트 스니펫',
      lead: '변수가 있는 텍스트 스니펫을 삽입하거나 JavaScript 스크립트로 편집기, 대화상자, 진행률, 사용자 창 API를 호출해 자동화하세요.',
    },
    'plugins-publish': {
      title: "플러그인 마켓과 28+ 플랫폼 원클릭 발행",
      lead: "필요한 플러그인과 AI 스킬을 설치하고 X, Reddit, Substack, Medium, Velog/블로그 등 28+ 플랫폼으로 초안을 한 번에 전송합니다. 실시간 로그인 안내와 민감정보 마스킹 로그 지원.",
      keywords: "플러그인 마켓 스킬 발행 게시 unzoo x twitter reddit substack medium",
    },
    'drawing-diagrams': {
      title: '그리기, 화이트보드, 마인드맵',
      lead: '자유 그리기와 도형 캔버스, tldraw 화이트보드, Markmap 마인드맵 편집기, Mermaid, PlantUML, 다이어그램 내보내기.',
    },
  },
};

export default ko;
