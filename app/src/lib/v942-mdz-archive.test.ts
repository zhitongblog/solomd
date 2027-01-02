import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  findMdzByWorkFilePath,
  forgetMdzInfo,
  mdzEntryAbsPath,
  rekeyMdzInfo,
  rememberMdzInfo,
  resolveMdzLink,
} from './mdz-links.ts';

const SRC_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const PROJECT = 'MyVault/Project.mdz';
const FILES = ['index.md', 'chapters/intro.md', 'images/logo.png', 'chapters/c#-notes.md'];

test('#942 resolveMdzLink follows MDZip §9 link-resolution cases', () => {
  const internal = (entry: string, fragment?: string) => ({
    kind: 'internal' as const,
    entry,
    ...(fragment ? { fragment } : {}),
  });
  const cases: Array<[string, string, string, ReturnType<typeof resolveMdzLink>]> = [
    ['index.md', 'chapters/intro.md', 'sibling dir', internal('chapters/intro.md')],
    ['chapters/intro.md', '../index.md', 'climb within archive', internal('index.md')],
    ['chapters/intro.md', './../images/logo.png', 'dot segments', internal('images/logo.png')],
    ['chapters/intro.md', '#background', 'fragment-only', internal('chapters/intro.md', 'background')],
    ['index.md', '?view=print', 'query-only', internal('index.md')],
    ['index.md', 'chapters/intro.md?print=1#background', 'query stripped', internal('chapters/intro.md', 'background')],
    ['index.md', 'chapters/intro.md#background?text', '? inside fragment', internal('chapters/intro.md', 'background?text')],
    ['index.md', 'chapters/c%23-notes.md', 'encoded # in name', internal('chapters/c#-notes.md')],
    ['index.md', 'chapters//intro.md', 'empty segment ignored', internal('chapters/intro.md')],
    ['index.md', 'chapters/missing.md', 'missing target', { kind: 'unresolved', reason: 'not-found' }],
    ['index.md', 'Chapters/intro.md', 'case-sensitive', { kind: 'unresolved', reason: 'not-found' }],
    ['index.md', '../index.md', 'never clamped into archive', { kind: 'host', path: 'MyVault/index.md' }],
    ['index.md', '../Notes.md', 'host sibling', { kind: 'host', path: 'MyVault/Notes.md' }],
    ['chapters/intro.md', '../../Notes.md', 'host climb', { kind: 'host', path: 'MyVault/Notes.md' }],
    ['index.md', '../References/Design.md', 'host subdir', { kind: 'host', path: 'MyVault/References/Design.md' }],
    ['index.md', '../Notes.md#todo', 'host fragment', { kind: 'host', path: 'MyVault/Notes.md', fragment: 'todo' }],
    ['index.md', '../My%20Notes.md', 'percent-encoded space', { kind: 'host', path: 'MyVault/My Notes.md' }],
    ['index.md', '%2E%2E/Notes.md', 'encoded dot segments', { kind: 'host', path: 'MyVault/Notes.md' }],
    ['index.md', '..%2FNotes.md', 'encoded slash rejected', { kind: 'unresolved', reason: 'invalid' }],
    ['index.md', '../../../Notes.md', 'above host root', { kind: 'unresolved', reason: 'not-found' }],
    ['index.md', '/Notes.md', 'root-relative invalid', { kind: 'unresolved', reason: 'invalid' }],
    ['index.md', '..\\Notes.md', 'backslash invalid', { kind: 'unresolved', reason: 'invalid' }],
    ['index.md', '%ZZ.md', 'bad percent encoding', { kind: 'unresolved', reason: 'invalid' }],
    ['index.md', '%252e%252e/Notes.md', 'decode once only', { kind: 'unresolved', reason: 'not-found' }],
    ['index.md', 'chapters/', 'trailing slash', { kind: 'unresolved', reason: 'not-found' }],
    ['index.md', 'https://mdzip.org/spec', 'external URL', { kind: 'unresolved', reason: 'unsupported' }],
    ['index.md', '../Other.mdz/guide.md', 'another archive', { kind: 'archive', archive: 'MyVault/Other.mdz', entry: 'guide.md', path: 'MyVault/Other.mdz/guide.md' }],
    ['chapters/intro.md', '../../Project.mdz/index.md', 'same archive via host path', internal('index.md')],
    ['index.md', '../Other.mdz/inner.mdz/index.md', 'nested archive', { kind: 'unresolved', reason: 'unsupported' }],
  ];
  for (const [from, link, name, expected] of cases) {
    assert.deepEqual(resolveMdzLink(PROJECT, from, link, FILES), expected, name);
  }
});

