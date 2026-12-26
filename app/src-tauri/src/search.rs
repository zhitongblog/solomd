//! Global recursive search across a directory tree.
//!
//! Walks `root` (following the caller-controlled path) and returns every line
//! in every text-ish file that contains `query` (case-insensitive substring
//! match), capped at `max_results`. Hidden directories and a small deny-list
//! of heavy build/VCS directories are skipped.
//!
//! This module is intentionally self-contained: register the command from
//! `lib.rs` with `mod search;` and add `search::search_in_dir` to the
//! `invoke_handler!` list.

use regex_lite::RegexBuilder;
use serde::{Deserialize, Serialize};
use std::fs;
use walkdir::WalkDir;

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct SearchHit {
    pub file: String,
    pub line: usize,
    pub snippet: String,
}

#[derive(Serialize, Deserialize, Debug, Clone, Default)]
#[serde(default, rename_all = "camelCase")]
pub struct SearchOptions {
    pub case_sensitive: bool,
    pub regex: bool,
    pub whole_word: bool,
}

/// File extensions we are willing to open and scan. Anything else is skipped
/// without even opening the file, so binary assets won't slow the walker.
const ALLOWED_EXT: &[&str] = &["md", "markdown", "mdown", "mkd", "txt"];

/// Directory names that should never be descended into. We match by name
/// (not full path), which is enough for the usual suspects.
const SKIP_DIRS: &[&str] = &["node_modules", "target", ".git", "dist"];

fn is_cjk_char(c: char) -> bool {
    matches!(
        c as u32,
        0x3400..=0x4DBF
            | 0x4E00..=0x9FFF
            | 0xF900..=0xFAFF
            | 0x3040..=0x30FF
            | 0xAC00..=0xD7AF
            | 0x20000..=0x2CEAF
    )
}

/// Script-aware word class for `whole_word` matching:
/// - `1`: non-CJK alphabetic / numeric / `_` (Latin, Cyrillic, digits, identifiers)
/// - `2`: CJK ideographs / kana / hangul
/// - `0`: whitespace / punctuation / symbols
///
/// Using separate classes for Latin vs CJK means searching `API` with
/// `whole_word = true` matches `支持API调用` while rejecting `RAPID`.
fn word_class(c: char) -> u8 {
    if is_cjk_char(c) {
        2
    } else if c.is_alphanumeric() || c == '_' {
        1
    } else {
        0
    }
}

fn has_whole_word_boundaries(line: &str, start_byte: usize, end_byte: usize) -> bool {
    let matched = &line[start_byte..end_byte];
    let mut chars = matched.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    let last = chars.last().unwrap_or(first);
    let first_cls = word_class(first);
    // Only enforce non-CJK identifier boundaries (`class == 1`) or exact CJK boundaries
    // when both sides share class 1; for Latin/numeric identifiers (`class == 1`),
    // neither adjacent char may also be `class == 1`.
    if first_cls == 1 {
        if let Some(prev) = line[..start_byte].chars().next_back() {
            if word_class(prev) == 1 {
                return false;
            }
        }
    }
    let last_cls = word_class(last);
    if last_cls == 1 {
        if let Some(next) = line[end_byte..].chars().next() {
            if word_class(next) == 1 {
                return false;
            }
        }
    }
    true
}

