// Files the AI reviewer must not be able to read (RA-9197).
//
// WHY. Standards text never goes to an AI tool (owner's rule, 17/12/2026). The
// nexus/release-receipt review hands an AI model the whole PR checkout, and the
// checkout carries full history. Deleting the file on disk is not enough:
// `git show HEAD:<path>` would print it, and so would any older commit or any
// other branch. So hideFiles() removes the file AND every version of it ever
// committed at that path, from the object store of the reviewer's copy.
// The repository on GitHub is not touched.
//
// FAIL CLOSED. hiddenProblems() looks again, from scratch, right before the
// review. If any version is still readable the review refuses to start.
//
// WHAT THIS COSTS. The reviewer cannot check a change to these files, so a
// person must; `hide` prints a warning on the run when a PR changes one.
// A COPY under another name (a rename, say) has the same object id. Its history
// goes with the rest, but its file on disk would not, so a PR that holds one is
// refused: a person reviews it. The panel leaves it out of the diff it sends.
// An EDITED copy has a new id, so it is known by its words: see sharesText().
// KNOWN LIMIT. A few sentences, a translation or an encoded copy is not noticed.
//
// Never print the contents of a hidden file here, not even in an error.
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';

export const HIDDEN_PATHS = ['scripts/data/standards-corpus.json'];
export const HIDDEN_EXIT = 4;
export const HIDDEN_REFUSAL =
  'review refused: a file the AI reviewer must not read is still in the checkout or its history (RA-9197)';

/** Pathspec arguments that keep the hidden files out of a `git diff`. */
export const EXCLUDE_PATHSPEC = ['.', ...HIDDEN_PATHS.map((p) => `:(exclude)${p}`)];

const NO_OBJECT = /^0+$/;

// Throws on any git failure: an answer git could not give is never "nothing there".
function git(checkout, args, input) {
  const r = spawnSync('git', args, { cwd: checkout, input, encoding: 'utf8', maxBuffer: 2 ** 30 });
  if (r.error || r.status !== 0) throw new Error(`git ${args[0]} failed (exit ${r.status ?? 'none'})`);
  return r.stdout;
}

const onDisk = (p) => { try { lstatSync(p); return true; } catch (e) { return e?.code !== 'ENOENT' && e?.code !== 'ENOTDIR'; } };

/** Every object id ever committed at a hidden path, on any ref. -m covers merge commits. */
export function hiddenBlobs(checkout) {
  const raw = git(checkout, ['-c', 'log.showRoot=true', 'log', '--all', '--full-history', '-m', '--format=',
    '--raw', '--no-renames', '--no-abbrev', '--', ...HIDDEN_PATHS]);
  const ids = new Set();
  for (const line of raw.split('\n')) {
    const m = /^:\d+ (\d+) ([0-9a-f]+) ([0-9a-f]+) /.exec(line);
    for (const id of m ? [m[2], m[3]] : []) if (!NO_OBJECT.test(id)) ids.add(id);
  }
  return ids;
}

// An empty file is not standards text, and every empty file shares its id.
const EMPTY = new Set(['e69de29bb2d1d6434b8b29ae775ad8c2e48c5391',
  '473a0f4c3be8a93681a267e3b1e9a7dcda1185436fe141f7749120a303721813']);

/** Files at `refs`, under any other name, whose text is exactly a version of a hidden file. */
export function hiddenCopies(checkout, refs = ['HEAD']) {
  const ids = hiddenBlobs(checkout);
  const found = new Set();
  for (const ref of refs) {
    for (const entry of git(checkout, ['ls-tree', '-r', '-z', '--full-tree', ref]).split('\0')) {
      const m = /^\d+ blob ([0-9a-f]+)\t([^]+)$/.exec(entry);
      if (m && ids.has(m[1]) && !EMPTY.has(m[1]) && !HIDDEN_PATHS.includes(m[2])) found.add(m[2]);
    }
  }
  return [...found];
}

// Every run of eight words in a text, whatever its layout or punctuation.
const RUN = 8;
function runsOf(text) {
  const words = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const runs = new Set();
  for (let i = 0; i + RUN <= words.length; i += 1) runs.add(words.slice(i, i + RUN).join(' '));
  return runs;
}

// The real file has about 1,600 runs. On 02/01/2027 no other file in this
// repository shared more than 6 of them, so 40 is a copied part, not a phrase.
const SHARED_RUNS = 40;
function sharesText(text, hidden) {
  let shared = 0;
  for (const run of runsOf(text)) if (hidden.has(run) && (shared += 1) >= SHARED_RUNS) return true;
  return false;
}

/**
 * Files this PR adds, changes or removes, in any of its commits, that hold a
 * part of a hidden file under another name. Ask BEFORE hideFiles(): the hidden
 * text is what they are compared with.
 */