test('#942 archive cache maps work-dir files to entries and re-keys on Save As', () => {
  const workDir = '/tmp/solomd-textpack/mdz-trip-1';
  const archivePath = '/notes/trip-plan.mdz';
  rememberMdzInfo({
    archivePath,
    workDir,
    entryPoint: 'index.md',
    files: ['index.md', 'notes.md', 'images/route.svg', 'manifest.json'],
    manifest: '{"entryPoint":"index.md"}',
  });

  const member = findMdzByWorkFilePath(`${workDir}/notes.md`);
  assert.equal(member?.entry, 'notes.md');
  assert.equal(member?.info.archivePath, archivePath);
  assert.equal(findMdzByWorkFilePath(`${workDir}/untracked.md`), null);
  assert.equal(findMdzByWorkFilePath('/notes/loose.md'), null);
  assert.equal(mdzEntryAbsPath(member!.info, 'notes.md'), `${workDir}/notes.md`);

  rekeyMdzInfo(archivePath, '/notes/copy.mdz');
  assert.equal(findMdzByWorkFilePath(`${workDir}/notes.md`)?.info.archivePath, '/notes/copy.mdz');
  assert.equal(findMdzByWorkFilePath(`${workDir}/notes.md`)?.entry, 'notes.md');
  forgetMdzInfo('/notes/copy.mdz');
  assert.equal(findMdzByWorkFilePath(`${workDir}/notes.md`), null);
});

test('#942 Rust mdzip extracts the archive file list and keeps entryPoint on non-entry saves', () => {
  const mdzipRs = fs.readFileSync(path.join(SRC_ROOT, '../src-tauri/src/mdzip.rs'), 'utf8');
  assert.match(mdzipRs, /pub files: Vec<String>/);
  assert.match(mdzipRs, /pub manifest: Option<String>/);
  assert.match(mdzipRs, /existing_entry_point/);
  assert.match(mdzipRs, /resolve_entry_point_and_title\(existing_manifest\.as_ref\(\)/);
  assert.match(mdzipRs, /fn issue_942_extracts_file_list_and_saves_other_archive_markdown/);
});

test('#942 frontend routes archive members through update_mdz_archive, in-archive links, and the contents menu', () => {
  const useFilesTs = fs.readFileSync(path.join(SRC_ROOT, 'composables/useFiles.ts'), 'utf8');
  const linkOpenTs = fs.readFileSync(path.join(SRC_ROOT, 'lib/link-open.ts'), 'utf8');
  const paneTabBar = fs.readFileSync(path.join(SRC_ROOT, 'components/PaneTabBar.vue'), 'utf8');
  const watcherTs = fs.readFileSync(path.join(SRC_ROOT, 'composables/useFileWatcher.ts'), 'utf8');
  const tabsTs = fs.readFileSync(path.join(SRC_ROOT, 'stores/tabs.ts'), 'utf8');

  // Opening an extracted archive member annotates the tab with archive identity
  assert.match(useFilesTs, /findMdzByWorkFilePath\(path\)/);
  assert.match(useFilesTs, /openMdzEntry/);
  assert.match(useFilesTs, /tab\.mdzArchiveFile \|\| tab\.mdzEntryPoint \|\| 'index\.md'/);
  // Links inside an archive member resolve against the archive file list
  assert.match(linkOpenTs, /openArchiveRelativeLink\(href, filePath, paneId\)/);
  assert.match(linkOpenTs, /\.openMdzEntry\(mdz\.info\.archivePath, resolved\.entry\)/);
  // Contents menu lists the archive files and opens Markdown/images
  assert.match(paneTabBar, /activeArchiveFiles/);
  assert.match(paneTabBar, /files\.openMdzEntry\(tab\.textpackPath, entry\)/);
  assert.match(paneTabBar, /archiveEntryLabel/);
  // Watcher overwrite saves the edited archive member, not necessarily the entry point
  assert.match(watcherTs, /entryPoint: tab\.mdzArchiveFile \|\| tab\.mdzEntryPoint \|\| 'index\.md'/);
  // Store dedupes tabs per archive entry and labels non-entry tabs by their archive path
  assert.match(tabsTs, /sameMdzDocument/);
  assert.match(tabsTs, /archiveDisplayName/);
});