pub fn line_matches_query(
    line: &str,
    query: &str,
    lower_needle: &str,
    compiled_re: Option<&regex_lite::Regex>,
    opts: &SearchOptions,
) -> bool {
    if let Some(re) = compiled_re {
        if !opts.whole_word {
            return re.is_match(line);
        }
        let mut pos = 0usize;
        while pos <= line.len() {
            let Some(m) = re.find_at(line, pos) else {
                break;
            };
            if m.end() > m.start() && has_whole_word_boundaries(line, m.start(), m.end()) {
                return true;
            }
            let step = line[m.start()..]
                .chars()
                .next()
                .map(|c| c.len_utf8())
                .unwrap_or(1);
            pos = m.start() + step;
        }
        return false;
    }

    if opts.case_sensitive {
        if !opts.whole_word {
            return line.contains(query);
        }
        let mut from = 0usize;
        while let Some(rel) = line[from..].find(query) {
            let start = from + rel;
            let end = start + query.len();
            if has_whole_word_boundaries(line, start, end) {
                return true;
            }
            let step = line[start..]
                .chars()
                .next()
                .map(|c| c.len_utf8())
                .unwrap_or(1);
            from = start + step;
        }
        false
    } else if !opts.whole_word {
        line.to_lowercase().contains(lower_needle)
    } else {
        // Case-insensitive + whole_word via escaped literal regex so byte
        // offsets in the original `line` remain exact across Unicode casing.
        let escaped = regex_lite::escape(query);
        if let Ok(re) = RegexBuilder::new(&escaped).case_insensitive(true).build() {
            let mut pos = 0usize;
            while pos <= line.len() {
                let Some(m) = re.find_at(line, pos) else {
                    break;
                };
                if m.end() > m.start() && has_whole_word_boundaries(line, m.start(), m.end()) {
                    return true;
                }
                let step = line[m.start()..]
                    .chars()
                    .next()
                    .map(|c| c.len_utf8())
                    .unwrap_or(1);
                pos = m.start() + step;
            }
        }
        false
    }
}

#[tauri::command]
pub async fn search_in_dir(
    root: String,
    query: String,
    max_results: usize,
    options: Option<SearchOptions>,
) -> Result<Vec<SearchHit>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        search_in_dir_with_options(root, query, max_results, options.unwrap_or_default())
    })
    .await
    .map_err(|e| format!("join: {e}"))?
}

pub fn search_in_dir_inner(
    root: String,
    query: String,
    max_results: usize,
) -> Result<Vec<SearchHit>, String> {
    search_in_dir_with_options(root, query, max_results, SearchOptions::default())
}

pub fn search_in_dir_with_options(
    root: String,
    query: String,
    max_results: usize,
    options: SearchOptions,
) -> Result<Vec<SearchHit>, String> {
    if query.is_empty() {
        return Ok(vec![]);
    }
    let compiled_re = if options.regex {
        Some(
            RegexBuilder::new(&query)
                .case_insensitive(!options.case_sensitive)
                .build()
                .map_err(|e| format!("invalid regex: {e}"))?,
        )
    } else {
        None
    };
    let needle = if options.case_sensitive || options.regex {
        String::new()
    } else {
        query.to_lowercase()
    };
    let mut hits: Vec<SearchHit> = Vec::new();

    let walker = WalkDir::new(&root).follow_links(false).into_iter();
    for entry in walker.filter_entry(|e| {
        if e.depth() == 0 {
            return true;
        }
        let name = e.file_name().to_string_lossy();
        // Skip dotfiles/dotdirs and the explicit deny-list.
        !name.starts_with('.') && !SKIP_DIRS.iter().any(|d| name == *d)
    }) {
        if hits.len() >= max_results {
            break;
        }
        let entry = match entry {
            Ok(e) => e,
            Err(_) => continue,
        };
        if !entry.file_type().is_file() {
            continue;
        }
        let path = entry.path();
        let ext = path
            .extension()
            .and_then(|s| s.to_str())
            .map(|s| s.to_ascii_lowercase());
        if !ext
            .map(|e| ALLOWED_EXT.contains(&e.as_str()))
            .unwrap_or(false)
        {
            continue;
        }
        let content = match fs::read_to_string(path) {
            Ok(c) => c,
            Err(_) => continue,
        };
        // Cap per-file hits when searching broad queries so a single huge note
        // cannot consume the entire `max_results` budget and starve other files.
        let per_file_cap = if max_results >= 50 { 25 } else { max_results };
        let mut file_hits = 0usize;
        for (i, line) in content.lines().enumerate() {
            if hits.len() >= max_results || file_hits >= per_file_cap {
                break;
            }
            if line_matches_query(line, &query, &needle, compiled_re.as_ref(), &options) {
                // Cap snippet length so a single giant line can't blow up the IPC payload.
                let snippet: String = line.chars().take(200).collect();
                hits.push(SearchHit {
                    file: path.to_string_lossy().to_string(),
                    line: i + 1,
                    snippet,
                });
                file_hits += 1;
            }
        }
    }

    Ok(hits)
}