export function editedCopies(checkout, baseRef) {
  const dir = resolve(checkout);
  const hidden = new Set();
  for (const id of readable(dir, hiddenBlobs(dir)))
    for (const run of runsOf(git(dir, ['cat-file', 'blob', id]))) hidden.add(run);
  if (hidden.size === 0) return [];
  const raw = git(dir, ['log', '-m', '--format=', '--raw', '--no-renames', '--no-abbrev', '-z', `origin/${baseRef}..HEAD`]);
  const found = new Set();
  const seen = new Map();
  const parts = raw.split('\0');
  for (let i = 0; i + 1 < parts.length; i += 1) {
    const m = /^\n*:(\d+) (\d+) ([0-9a-f]+) ([0-9a-f]+) [A-Z]\d*$/.exec(parts[i]);
    if (!m) continue;
    const path = parts[i += 1];
    if (HIDDEN_PATHS.includes(path) || found.has(path)) continue;
    for (const [mode, id] of [[m[1], m[3]], [m[2], m[4]]]) {
      // 160000 is another repository's commit, not a file.
      if (NO_OBJECT.test(id) || mode === '160000') continue;
      if (!seen.has(id)) seen.set(id, sharesText(git(dir, ['cat-file', 'blob', id]), hidden));
      if (seen.get(id)) found.add(path);
    }
  }
  return [...found];
}

/** Pathspecs that also keep those copies out of a PR's diff, added or removed. */
export function copyExclusions(checkout, baseRef) {
  const dir = resolve(checkout);
  const base = git(dir, ['merge-base', `origin/${baseRef}`, 'HEAD']).trim();
  const copies = new Set([...hiddenCopies(dir, [base, 'HEAD']), ...editedCopies(dir, baseRef)]);
  return [...copies].map((p) => `:(top,exclude,literal)${p}`);
}

function readable(checkout, ids) {
  if (ids.size === 0) return [];
  const out = git(checkout, ['cat-file', '--batch-check=%(objectname)'], `${[...ids].join('\n')}\n`);
  return out.split('\n').filter((l) => l && !l.endsWith(' missing'));
}

/** Plain-English problems; empty means no version of a hidden file can be read. */
export function hiddenProblems(checkout) {
  const dir = resolve(checkout);
  try {
    const problems = HIDDEN_PATHS.filter((p) => onDisk(join(dir, p))).map((p) => `${p} is on disk`);
    const left = readable(dir, hiddenBlobs(dir)).length;
    if (left > 0) problems.push(`${left} version(s) are still in git history`);
    for (const p of hiddenCopies(dir)) problems.push(`${JSON.stringify(p)} is a copy of a hidden file; a person must review this PR`);
    return problems;
  } catch (e) {
    return [`could not check: ${e.message}`];
  }
}

/** True when the PR itself changes a hidden file, so a person must review that part. */
export function hiddenFileChanged(checkout, baseRef) {
  return git(resolve(checkout), ['diff', '--name-only', '--no-renames', `origin/${baseRef}...HEAD`, '--',
    ...HIDDEN_PATHS]).trim() !== '';
}

/**
 * Removes every version of the hidden files from this checkout. Packs all the
 * other reachable objects into one new pack, then deletes the old packs and
 * loose objects. Returns how many versions were removed.
 */
export function hideFiles(checkout) {
  const dir = resolve(checkout);
  const objects = resolve(dir, git(dir, ['rev-parse', '--git-path', 'objects']).trim());
  // Objects borrowed from elsewhere, or a shared store, cannot be cleaned here.
  if (git(dir, ['rev-parse', '--git-dir']).trim() !== git(dir, ['rev-parse', '--git-common-dir']).trim()
    || existsSync(join(objects, 'info', 'alternates')))
    throw new Error('the checkout shares its git objects; use a plain clone');
  const left = readable(dir, hiddenBlobs(dir));
  if (left.length > 0) {
    const drop = new Set(left);
    const keep = git(dir, ['rev-list', '--objects', '--all', '--indexed-objects']).split('\n')
      .filter((l) => l && !drop.has(l.split(' ', 1)[0]));
    const id = git(dir, ['pack-objects', '--quiet', '--window=0', join(objects, 'pack', 'pack')],
      `${keep.join('\n')}\n`).trim();
    if (!existsSync(join(objects, 'pack', `pack-${id}.pack`))) throw new Error('the new pack was not written');
    const rm = (p) => rmSync(p, { recursive: true, force: true });
    for (const f of readdirSync(join(objects, 'pack')))
      if (!f.startsWith(`pack-${id}.`)) rm(join(objects, 'pack', f));
    for (const d of readdirSync(objects)) if (/^[0-9a-f]{2}$/.test(d)) rm(join(objects, d));
  }
  for (const p of HIDDEN_PATHS) rmSync(join(dir, p), { recursive: true, force: true });
  return left.length;
}
