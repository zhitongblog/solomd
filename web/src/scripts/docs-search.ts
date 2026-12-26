import type { DocsSearchIndex, SearchDocEntry, SearchSection } from '../lib/docs-search-shared';

export interface SearchHit {
  title: string;
  id: string;
  snippet: string;
}

export interface SearchResult {
  doc: SearchDocEntry;
  score: number;
  hits: SearchHit[];
}

export interface SearchOutcome {
  results: SearchResult[];
  tokens: string[];
  fallback: boolean;
}

interface DocFields {
  doc: SearchDocEntry;
  title: string;
  lead: string;
  keywords: string;
  headingsJoined: string;
  sectionsJoined: string;
  faqJoined: string;
  extra: string;
  haystack: string;
}

function normalize(value: string): string {
  return value.toLowerCase();
}

export function tokenizeQuery(query: string): string[] {
  const seen = new Set<string>();
  const tokens: string[] = [];
  for (const raw of query.trim().split(/\s+/)) {
    if (!raw) continue;
    const token = normalize(raw);
    if (!seen.has(token)) {
      seen.add(token);
      tokens.push(token);
    }
    if (tokens.length >= 10) break;
  }
  return tokens;
}

const CJK_RUN = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]+/g;

function cjkBigrams(tokens: string[]): string[] {
  const seen = new Set<string>();
  for (const token of tokens) {
    const runs = token.match(CJK_RUN);
    if (!runs) continue;
    for (const run of runs) {
      if (run.length < 2) continue;
      for (let i = 0; i < run.length - 1; i += 1) {
        seen.add(run.slice(i, i + 2));
      }
    }
  }
  return Array.from(seen);
}

function hasCjk(token: string): boolean {
  CJK_RUN.lastIndex = 0;
  return CJK_RUN.test(token);
}

function buildFields(doc: SearchDocEntry): DocFields {
  const title = normalize(doc.title);
  const lead = normalize(doc.lead);
  const keywords = normalize(doc.keywords || '');
  const headingsJoined = normalize(doc.headings.map((h) => h.text).join(' \n '));
  const sectionsJoined = normalize(doc.sections.map((s) => `${s.heading} ${s.text}`).join(' \n '));
  const faqJoined = normalize(doc.faq.map((f) => `${f.q} ${f.a}`).join(' \n '));
  const extra = normalize(doc.extra || '');
  const haystack = [title, lead, keywords, headingsJoined, sectionsJoined, faqJoined, extra].join(' \n ');
  return { doc, title, lead, keywords, headingsJoined, sectionsJoined, faqJoined, extra, haystack };
}

function makeSnippet(text: string, tokens: string[]): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  const lower = clean.toLowerCase();
  let idx = -1;
  for (const token of tokens) {
    if (!token) continue;
    const i = lower.indexOf(token);
    if (i >= 0 && (idx < 0 || i < idx)) idx = i;
  }
  const maxLen = 180;
  if (idx < 0) {
    return clean.length > maxLen ? `${clean.slice(0, maxLen).trim()}…` : clean;
  }
  let start = Math.max(0, idx - 55);
  let end = Math.min(clean.length, idx + 130);
  if (start > 0) {
    const space = clean.indexOf(' ', start);
    if (space > 0 && space < idx) start = space + 1;
  }
  if (end < clean.length) {
    const space = clean.lastIndexOf(' ', end);
    if (space > idx + 30) end = space;
  }
  const snippet = clean.slice(start, end).trim();
  return `${start > 0 ? '…' : ''}${snippet}${end < clean.length ? '…' : ''}`;
}

function sectionMatches(section: SearchSection, tokens: string[]): number {
  const heading = (section.heading || '').toLowerCase();
  const text = (section.text || '').toLowerCase();
  const combined = `${heading} ${text}`;
  let matched = 0;
  let score = 0;
  for (const token of tokens) {
    if (combined.includes(token)) {
      matched += 1;
      score += heading.includes(token) ? 3 : 1;
    }
  }
  return matched > 0 ? score : 0;
}

