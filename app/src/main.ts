import { createApp, defineAsyncComponent } from 'vue';
import { createPinia } from 'pinia';
import App from './App.vue';
import { ensureLocaleLoaded, followHtmlLang } from './i18n';
import { useSettingsStore } from './stores/settings';
import { reanchorIosContainerPaths } from './lib/ios-container';
import { isIOS, isMobile, isWindowsDesktop } from './lib/platform';
import { installNativeMenuGuard } from './lib/native-menu-guard';
import { preloadRenderDeps } from './lib/render-deps';
import './styles/cjk-font.css';
import './styles/main.css';
import './styles/hljs-theme.css';
import 'katex/dist/katex.min.css';

const params = new URLSearchParams(window.location.search);
const isSlideshow = params.get('slideshow') === '1';
// The quick-capture box is a second webview on the same bundle rather than a
// separate entry point: it needs the settings and workspace stores (theme,
// language, current folder) and gets them from the shared localStorage for
// free this way.
const isQuickCapture = params.get('quickCapture') === '1';

// Both alternate roots are chosen by a URL param that the main window never
// carries, so they are loaded on demand — keeping reveal.js and the capture
// box out of the entry chunk every normal launch has to compile.
const rootComponent = isSlideshow
  ? defineAsyncComponent(() => import('./components/Slideshow.vue'))
  : isQuickCapture
    ? defineAsyncComponent(() => import('./components/QuickCapture.vue'))
    : App;
// Dev-only: ?imetrace loads dev/ime-trace.js (IME event tracer for the
// Windows VM tests). Stripped from production builds by the DEV guard.
if (import.meta.env.DEV && /[?&]imetrace\b/.test(location.search)) {
  const s = document.createElement('script');
  s.src = '/dev/ime-trace.js';
  document.head.appendChild(s);
}

const app = createApp(rootComponent);
app.use(createPinia());
followHtmlLang();
// No browser Back / Reload / Print menu on app chrome (lib/native-menu-guard).
installNativeMenuGuard({ mobile: isMobile(), dev: import.meta.env.DEV });

// Windows: the editor engine follows the WebView2 version (platform.ts
// resolveWindowsEditorEngine), and Editor.vue decides it once at load, so the
// version must be known before mount.
async function readWebviewVersion(): Promise<void> {
  if (!isWindowsDesktop()) return;
  const { invoke } = await import('@tauri-apps/api/core');
  const v = await invoke<string | null>('webview_runtime_version');
  if (v) (window as unknown as { __SOLOMD_WEBVIEW_VERSION__?: string }).__SOLOMD_WEBVIEW_VERSION__ = v;
}

function mountApp(): void {
  app.mount('#app');
  // KaTeX + highlight.js are their own chunks (lib/render-deps.ts): fetch and
  // compile them once the first frame is up, so they are almost always ready
  // before a formula or code fence is on screen. The capture box never
  // renders markdown; the slideshow awaits them itself.
  if (rootComponent === App) preloadRenderDeps();
}

// Preload the active UI locale chunk (when non-English) so the first painted
// frame renders directly in the user's language without flashing English, while
// keeping the other 34 locale packs out of the entry bundle and V8 heap.
const initialLang = useSettingsStore().language;
const startupTasks: Array<Promise<unknown>> = [];
if (initialLang && initialLang !== 'en') {
  startupTasks.push(ensureLocaleLoaded(initialLang).catch(() => {}));
}
if (isIOS() || isWindowsDesktop()) {
  startupTasks.push(
    reanchorIosContainerPaths().catch(() => {}),
    readWebviewVersion().catch(() => {}),
  );
}

if (startupTasks.length > 0) {
  void Promise.race([
    Promise.all(startupTasks),
    new Promise((r) => setTimeout(r, 1500)),
  ]).then(mountApp);
} else {
  mountApp();
}
