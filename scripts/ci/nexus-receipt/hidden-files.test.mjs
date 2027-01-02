// Tests for the files the AI reviewer may not read (RA-9197). Node built-ins
// only. Every text here is made up; nothing reads the real hidden file.
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  HIDDEN_EXIT, HIDDEN_PATHS, HIDDEN_REFUSAL, copyExclusions, editedCopies, hiddenBlobs, hiddenCopies, hiddenFileChanged, hiddenProblems, hideFiles,
} from './hidden-files.mjs';
import { diffCommand, reviewPrompt } from './sandbox-lib.mjs';
import { runReview } from './sandbox-run.mjs';
import { main } from './sandbox-cli.mjs';

const FILE = HIDDEN_PATHS[0];
const sh = (cwd, ...a) => spawnSync('git', a, { cwd, encoding: 'utf8' });
const git = (cwd, ...a) => {
  const r = sh(cwd, ...a);
  assert.equal(r.status, 0, `git ${a.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};
const put = (dir, path, text) => {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), text);
};
const commit = (dir, path, text) => { put(dir, path, text); git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'x'); };

/** A clone with six versions of the file: main (two), another branch, a tag, a merge commit, the PR. */
function withClone(fn, { prChangesFile = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'nexus-hide-'));
  try {
    const src = join(root, 'src');
    mkdirSync(src);
    git(src, 'init', '-q', '-b', 'main');
    for (const [k, v] of [['user.email', 'f@example.invalid'], ['user.name', 'fake'], ['core.autocrlf', 'false']])
      git(src, 'config', k, v);
    commit(src, FILE, 'FAKE-SUMMARY root\n');
    commit(src, 'app.txt', 'one\n');
    git(src, 'switch', '-qc', 'other');
    commit(src, FILE, 'FAKE-SUMMARY other branch\n');
    git(src, 'switch', '-qc', 'tagged', 'main');
    commit(src, FILE, 'FAKE-SUMMARY tag only\n');
    git(src, 'tag', 'v1');
    git(src, 'switch', '-q', 'main');
    git(src, 'branch', '-D', 'tagged');
    commit(src, FILE, 'FAKE-SUMMARY main now\n');
    git(src, 'switch', '-qc', 'feature');
    commit(src, 'app.txt', 'one\ntwo\n');
    if (prChangesFile) {
      // A version that exists only in a merge commit: plain `git log` hides it.
      sh(src, 'merge', '--no-commit', '--no-ff', 'other');
      put(src, FILE, 'FAKE-SUMMARY merge only\n');
      git(src, 'add', '-A');
      git(src, 'commit', '-qm', 'merge');
      commit(src, FILE, 'FAKE-SUMMARY the PR\n');
    }
    const pr = join(root, 'pr');
    git(root, 'clone', '-q', '--no-local', '--branch', 'feature', src, pr);
    return fn(pr, src);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** Every object left in the store, reachable or not, holding the planted text. */
function leaks(pr) {
  const ids = git(pr, 'cat-file', '--batch-all-objects', '--batch-check=%(objecttype) %(objectname)')
    .split('\n').filter((l) => l.startsWith('blob ')).map((l) => l.slice(5));
  return ids.filter((id) => git(pr, 'cat-file', 'blob', id).includes('FAKE-SUMMARY')).length;
}

test('every version is gone: disk, HEAD, older commits, other branches, tags and merge commits', () => {
  withClone((pr) => {
    assert.equal(hiddenBlobs(pr).size, 6);
    assert.equal(leaks(pr), 6, 'the plants are readable before the removal');
    assert.equal(hiddenProblems(pr).length, 2);
    const ids = hiddenBlobs(pr);
    assert.equal(hideFiles(pr), 6);
    assert.deepEqual(hiddenProblems(pr), []);
    assert.equal(leaks(pr), 0);
    assert.equal(existsSync(join(pr, FILE)), false);
    for (const id of ids) assert.notEqual(sh(pr, 'cat-file', 'blob', id).status, 0);
    for (const ref of ['HEAD', 'origin/main', 'origin/other', 'v1'])
      assert.notEqual(sh(pr, 'show', `${ref}:${FILE}`).status, 0, ref);
    assert.ok(!sh(pr, 'log', '--all', '-p', '-m', '--', FILE).stdout.includes('FAKE-SUMMARY'));
  });
});

test('the review can still read everything else, also when the PR changes a hidden file', () => {
  withClone((pr) => {
    assert.equal(hiddenFileChanged(pr, 'main'), true);
    hideFiles(pr);
    const r = spawnSync('sh', ['-c', diffCommand('main')], { cwd: pr, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^\+two$/m);
    assert.ok(!r.stdout.includes(FILE));
    assert.equal(readFileSync(join(pr, 'app.txt'), 'utf8').replaceAll('\r', ''), 'one\ntwo\n');
    assert.equal(git(pr, 'show', 'HEAD~2:app.txt'), 'one\ntwo');
    assert.equal(hideFiles(pr), 0, 'a second run has nothing left to do');
  });
  withClone((pr) => assert.equal(hiddenFileChanged(pr, 'main'), false), { prChangesFile: false });
});

test('a version that comes back is noticed, and an unreadable repository is never clean', () => {
  withClone((pr, src) => {
    hideFiles(pr);
    commit(src, FILE, 'FAKE-SUMMARY pushed later\n');
    git(pr, 'fetch', '-q', 'origin');
    assert.deepEqual(hiddenProblems(pr), ['1 version(s) are still in git history']);
  });
  const dir = mkdtempSync(join(tmpdir(), 'nexus-hide-'));
  try {
    assert.match(hiddenProblems(dir)[0], /^could not check/);
    assert.throws(() => hideFiles(dir));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a copy under another name stops the review, and stays out of the panel\'s diff', async () => {
  for (const name of ['docs/renamed "text" [1].md', 'docs/café.md']) {
    await withCloneAsync(async (pr) => {
      for (const [k, v] of [['user.email', 'f@example.invalid'], ['user.name', 'fake'], ['core.autocrlf', 'false']])
        git(pr, 'config', k, v);
      assert.deepEqual(hiddenCopies(pr), []);
      assert.deepEqual(copyExclusions(pr, 'main'), []);
      commit(pr, 'docs/empty.txt', '');
      mkdirSync(join(pr, 'docs'), { recursive: true });
      git(pr, 'mv', FILE, name);
      commit(pr, 'app.txt', 'renamed\n');
      const list = await captured(() => main(['exclusions', '--checkout', pr, '--base', 'main']));
      assert.equal(list.value, 0);
      const specs = list.out.split('\0').filter(Boolean);
      assert.deepEqual(specs, [`:(top,exclude,literal)${name}`]);
      const diff = (...more) => git(pr, 'diff', 'origin/main...HEAD', '--', '.', `:(exclude)${FILE}`, ...more);
      assert.match(diff(), /FAKE-SUMMARY/, 'the rename alone would be sent');
      assert.doesNotMatch(diff(...specs), /FAKE-SUMMARY/);
      assert.match(diff(...specs), /renamed/);
      const hide = await captured(() => main(['hide', '--checkout', pr, '--base', 'main']));
      assert.equal(hide.value, HIDDEN_EXIT, hide.out);
      assert.match(hide.out, /is a copy of a hidden file; a person must review/);
      assert.ok(!hide.out.includes('FAKE-SUMMARY'));
    });
  }
});

test('an edited copy is known by its words, also in a commit since replaced', async () => {
  const words = (from, n) => Array.from({ length: n }, (_, i) => `fake${from + i}`);
  await withCloneAsync(async (pr) => {
    for (const [k, v] of [['user.email', 'f@example.invalid'], ['user.name', 'fake'], ['core.autocrlf', 'false']])
      git(pr, 'config', k, v);
    commit(pr, FILE, `{"text": "${words(0, 200).join(' ')}"}\n`);
    commit(pr, 'docs/quote.md', words(0, 20).join(' '));
    commit(pr, 'docs/other.md', words(5000, 200).join(' '));
    assert.deepEqual(editedCopies(pr, 'main'), [], 'a phrase, or other words, is not a copy');
    // Another layout, other capitals, one word changed.
    commit(pr, 'docs/my "notes".md', words(0, 200).map((w, i) => (i === 90 ? 'changed' : w.toUpperCase())).join(',\n'));
    commit(pr, 'docs/gone.md', words(50, 100).join('\n'));
    git(pr, 'rm', '-q', 'docs/gone.md');
    git(pr, 'commit', '-qm', 'gone');
    assert.deepEqual(editedCopies(pr, 'main').sort(), ['docs/gone.md', 'docs/my "notes".md']);
    const list = await captured(() => main(['exclusions', '--checkout', pr, '--base', 'main']));
    assert.ok(list.out.split('\0').includes(':(top,exclude,literal)docs/my "notes".md'));
    const hide = await captured(() => main(['hide', '--checkout', pr, '--base', 'main']));
    assert.equal(hide.value, HIDDEN_EXIT, hide.out);
    assert.match(hide.out, /holds text from a hidden file; a person must review/);
    assert.doesNotMatch(hide.out, /fake\d/i);
  });
});

test('a shared object store is refused, so nobody\'s working copy loses history', () => {
  withClone((pr) => {
    const wt = join(dirname(pr), 'wt');
    git(pr, 'worktree', 'add', '-q', '--detach', wt);
    assert.throws(() => hideFiles(wt), /shares its git objects/);
    const borrowed = join(dirname(pr), 'borrowed');
    git(dirname(pr), 'clone', '-q', '--shared', pr, borrowed);
    assert.throws(() => hideFiles(borrowed), /shares its git objects/);
    assert.equal(leaks(pr), 6);
  });
});

test('the review refuses to start until the files are hidden, and nothing can switch that off', async () => {
  await withCloneAsync(async (pr) => {
    const log = join(pr, 'l.log');
    const args = { checkout: pr, baseRef: 'main', schema: join(pr, 's'), out: join(pr, 'o'), log };
    for (const extra of [{}, { allowProjectConfig: true }]) {
      const r = await captured(() => runReview({ ...args, ...extra }));
      assert.deepEqual(r, { value: HIDDEN_EXIT, out: `${HIDDEN_REFUSAL}\n` });
    }
    assert.equal(existsSync(log), false, 'Codex never started');
    const saved = process.env.NEXUS_CODEX_BIN;
    process.env.NEXUS_CODEX_BIN = join(pr, 'no-such-codex');
    try {
      const hide = await captured(() => main(['hide', '--checkout', pr, '--base', 'main']));
      assert.equal(hide.value, 0, hide.out);
      assert.match(hide.out, /^::warning::This PR changes /);
      assert.match(hide.out, /removed 6 version\(s\)/);
      assert.ok(!hide.out.includes('FAKE-SUMMARY'));
      assert.equal(await runReview(args), 127, 'past the check, stopped only by the missing Codex');
    } finally {
      if (saved === undefined) delete process.env.NEXUS_CODEX_BIN; else process.env.NEXUS_CODEX_BIN = saved;
    }
  });
});

test('the prompt leaves the files out of the diff and says why they are missing', () => {
  const p = reviewPrompt('main');
  assert.ok(p.includes(`git diff origin/main...HEAD -- '.' ':(exclude)${FILE}'`));
  assert.match(p, /withheld from you on purpose/);
});

test('the other automatic AI reviewers are told to leave the files out', () => {
  const read = (p) => readFileSync(new URL(`../../../${p}`, import.meta.url), 'utf8');
  for (const p of HIDDEN_PATHS) {
    assert.ok(read('.github/workflows/pr-review-panel.yml').includes(` ':(exclude)${p}'`), 'review panel');
    assert.match(read('.coderabbit.yaml'), /^ {2}path_filters:\r?\n {4}- '!/m);
    assert.ok(read('.coderabbit.yaml').includes(`    - '!${p}'`), 'CodeRabbit');
    assert.ok(read('.cursorignore').split(/\r?\n/).includes(`/${p}`), 'Cursor');
  }
});

async function withCloneAsync(fn) {
  const root = mkdtempSync(join(tmpdir(), 'nexus-hide-async-'));
  try {
    const pr = join(root, 'pr');
    withClone((made) => git(root, 'clone', '-q', '--no-local', '--mirror', made, join(root, 'm.git')));
    git(root, 'clone', '-q', '--no-local', '--branch', 'feature', join(root, 'm.git'), pr);
    git(pr, 'fetch', '-q', 'origin', '+refs/remotes/origin/*:refs/remotes/origin/*');
    await fn(pr);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
async function captured(fn) {
  const lines = [];
  const write = process.stdout.write;
  process.stdout.write = (s) => { lines.push(String(s)); return true; };
  try { return { value: await fn(), out: lines.join('') }; } finally { process.stdout.write = write; }
}