function buildHits(fields: DocFields, tokens: string[]): SearchHit[] {
  const { doc } = fields;
  const scored: { score: number; index: number; hit: SearchHit }[] = [];

  doc.sections.forEach((section, index) => {
    const score = sectionMatches(section, tokens);
    if (!score) return;
    const snippetSource = section.text || section.heading || '';
    const snippet = makeSnippet(snippetSource, tokens) || makeSnippet(fields.doc.lead, tokens);
    scored.push({
      score,
      index,
      hit: { title: section.heading || '', id: section.id || '', snippet },
    });
  });

  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  const hits: SearchHit[] = scored.slice(0, 3).map((s) => s.hit);

  const extraMatched = tokens.some((t) => fields.extra.includes(t));
  if (extraMatched) {
    const coveredInSections = tokens.some((t) => !fields.sectionsJoined.includes(t));
    if (coveredInSections || hits.length === 0) {
      const extraHit: SearchHit = {
        title: '',
        id: '',
        snippet: makeSnippet(doc.extra, tokens),
      };
      if (hits.length >= 3) hits[hits.length - 1] = extraHit;
      else hits.push(extraHit);
    }
  }

  return hits;
}

function scoreStrict(fields: DocFields, tokens: string[], queryNorm: string): number {
  let score = 0;
  for (const token of tokens) {
    if (fields.title.includes(token)) score += 14;
    else if (fields.headingsJoined.includes(token)) score += 7;
    if (fields.lead.includes(token)) score += 5;
    if (fields.keywords.includes(token)) score += 4;
    if (fields.faqJoined.includes(token)) score += 2;
    if (fields.extra.includes(token)) score += 1;
    let sectionHits = 0;
    for (const section of fields.doc.sections) {
      if (`${section.heading} ${section.text}`.toLowerCase().includes(token)) sectionHits += 1;
    }
    if (sectionHits) score += 1 + Math.min(sectionHits, 3) * 0.5;
  }
  if (queryNorm) {
    if (fields.title.includes(queryNorm)) score += 25;
    if (fields.lead.includes(queryNorm)) score += 8;
    if (fields.keywords.includes(queryNorm)) score += 5;
  }
  return score;
}

function searchStrict(
  index: DocsSearchIndex,
  tokens: string[],
  category: string | null,
  queryNorm: string
): SearchResult[] {
  const results: SearchResult[] = [];
  for (const doc of index.docs) {
    if (category && doc.category !== category) continue;
    const fields = buildFields(doc);
    if (!tokens.every((t) => fields.haystack.includes(t))) continue;
    results.push({
      doc,
      score: scoreStrict(fields, tokens, queryNorm),
      hits: buildHits(fields, tokens),
    });
  }
  results.sort((a, b) => b.score - a.score);
  return results;
}

function searchFallback(
  index: DocsSearchIndex,
  tokens: string[],
  category: string | null,
  queryNorm: string
): { results: SearchResult[]; tokens: string[] } {
  const bigrams = cjkBigrams(tokens);
  if (!bigrams.length) return { results: [], tokens: [] };
  const nonCjk = tokens.filter((t) => !hasCjk(t));
  const required = Math.max(1, Math.ceil(bigrams.length * 0.6));
  const results: { result: SearchResult; matched: number }[] = [];
  for (const doc of index.docs) {
    if (category && doc.category !== category) continue;
    const fields = buildFields(doc);
    if (!nonCjk.every((t) => fields.haystack.includes(t))) continue;
    const matchedBigrams = bigrams.filter((b) => fields.haystack.includes(b));
    if (matchedBigrams.length < required) continue;
    const score =
      matchedBigrams.length * 6 +
      (matchedBigrams.some((b) => fields.title.includes(b)) ? 10 : 0) +
      (fields.title.includes(queryNorm) ? 15 : 0);
    results.push({
      result: {
        doc,
        score,
        hits: buildHits(fields, [...nonCjk, ...matchedBigrams]),
      },
      matched: matchedBigrams.length,
    });
  }
  results.sort((a, b) => b.result.score - a.result.score);
  return {
    results: results.map((r) => r.result),
    tokens: [...nonCjk, ...bigrams],
  };
}

