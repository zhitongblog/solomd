use app_lib::search::{
    search_in_dir_inner as search_in_dir, search_in_dir_with_options, SearchHit, SearchOptions,
};
use std::fs;
use std::sync::Once;

/// One-time fixture setup — older versions of these tests assumed an
/// externally-populated `/tmp/solomd-search-test` and silently passed
/// zero hits when the dir didn't exist. Always create it ourselves so the
/// suite is deterministic.
static FIXTURE: Once = Once::new();
fn ensure_fixture() {
    FIXTURE.call_once(|| {
        let root = "/tmp/solomd-search-test";
        let _ = fs::remove_dir_all(root);
        fs::create_dir_all(root).unwrap();
        fs::write(format!("{root}/search_test.md"),
            "# Search Test\n\nThe needle in the haystack.\nNothing here.\n").unwrap();
        fs::write(format!("{root}/other.md"),
            "Some other note. The needle pops up again.\n").unwrap();
        fs::write(format!("{root}/notes.txt"),
            "plain text. needle should be findable here too.\n").unwrap();
        fs::write(format!("{root}/binary.png"), b"fake png bytes").unwrap();
    });
}

#[test]
fn finds_needle_across_files() {
    ensure_fixture();
    let hits: Vec<SearchHit> =
        search_in_dir("/tmp/solomd-search-test".to_string(), "needle".to_string(), 100).unwrap();
    println!("hits: {:#?}", hits);
    assert!(hits.len() >= 3, "expected >=3 hits, got {}", hits.len());
    assert!(hits.iter().any(|h| h.file.ends_with("search_test.md")));
    assert!(hits.iter().any(|h| h.file.ends_with("other.md")));
    assert!(hits.iter().any(|h| h.file.ends_with("notes.txt")));
}

#[test]
fn case_insensitive() {
    ensure_fixture();
    let hits = search_in_dir("/tmp/solomd-search-test".to_string(), "NEEDLE".to_string(), 100).unwrap();
    assert!(hits.len() >= 3);
}

#[test]
fn empty_query_returns_empty() {
    ensure_fixture();
    let hits = search_in_dir("/tmp/solomd-search-test".to_string(), "".to_string(), 100).unwrap();
    assert_eq!(hits.len(), 0);
}

#[test]
fn respects_max_results() {
    ensure_fixture();
    let hits = search_in_dir("/tmp/solomd-search-test".to_string(), "the".to_string(), 2).unwrap();
    assert!(hits.len() <= 2);
}

#[test]
fn issue_868_supports_case_sensitive_regex_and_whole_word_options() {
    let dir = std::env::temp_dir().join("solomd-search-opts-868");
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    fs::write(
        dir.join("a.md"),
        "API endpoint ready\napi lower\nRAPID false positive\n支持API调用\nrelease-2026-12\n",
    )
    .unwrap();
    let root = dir.to_string_lossy().into_owned();

    // 1. Case sensitive
    let cs_hits = search_in_dir_with_options(
        root.clone(),
        "API".into(),
        50,
        SearchOptions {
            case_sensitive: true,
            regex: false,
            whole_word: false,
        },
    )
    .unwrap();
    assert_eq!(cs_hits.len(), 3); // API, RAPID, 支持API调用 (excludes "api lower")

    // 2. Case sensitive + Whole word (matches "API endpoint" and "支持API调用", excludes "RAPID")
    let ww_hits = search_in_dir_with_options(
        root.clone(),
        "API".into(),
        50,
        SearchOptions {
            case_sensitive: true,
            regex: false,
            whole_word: true,
        },
    )
    .unwrap();
    assert_eq!(ww_hits.len(), 2);
    assert!(ww_hits.iter().all(|h| !h.snippet.contains("RAPID")));

    // 3. Regex
    let re_hits = search_in_dir_with_options(
        root,
        r"release-\d{4}-\d{2}".into(),
        50,
        SearchOptions {
            case_sensitive: false,
            regex: true,
            whole_word: false,
        },
    )
    .unwrap();
    assert_eq!(re_hits.len(), 1);
    assert_eq!(re_hits[0].line, 5);
}