export function searchDocs(
  index: DocsSearchIndex,
  query: string,
  category?: string | null
): SearchOutcome {
  const activeCategory = category || null;
  const tokens = tokenizeQuery(query);
  if (!tokens.length) {
    if (!activeCategory) return { results: [], tokens: [], fallback: false };
    return {
      results: index.docs
        .filter((d) => d.category === activeCategory)
        .map((doc) => ({ doc, score: 0, hits: [] })),
      tokens: [],
      fallback: false,
    };
  }
  const queryNorm = normalize(query.trim().replace(/\s+/g, ' '));
  const strict = searchStrict(index, tokens, activeCategory, queryNorm);
  if (strict.length) return { results: strict, tokens, fallback: false };
  const fallback = searchFallback(index, tokens, activeCategory, queryNorm);
  if (fallback.results.length) {
    return { results: fallback.results, tokens: fallback.tokens, fallback: true };
  }
  return { results: [], tokens, fallback: false };
}

// ---- DOM helpers ----

function highlightInto(el: HTMLElement, text: string, tokens: string[]): void {
  el.textContent = '';
  const lower = text.toLowerCase();
  if (lower.length !== text.length) {
    el.textContent = text;
    return;
  }
  const sorted = tokens.filter(Boolean).sort((a, b) => b.length - a.length);
  if (!sorted.length) {
    el.textContent = text;
    return;
  }
  const ranges: [number, number][] = [];
  for (const token of sorted) {
    let from = 0;
    while (from < text.length) {
      const i = lower.indexOf(token, from);
      if (i < 0 || i >= text.length) break;
      ranges.push([i, Math.min(text.length, i + token.length)]);
      from = i + token.length;
    }
  }
  if (!ranges.length) {
    el.textContent = text;
    return;
  }
  ranges.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const merged: [number, number][] = [];
  for (const range of ranges) {
    const last = merged[merged.length - 1];
    if (last && range[0] <= last[1]) {
      last[1] = Math.max(last[1], range[1]);
    } else {
      merged.push([range[0], range[1]]);
    }
  }
  let pos = 0;
  for (const [start, end] of merged) {
    if (start > pos) el.appendChild(document.createTextNode(text.slice(pos, start)));
    const mark = document.createElement('mark');
    mark.textContent = text.slice(start, end);
    el.appendChild(mark);
    pos = end;
  }
  if (pos < text.length) el.appendChild(document.createTextNode(text.slice(pos)));
}

function readConfig<T>(selector: string): T | null {
  const el = document.querySelector(selector);
  if (!el || !el.textContent) return null;
  try {
    return JSON.parse(el.textContent) as T;
  } catch {
    return null;
  }
}

function isTypingTarget(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el || !el.tagName) return false;
  const tag = el.tagName.toLowerCase();
  return tag === 'input' || tag === 'textarea' || tag === 'select' || el.isContentEditable;
}

const indexCache = new Map<string, Promise<DocsSearchIndex>>();

function loadIndex(url: string): Promise<DocsSearchIndex> {
  const cached = indexCache.get(url);
  if (cached) return cached;
  const promise = fetch(url)
    .then((res) => {
      if (!res.ok) throw new Error(`Failed to load search index: ${res.status}`);
      return res.json() as Promise<DocsSearchIndex>;
    })
    .catch((err) => {
      indexCache.delete(url);
      throw err;
    });
  indexCache.set(url, promise);
  return promise;
}

function formatCount(template: string, count: number): string {
  if (template.includes('{n}')) return template.replace(/\{n\}/g, String(count));
  return `${count} ${template}`;
}

// ---- Search page ----

interface SearchPageConfig {
  indexUrl: string;
  categories: { id: string; label: string; icon: string }[];
  ui: {
    resultsFor: string;
    resultsCount: string;
    noResults: string;
    noResultsHint: string;
    searchEmpty: string;
    searchEmptyHint: string;
    searchLoading: string;
    searchError: string;
    clear: string;
    newBadge: string;
    updatedBadge: string;
    readGuide: string;
  };
}

export function initDocsSearchPage(): void {
  const page = document.querySelector<HTMLElement>('[data-docs-search-page]');
  if (!page) return;
  const config = readConfig<SearchPageConfig>('[data-docs-search-config]');
  if (!config) return;

  const form = page.querySelector<HTMLFormElement>('[data-docs-search-form]');
  const input = page.querySelector<HTMLInputElement>('[data-docs-search-query]');
  const resetBtn = page.querySelector<HTMLButtonElement>('[data-docs-search-reset]');
  const filterWrap = page.querySelector<HTMLElement>('[data-docs-search-filters]');
  const statusEl = page.querySelector<HTMLElement>('[data-docs-search-status]');
  const resultsEl = page.querySelector<HTMLElement>('[data-docs-search-results]');
  const stateEl = page.querySelector<HTMLElement>('[data-docs-search-state]');
  if (!form || !input || !filterWrap || !statusEl || !resultsEl || !stateEl) return;

  const categoryMap = new Map(config.categories.map((c) => [c.id, c]));
  const validCategories = new Set(config.categories.map((c) => c.id));

  let query = '';
  let category = 'all';
  let index: DocsSearchIndex | null = null;
  let renderSeq = 0;

  const setState = (title: string, description: string, isError = false) => {
    stateEl.replaceChildren();
    if (title) {
      const strong = document.createElement('strong');
      strong.textContent = title;
      stateEl.appendChild(strong);
    }
    if (description) {
      const p = document.createElement('p');
      p.textContent = description;
      stateEl.appendChild(p);
    }
    stateEl.classList.toggle('docs-search-state--error', isError);
    stateEl.hidden = !title && !description;
  };

  const syncUrl = () => {
    const params = new URLSearchParams();
    const trimmed = query.trim();
    if (trimmed) params.set('q', trimmed);
    if (category !== 'all') params.set('category', category);
    const qs = params.toString();
    const next = `${location.pathname}${qs ? `?${qs}` : ''}${location.hash}`;
    try {
      history.replaceState(null, '', next);
    } catch {
      // ignore history failures (sandboxed frames, etc.)
    }
  };

  const updateFilterButtons = () => {
    filterWrap.querySelectorAll<HTMLButtonElement>('[data-docs-filter]').forEach((btn) => {
      const active = (btn.dataset.docsFilter || 'all') === category;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
  };

  const renderResults = (outcome: SearchOutcome) => {
    resultsEl.replaceChildren();
    if (!outcome.results.length) return;
    const fragment = document.createDocumentFragment();
    const highlightTokens = outcome.tokens;

    for (const result of outcome.results) {
      const { doc, hits } = result;
      const article = document.createElement('article');
      article.className = 'docs-result';

      const head = document.createElement('div');
      head.className = 'docs-result-head';
      const h2 = document.createElement('h2');
      h2.className = 'docs-result-title';
      const titleLink = document.createElement('a');
      titleLink.href = doc.url;
      highlightInto(titleLink, doc.title, highlightTokens);
      h2.appendChild(titleLink);
      head.appendChild(h2);
      if (doc.badge) {
        const badge = document.createElement('span');
        badge.className = `docs-badge docs-badge--${doc.badge}`;
        badge.textContent = doc.badge === 'new' ? config.ui.newBadge : config.ui.updatedBadge;
        head.appendChild(badge);
      }
      article.appendChild(head);

      const meta = document.createElement('div');
      meta.className = 'docs-result-meta';
      const cat = categoryMap.get(doc.category);
      if (cat) {
        const catSpan = document.createElement('span');
        catSpan.textContent = `${cat.icon} ${cat.label}`;
        meta.appendChild(catSpan);
      }
      if (meta.childNodes.length) article.appendChild(meta);

      if (doc.lead) {
        const lead = document.createElement('p');
        lead.className = 'docs-result-lead';
        highlightInto(lead, doc.lead, highlightTokens);
        article.appendChild(lead);
      }

      if (hits.length) {
        const list = document.createElement('ul');
        list.className = 'docs-result-hits';
        for (const hit of hits) {
          const li = document.createElement('li');
          li.className = 'docs-result-hit';
          if (hit.title) {
            const link = document.createElement('a');
            link.href = hit.id ? `${doc.url}#${encodeURIComponent(hit.id)}` : doc.url;
            highlightInto(link, hit.title, highlightTokens);
            li.appendChild(link);
          }
          if (hit.snippet) {
            const p = document.createElement('p');
            highlightInto(p, hit.snippet, highlightTokens);
            li.appendChild(p);
          }
          if (li.childNodes.length) list.appendChild(li);
        }
        if (list.childNodes.length) article.appendChild(list);
      }

      fragment.appendChild(article);
    }
    resultsEl.appendChild(fragment);
  };

  const render = async () => {
    const seq = ++renderSeq;
    if (resetBtn) resetBtn.hidden = !input.value.trim();
    updateFilterButtons();

    const trimmed = query.trim();
    const tokens = tokenizeQuery(trimmed);

    if (!tokens.length && category === 'all') {
      statusEl.textContent = '';
      resultsEl.replaceChildren();
      setState(config.ui.searchEmpty, config.ui.searchEmptyHint);
      return;
    }

    if (!tokens.length && category !== 'all' && index) {
      const outcome = searchDocs(index, '', category);
      statusEl.textContent = formatCount(config.ui.resultsCount, outcome.results.length);
      setState('', '');
      renderResults(outcome);
      return;
    }

    stateEl.hidden = true;
    statusEl.textContent = config.ui.searchLoading;
    resultsEl.replaceChildren();

    if (!index) {
      try {
        index = await loadIndex(config.indexUrl);
      } catch {
        if (seq !== renderSeq) return;
        statusEl.textContent = '';
        resultsEl.replaceChildren();
        setState(config.ui.searchError, '', true);
        return;
      }
    }
    if (seq !== renderSeq) return;

    const outcome = searchDocs(index, trimmed, category === 'all' ? null : category);
    if (!outcome.results.length) {
      statusEl.textContent = '';
      resultsEl.replaceChildren();
      setState(config.ui.noResults, config.ui.noResultsHint);
      return;
    }

    const countText = formatCount(config.ui.resultsCount, outcome.results.length);
    statusEl.textContent = trimmed ? `${config.ui.resultsFor} “${trimmed}” · ${countText}` : countText;
    setState('', '');
    renderResults(outcome);
  };

  const applyLocation = () => {
    const params = new URLSearchParams(location.search);
    const nextQuery = params.get('q') ?? '';
    const nextCategory = params.get('category') ?? 'all';
    query = nextQuery;
    category = validCategories.has(nextCategory) ? nextCategory : 'all';
    input.value = nextQuery;
  };

  let inputTimer: number | undefined;
  input.addEventListener('input', () => {
    if (resetBtn) resetBtn.hidden = !input.value.trim();
    if (inputTimer) window.clearTimeout(inputTimer);
    inputTimer = window.setTimeout(() => {
      query = input.value;
      syncUrl();
      void render();
    }, 140);
  });

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    if (inputTimer) window.clearTimeout(inputTimer);
    query = input.value;
    syncUrl();
    void render();
  });

  resetBtn?.addEventListener('click', () => {
    if (inputTimer) window.clearTimeout(inputTimer);
    input.value = '';
    query = '';
    category = 'all';
    syncUrl();
    void render();
    input.focus();
  });

  filterWrap.addEventListener('click', (e) => {
    const target = (e.target as HTMLElement | null)?.closest<HTMLButtonElement>('[data-docs-filter]');
    if (!target) return;
    const next = target.dataset.docsFilter || 'all';
    category = next === 'all' || validCategories.has(next) ? next : 'all';
    syncUrl();
    void render();
  });

  window.addEventListener('popstate', () => {
    applyLocation();
    void render();
  });

  document.addEventListener('keydown', (e) => {
    if (isTypingTarget(e.target)) return;
    const slash = e.key === '/' && !e.metaKey && !e.ctrlKey && !e.altKey;
    const modK = (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k';
    if (!slash && !modK) return;
    e.preventDefault();
    input.focus();
    input.select();
  });

  applyLocation();
  void render();
}

// ---- Home page ----

interface HomeConfig {
  indexUrl: string;
  noResults: string;
}

export function initDocsHomePage(): void {
  const home = document.querySelector<HTMLElement>('[data-docs-home]');
  if (!home) return;

  // Category filter
  const filterWrap = home.querySelector<HTMLElement>('[data-docs-home-filters]');
  const groups = Array.from(home.querySelectorAll<HTMLElement>('[data-docs-cat-group]'));
  if (filterWrap && groups.length) {
    const applyFilter = (category: string) => {
      filterWrap.querySelectorAll<HTMLButtonElement>('[data-docs-filter]').forEach((btn) => {
        const active = (btn.dataset.docsFilter || 'all') === category;
        btn.classList.toggle('is-active', active);
        btn.setAttribute('aria-pressed', active ? 'true' : 'false');
      });
      groups.forEach((group) => {
        group.hidden = category !== 'all' && group.dataset.docsCatGroup !== category;
      });
    };
    filterWrap.addEventListener('click', (e) => {
      const target = (e.target as HTMLElement | null)?.closest<HTMLButtonElement>('[data-docs-filter]');
      if (!target) return;
      applyFilter(target.dataset.docsFilter || 'all');
    });
    applyFilter('all');
  }

  // Live search suggestions
  const config = readConfig<HomeConfig>('[data-docs-home-config]');
  const form = home.querySelector<HTMLFormElement>('[data-docs-home-search]');
  const input = home.querySelector<HTMLInputElement>('[data-docs-home-query]');
  const suggest = home.querySelector<HTMLElement>('[data-docs-home-suggest]');
  if (!config || !form || !input || !suggest) return;

  let index: DocsSearchIndex | null = null;
  let seq = 0;
  let timer: number | undefined;
  let activeIndex = -1;
  let itemLinks: HTMLAnchorElement[] = [];

  const hide = () => {
    suggest.hidden = true;
    suggest.replaceChildren();
    activeIndex = -1;
    itemLinks = [];
  };

  const setActive = (next: number) => {
    if (!itemLinks.length) return;
    activeIndex = (next + itemLinks.length) % itemLinks.length;
    itemLinks.forEach((link, i) => link.classList.toggle('is-active', i === activeIndex));
    itemLinks[activeIndex]?.scrollIntoView({ block: 'nearest' });
  };

  const showSuggestions = (outcome: SearchOutcome) => {
    suggest.replaceChildren();
    activeIndex = -1;
    if (!outcome.results.length) {
      const empty = document.createElement('div');
      empty.className = 'docs-suggest-empty';
      empty.textContent = config.noResults;
      suggest.appendChild(empty);
      itemLinks = [];
      suggest.hidden = false;
      return;
    }
    itemLinks = [];
    for (const result of outcome.results.slice(0, 5)) {
      const { doc, hits } = result;
      const link = document.createElement('a');
      link.className = 'docs-suggest-item';
      const firstHit = hits[0];
      link.href = firstHit && firstHit.id ? `${doc.url}#${encodeURIComponent(firstHit.id)}` : doc.url;
      const title = document.createElement('span');
      title.className = 'docs-suggest-title';
      highlightInto(title, doc.title, outcome.tokens);
      link.appendChild(title);
      const snippetText = firstHit?.snippet || doc.lead;
      if (snippetText) {
        const snippet = document.createElement('span');
        snippet.className = 'docs-suggest-snippet';
        highlightInto(snippet, snippetText, outcome.tokens);
        link.appendChild(snippet);
      }
      link.addEventListener('click', hide);
      suggest.appendChild(link);
      itemLinks.push(link);
    }
    suggest.hidden = false;
  };

  const refresh = async () => {
    const query = input.value.trim();
    if (!query) {
      hide();
      return;
    }
    const current = ++seq;
    try {
      if (!index) index = await loadIndex(config.indexUrl);
    } catch {
      hide();
      return;
    }
    if (current !== seq) return;
    showSuggestions(searchDocs(index, query, null));
  };

  input.addEventListener('input', () => {
    if (timer) window.clearTimeout(timer);
    timer = window.setTimeout(() => void refresh(), 120);
  });

  input.addEventListener('focus', () => {
    if (input.value.trim() && suggest.hidden) void refresh();
  });

  input.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      hide();
      return;
    }
    if (suggest.hidden) return;
    if (e.key === 'ArrowDown') {
      if (!itemLinks.length) return;
      e.preventDefault();
      setActive(activeIndex + 1);
    } else if (e.key === 'ArrowUp') {
      if (!itemLinks.length) return;
      e.preventDefault();
      setActive(activeIndex - 1);
    } else if (e.key === 'Enter' && activeIndex >= 0 && itemLinks[activeIndex]) {
      e.preventDefault();
      location.href = itemLinks[activeIndex].href;
    }
  });

  form.addEventListener('submit', () => {
    hide();
  });

  document.addEventListener('click', (e) => {
    const target = e.target as Node | null;
    if (target && !form.contains(target) && !suggest.contains(target)) hide();
  });

  document.addEventListener('keydown', (e) => {
    if (isTypingTarget(e.target)) return;
    const slash = e.key === '/' && !e.metaKey && !e.ctrlKey && !e.altKey;
    const modK = (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k';
    if (!slash && !modK) return;
    e.preventDefault();
    input.focus();
    input.select();
  });
}
