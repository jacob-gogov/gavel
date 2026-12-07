import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  capturedFileContent,
  capturePatch,
  captureWorkingTree,
  filesWithoutAddedLines,
  getCaptureRepository,
  MAX_CAPTURE_BYTES,
  pathsWithoutContext,
  selectCapture,
  validateCapture,
} from './review-capture.js';

const setupEnv = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')),
);
const BASE = 'a'.repeat(40);
const twoHunks = [
  'diff --git a/file.txt b/file.txt',
  'index 1111111..2222222 100644',
  '--- a/file.txt',
  '+++ b/file.txt',
  '@@ -1,2 +1,2 @@',
  '-one',
  '+ONE',
  ' two',
  '@@ -20,2 +20,2 @@ function context',
  ' twenty',
  '-last',
  '+LAST',
  '\\ No newline at end of file',
  '',
].join('\n');

function capture(patch = twoHunks) {
  return capturePatch(patch, {
    source: 'worktree',
    repositoryRoot: '/tmp/capture-repo',
    baseCommit: BASE,
  });
}

describe('immutable review capture artifacts', () => {
  it('derives IDs and digest from the exact patch and retains raw selected hunks', () => {
    const original = capture();
    expect(original.patchDigest).toBe(createHash('sha256').update(twoHunks).digest('hex'));
    const file = original.files[0];
    expect(file?.hunks).toHaveLength(2);
    expect(file?.hunks[1]).toMatchObject({ oldStart: 20, oldLines: 2, newStart: 20, newLines: 2 });
    const selected = selectCapture(original, [file?.hunks[1]?.id ?? '']);
    expect(selected.patch).toBe(
      twoHunks.slice(0, twoHunks.indexOf('@@')) + twoHunks.slice(twoHunks.indexOf('@@ -20')),
    );
    expect(selected.patch).toContain('\\ No newline at end of file\n');
    expect(selected.patchDigest).not.toBe(original.patchDigest);
    expect(selectCapture(original, [])).toEqual(original);
    expect(selectCapture(original, [file?.id ?? ''])).toEqual(original);
  });

  it('rejects stale and invented IDs instead of broadening the selection', () => {
    const first = capture();
    const changed = capture(twoHunks.replace('+ONE', '+changed'));
    expect(() => selectCapture(changed, [first.files[0]?.id ?? ''])).toThrow('Unknown or stale');
    expect(() => selectCapture(first, ['not-an-id'])).toThrow('Unknown or stale');
  });

  it('keeps where a capture came from, and refuses a capture that does not say', () => {
    for (const source of ['worktree', 'revisions', 'patch'] as const)
      expect(validateCapture({ ...capture(), source }).source).toBe(source);
    const { source: _source, ...unsourced } = capture();
    expect(() => validateCapture(unsourced)).toThrow('source');
    expect(() => validateCapture({ ...capture(), source: 'stdin' })).toThrow('source');
  });

  it('validates persisted artifacts by recomputing the digest and catalogue', () => {
    const original = capture();
    expect(validateCapture(JSON.parse(JSON.stringify(original)))).toEqual(original);
    const reordered = {
      ...original,
      files: original.files.map((file) => ({ hunks: file.hunks, path: file.path, id: file.id })),
    };
    expect(validateCapture(reordered)).toEqual(original);
    expect(() =>
      validateCapture({
        ...original,
        files: original.files.map((file) => ({
          ...file,
          hunks: file.hunks.map((hunk) => ({ ...hunk, oldStart: hunk.oldStart + 1 })),
        })),
      }),
    ).toThrow('catalogue');
    expect(() =>
      validateCapture({ ...original, patch: original.patch.replace('+ONE', '+BAD') }),
    ).toThrow('digest');
    expect(() => validateCapture({ ...original, repositoryId: 'forged' })).toThrow('repository ID');
    expect(() =>
      validateCapture({ ...original, files: [{ ...original.files[0], id: 'forged' }] }),
    ).toThrow('catalogue');
    expect(() => validateCapture({ ...original, schemaVersion: 2 })).toThrow('schema');
    expect(() => capture('nonsense')).toThrow('Git or unified patch');
    expect(() => capture(twoHunks.replace('@@ -1,2 +1,2 @@', '@@ -1,10 +1,2 @@'))).toThrow();
    expect(() => capture('x'.repeat(MAX_CAPTURE_BYTES + 1))).toThrow('8 MiB');
  });

  it('keeps binary and mode-only changes only when their file IDs are selected', () => {
    const binary =
      'diff --git a/image.bin b/image.bin\nindex 123..456 100644\nGIT binary patch\nliteral 4\nLcmeZsU|;|M00aO5\n\nliteral 3\nKcmZQzU|?Vb2LJ>B\n\n';
    const mode = 'diff --git a/run b/run\nold mode 100644\nnew mode 100755\n';
    const original = capture(twoHunks + binary + mode);
    expect(original.files).toHaveLength(3);
    expect(original.files[1]?.hunks).toEqual([]);
    expect(selectCapture(original, [original.files[0]?.hunks[0]?.id ?? '']).patch).not.toContain(
      'image.bin',
    );
    expect(selectCapture(original, [original.files[1]?.id ?? '']).patch).toBe(binary);
    expect(selectCapture(original, [original.files[2]?.id ?? '']).patch).toBe(mode);
  });

  it.each([
    ['mode', 'old mode 100644\nnew mode 100755\n'],
    ['rename', 'similarity index 90%\nrename from a/file.txt\nrename to file.txt\n'],
    ['addition', 'new file mode 100644\n'],
    ['deletion', 'deleted file mode 100644\n'],
    ['submodule', 'index 111..222 160000\n'],
  ])('requires a whole-file ID for %s metadata alongside a hunk', (_name, metadata) => {
    const artifact = capture(twoHunks.replace('index 1111111..2222222 100644\n', metadata));
    expect(() => selectCapture(artifact, [artifact.files[0]?.hunks[0]?.id ?? ''])).toThrow(
      'select its file ID',
    );
    expect(selectCapture(artifact, [artifact.files[0]?.id ?? '']).patch).toBe(artifact.patch);
  });

  it('supports plain unified patches without mistaking hunk contents for file headers', () => {
    const plain =
      '--- file.txt\n+++ file.txt\n@@ -1 +1 @@\n--- content\n+++ content\n--- other.txt\n+++ other.txt\n@@ -1 +1 @@\n-old\n+new\n';
    const artifact = capture(plain);
    expect(artifact.files.map((file) => file.path)).toEqual(['file.txt', 'other.txt']);
    expect(selectCapture(artifact, [artifact.files[1]?.id ?? '']).patch).toBe(
      plain.slice(plain.indexOf('--- other')),
    );
  });

  it('selects each plain unified hunk without later hunks or files', () => {
    const first = twoHunks
      .replace(/^diff --git [^\n]*\nindex [^\n]*\n/, '')
      .replace('--- a/file.txt', '--- file.txt')
      .replace('+++ b/file.txt', '+++ file.txt');
    const other = '--- other.txt\n+++ other.txt\n@@ -1 +1 @@\n-before\n+after\n';
    const artifact = capture(first + other);
    const start = first.indexOf('@@');
    const second = first.indexOf('@@ -20');
    for (const [index, raw] of [
      [0, first.slice(start, second)],
      [1, first.slice(second)],
    ] as const) {
      const selected = selectCapture(artifact, [artifact.files[0]?.hunks[index]?.id ?? '']);
      expect(selected.patch).toBe(first.slice(0, start) + raw);
      expect(selected.files).toHaveLength(1);
      expect(selected.files[0]?.hunks).toHaveLength(1);
      expect(selected.patch).not.toContain('other.txt');
    }
  });

  it.each(['\r', '\u2028', '\u2029'])(
    'accepts non-LF separators inside hunk context and content (%j)',
    (separator) => {
      // Git's hunk headers and patch lines are delimited by LF, not JS line terminators.
      const contextual = capture(
        twoHunks.replace('function context', `function${separator}context`),
      );
      expect(contextual.files[0]?.hunks).toHaveLength(2);
      const patch = `diff --git a/file.txt b/file.txt\n--- a/file.txt\n+++ b/file.txt\n@@ -1 +1 @@\n-old\n+new${separator}diff --git a/phantom b/phantom\n`;
      const artifact = capture(patch);
      expect(artifact.files.map((file) => file.path)).toEqual(['file.txt']);
      expect(selectCapture(artifact, [artifact.files[0]?.id ?? '']).patch).toBe(patch);
    },
  );

  it('identifies non-UTF-8 quoted filenames instead of suggesting binary attributes', () => {
    // Git core.quotePath encodes a Latin-1 filename byte as an ASCII octal escape.
    const patch = 'diff --git "a/l\\351.txt" "b/l\\351.txt"\nold mode 100644\nnew mode 100755\n';
    expect(() => capture(patch)).toThrow('Patch path is not valid UTF-8');
  });

  it('preserves quoted Unicode, tabs, newlines, and literal a/ path prefixes in renames', () => {
    const patch =
      'diff --git "a/a/old\\tname.txt" "b/\\303\\251 new\\nname.txt"\nsimilarity index 100%\nrename from "a/old\\tname.txt"\nrename to "\\303\\251 new\\nname.txt"\n';
    const artifact = capture(patch);
    expect(artifact.files[0]).toMatchObject({
      path: 'é new\nname.txt',
      oldPath: 'a/old\tname.txt',
    });
    expect(selectCapture(artifact, [artifact.files[0]?.id ?? '']).patch).toBe(patch);
    const mode = capture(
      'diff --git a/dir b/part name b/dir b/part name\nold mode 100644\nnew mode 100755\n',
    );
    expect(mode.files[0]?.path).toBe('dir b/part name');
    const bomName = capture(
      'diff --git a/\uFEFFfile b/\uFEFFfile\nold mode 100644\nnew mode 100755\n',
    );
    expect(bomName.files[0]?.path).toBe('\uFEFFfile');
  });
});

describe('filesWithoutAddedLines', () => {
  it('names the files with a hunk that adds no lines, including plain unified patches', () => {
    const removeOnly = '--- a/gone.txt\n+++ b/gone.txt\n@@ -1,2 +1 @@\n keep\n-gone\n';
    const parsed = capture();
    expect(filesWithoutAddedLines(parsed)).toEqual([]);
    const plain = capture(`--- a/file.txt\n+++ b/file.txt\n@@ -1 +1 @@\n-one\n+ONE\n${removeOnly}`);
    expect(filesWithoutAddedLines(plain)).toEqual([plain.files[1]?.id]);
  });
});

describe('read-only working tree captures', () => {
  let root: string;
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      [
        '-c',
        'user.name=gavel',
        '-c',
        'user.email=gavel@example.com',
        '-c',
        'commit.gpgsign=false',
        ...args,
      ],
      { cwd: root, env: setupEnv, encoding: 'utf8' },
    );
  const commit = () => {
    git('add', '.');
    git('commit', '--quiet', '--no-verify', '-m', 'fixture');
  };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'gavel-capture-'));
    for (const key of Object.keys(process.env))
      if (key.startsWith('GIT_')) vi.stubEnv(key, undefined);
    git('init', '--quiet');
    git('config', 'advice.addEmbeddedRepo', 'false');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it('captures HEAD through staged and unstaged changes using include/exclude pathspecs', async () => {
    mkdirSync(join(root, 'src'));
    for (const name of ['keep.txt', 'skip.txt']) writeFileSync(join(root, 'src', name), 'old\n');
    writeFileSync(join(root, 'outside.txt'), 'old\n');
    commit();
    writeFileSync(join(root, 'src', 'keep.txt'), 'staged\n');
    git('add', 'src/keep.txt');
    writeFileSync(join(root, 'src', 'keep.txt'), 'working\n');
    writeFileSync(join(root, 'src', 'skip.txt'), 'excluded\n');
    writeFileSync(join(root, 'outside.txt'), 'outside\n');
    const indexBefore = readFileSync(join(root, '.git/index'));
    const artifact = await captureWorkingTree({
      cwd: root,
      pathspecs: ['src', ':(exclude)src/skip.txt'],
    });
    expect(artifact.files.map((file) => file.path)).toEqual(['src/keep.txt']);
    expect(artifact.patch).toContain('-old\n+working\n');
    expect(artifact.patch).not.toContain('staged');
    expect(readFileSync(join(root, '.git/index'))).toEqual(indexBefore);
    const fromSubdirectory = await captureWorkingTree({
      cwd: join(root, 'src'),
      pathspecs: ['keep.txt'],
    });
    expect(fromSubdirectory.patch).toBe(artifact.patch);
    expect(artifact.baseCommit).toBe(git('rev-parse', 'HEAD').trim());
  });

  it('honors GIT_CONFIG_GLOBAL, which selects a config file and not the repository', async () => {
    writeFileSync(join(root, 'file.txt'), 'a\nb\nc\nd\ne\n');
    commit();
    writeFileSync(join(root, 'file.txt'), 'a\nb\nC\nd\ne\n');
    const globalConfig = `${root}.gitconfig`;
    writeFileSync(globalConfig, '[diff]\n\tcontext = 0\n');
    vi.stubEnv('GIT_CONFIG_GLOBAL', globalConfig);
    try {
      const artifact = await captureWorkingTree({ cwd: root });
      expect(artifact.patch).toContain('@@ -3 +3 @@');
      expect(artifact.patch).not.toContain('\n b\n');
    } finally {
      rmSync(globalConfig);
    }
  });

  it('does not refresh unchanged file stats or run post-index-change hooks', async () => {
    writeFileSync(join(root, 'unchanged.txt'), 'same\n');
    writeFileSync(join(root, 'changed.txt'), 'old\n');
    commit();
    // Empty init templates omit hooks; inherited hooksPath may point elsewhere.
    rmSync(join(root, '.git/hooks'), { recursive: true, force: true });
    git('config', 'core.hooksPath', join(root, 'unused-hooks'));
    const marker = join(root, 'index-hook-ran');
    const hooks = join(root, '.git/hooks');
    mkdirSync(hooks, { recursive: true });
    git('config', 'core.hooksPath', hooks);
    const hook = join(hooks, 'post-index-change');
    writeFileSync(hook, `#!/bin/sh\ntouch '${marker}'\n`);
    chmodSync(hook, 0o755);
    const future = new Date(Date.now() + 5000);
    utimesSync(join(root, 'unchanged.txt'), future, future);
    writeFileSync(join(root, 'changed.txt'), 'new\n');
    const indexBefore = readFileSync(join(root, '.git/index'));
    // Ground truth: GIT_OPTIONAL_LOCKS=0 git -c diff.autoRefreshIndex=false diff HEAD --
    // reports only changed.txt and leaves the index (and its hooks) untouched.
    const reference = git('-c', 'diff.autoRefreshIndex=false', 'diff', 'HEAD', '--');
    expect(reference).toContain('+new\n');
    expect(reference).not.toContain('unchanged.txt');
    expect(readFileSync(join(root, '.git/index'))).toEqual(indexBefore);
    expect(readdirSync(root)).not.toContain('index-hook-ran');
    const artifact = await captureWorkingTree({ cwd: root });
    expect(artifact.files.map((file) => file.path)).toEqual(['changed.txt']);
    expect(readFileSync(join(root, '.git/index'))).toEqual(indexBefore);
    expect(readdirSync(root)).not.toContain('index-hook-ran');
  });

  it('adds only requested untracked files without changing shared or split index bytes', async () => {
    writeFileSync(join(root, '.gitignore'), 'ignored.txt\n');
    writeFileSync(join(root, 'tracked.txt'), 'old\n');
    commit();
    git('update-index', '--split-index');
    const names = readdirSync(join(root, '.git')).filter(
      (name) => name === 'index' || name.startsWith('sharedindex.'),
    );
    const before = names.map((name) => readFileSync(join(root, '.git', name)));
    writeFileSync(join(root, 'new é space\tline\nfile.txt'), 'untracked\n');
    writeFileSync(join(root, '-dash.txt'), 'dash\n');
    writeFileSync(join(root, 'ignored.txt'), 'ignored\n');
    writeFileSync(join(root, 'excluded.txt'), 'excluded\n');
    expect((await captureWorkingTree({ cwd: root })).patch).toBe('');
    const artifact = await captureWorkingTree({
      cwd: root,
      includeUntracked: true,
      pathspecs: ['*', ':(exclude)excluded.txt'],
    });
    expect(artifact.files.map((file) => file.path)).toEqual([
      '-dash.txt',
      'new é space\tline\nfile.txt',
    ]);
    expect(artifact.patch).toContain('new file mode 100644');
    expect(names.map((name) => readFileSync(join(root, '.git', name)))).toEqual(before);
    expect(
      readdirSync(join(root, '.git')).filter(
        (name) => name === 'index' || name.startsWith('sharedindex.'),
      ),
    ).toEqual(names);
    expect(git('ls-files', '--stage')).not.toContain('-dash');
  });

  it.skipIf(process.platform !== 'linux')(
    'reports invalid Git filename bytes without binary-file advice',
    async () => {
      const path = Buffer.concat([
        Buffer.from(`${root}/l`),
        Buffer.from([0xe9]),
        Buffer.from('.txt'),
      ]);
      writeFileSync(path, 'old\n');
      commit();
      writeFileSync(path, 'new\n');
      // Ground truth: Git emits the invalid filename byte as an ASCII octal escape.
      expect(git('-c', 'core.quotePath=true', 'diff', 'HEAD', '--')).toContain('l\\351.txt');
      await expect(captureWorkingTree({ cwd: root })).rejects.toThrow(
        'Git paths must contain valid UTF-8',
      );
    },
  );

  it.each(['\r', '\u2028', '\u2029'])(
    'captures real Git hunk contexts containing non-LF separators (%j)',
    async (separator) => {
      git('config', 'diff.context', '3');
      const original =
        [
          `Intro text${separator}continued`,
          ...Array.from({ length: 10 }, (_, index) => `${index}`),
        ].join('\n') + '\n';
      writeFileSync(join(root, 'context.txt'), original);
      commit();
      writeFileSync(join(root, 'context.txt'), original.replace('8\n', 'changed 8\n'));
      // Ground truth: git diff HEAD -- context.txt preserves this function context verbatim.
      const patch = git('diff', '--no-color', 'HEAD', '--', 'context.txt');
      expect(patch).toContain(`@@ Intro text${separator}continued`);
      const artifact = await captureWorkingTree({ cwd: root });
      expect(artifact.files[0]?.hunks).toHaveLength(1);
    },
  );

  it.each(['rename', 'copy'])(
    'captures a %s from a quoted path into an unquoted prefix-like directory',
    async (operation) => {
      const original = 'one\ntwo\nthree\n';
      writeFileSync(join(root, 'é.txt'), original);
      commit();
      mkdirSync(join(root, 'project b'));
      if (operation === 'rename') renameSync(join(root, 'é.txt'), join(root, 'project b/file.txt'));
      else {
        git('config', 'diff.renames', 'copies');
        writeFileSync(join(root, 'project b/file.txt'), original);
        writeFileSync(join(root, 'é.txt'), 'changed\ntwo\nthree\n');
      }
      git('add', '.');
      // Ground truth: git -c core.quotePath=true diff --binary --full-index HEAD --
      const patch = git(
        '-c',
        'core.quotePath=true',
        'diff',
        '--binary',
        '--full-index',
        'HEAD',
        '--',
      );
      expect(patch).toContain('"a/\\303\\251.txt" b/project b/file.txt');
      const artifact = await captureWorkingTree({ cwd: root });
      expect(artifact.files).toContainEqual(
        expect.objectContaining({
          path: 'project b/file.txt',
          oldPath: 'é.txt',
          hunks: [],
        }),
      );
    },
  );

  it('selects either separated working-tree hunk without including the other edit', async () => {
    git('config', 'diff.context', '3');
    git('config', 'diff.interHunkContext', '0');
    const original =
      Array.from({ length: 40 }, (_, index) => `line ${index + 1}`).join('\n') + '\n';
    writeFileSync(join(root, 'two.txt'), original);
    commit();
    const modified =
      'inserted first\ninserted second\n' + original.replace('line 35\n', 'changed 35\n');
    writeFileSync(join(root, 'two.txt'), modified);
    const artifact = await captureWorkingTree({ cwd: root });
    expect(artifact.files[0]?.hunks).toHaveLength(2);
    const indexBefore = readFileSync(join(root, '.git/index'));
    for (const [index, included, excluded] of [
      [0, '+inserted first', '+changed 35'],
      [1, '+changed 35', '+inserted first'],
    ] as const) {
      const selected = selectCapture(artifact, [artifact.files[0]?.hunks[index]?.id ?? '']);
      expect(selected.patch).toContain(included);
      expect(selected.patch).not.toContain(excluded);
      expect(selected.files[0]?.hunks).toHaveLength(1);
      writeFileSync(join(root, 'two.txt'), original);
      // Ground truth: each selected raw hunk independently passes git apply --check.
      execFileSync('git', ['apply', '--check', '-'], {
        cwd: root,
        env: setupEnv,
        input: selected.patch,
      });
      expect(readFileSync(join(root, '.git/index'))).toEqual(indexBefore);
      expect(readFileSync(join(root, 'two.txt'), 'utf8')).toBe(original);
    }
  });

  it('honors an alternate index without modifying either index', async () => {
    writeFileSync(join(root, 'file.txt'), 'baseline\n');
    commit();
    const indexPath = join(root, 'alternate-index');
    const env = { ...setupEnv, GIT_INDEX_FILE: indexPath };
    execFileSync('git', ['read-tree', 'HEAD'], { cwd: root, env });
    writeFileSync(join(root, 'file.txt'), 'staged alternative\n');
    execFileSync('git', ['add', 'file.txt'], { cwd: root, env });
    writeFileSync(join(root, 'file.txt'), 'working alternative\n');
    writeFileSync(join(root, 'alt-only.txt'), 'alternate index only\n');
    execFileSync('git', ['add', 'alt-only.txt'], { cwd: root, env });
    expect(git('ls-files')).not.toContain('alt-only.txt');
    vi.stubEnv('GIT_DIR', join(root, '.git'));
    vi.stubEnv('GIT_WORK_TREE', root);
    vi.stubEnv('GIT_INDEX_FILE', indexPath);
    const before = [readFileSync(indexPath), readFileSync(join(root, '.git/index'))];
    const artifact = await captureWorkingTree({ cwd: root });
    expect(artifact.patch).toContain('-baseline\n+working alternative\n');
    expect(artifact.files.map((file) => file.path)).toEqual(
      expect.arrayContaining(['alt-only.txt', 'file.txt']),
    );
    expect(artifact.files).toHaveLength(2);
    expect([readFileSync(indexPath), readFileSync(join(root, '.git/index'))]).toEqual(before);
  });

  it('anchors relative Git environment paths when untracked capture runs from a subdirectory', async () => {
    writeFileSync(join(root, 'tracked'), 'tracked\n');
    commit();
    mkdirSync(join(root, 'sub'));
    writeFileSync(join(root, 'sub', 'new.txt'), 'untracked\n');
    vi.stubEnv('GIT_DIR', '../.git');
    vi.stubEnv('GIT_WORK_TREE', '..');
    vi.stubEnv('GIT_INDEX_FILE', '../.git/index');
    const before = readFileSync(join(root, '.git/index'));
    const artifact = await captureWorkingTree({
      cwd: join(root, 'sub'),
      includeUntracked: true,
      pathspecs: ['new.txt'],
    });
    expect(artifact.files.map((file) => file.path)).toEqual(['sub/new.txt']);
    expect(readFileSync(join(root, '.git/index'))).toEqual(before);
  });

  it('captures untracked symlinks and empty files without reading symlink targets', async () => {
    writeFileSync(join(root, 'tracked'), 'tracked\n');
    commit();
    writeFileSync(join(root, 'empty.txt'), '');
    symlinkSync('/outside/capture/secret', join(root, 'link'));
    const artifact = await captureWorkingTree({ cwd: root, includeUntracked: true });
    expect(artifact.files.map((file) => file.path)).toEqual(['empty.txt', 'link']);
    expect(artifact.patch).toContain('new file mode 120000');
    expect(artifact.patch).toContain('+/outside/capture/secret');
    writeFileSync(join(root, '\uFEFFfile'), 'literal filename\n');
    const bomCapture = await captureWorkingTree({
      cwd: root,
      includeUntracked: true,
      pathspecs: ['\uFEFFfile'],
    });
    expect(bomCapture.files[0]?.path).toBe('\uFEFFfile');
  });

  it('resolves symlinked roots consistently and supports an unborn repository', async () => {
    const alias = `${root}-alias`;
    symlinkSync(root, alias, 'dir');
    try {
      const repository = await getCaptureRepository(alias);
      expect(repository.repositoryRoot).toBe(root);
      expect(repository.baseCommit).toBe('unborn');
      writeFileSync(join(root, 'new.txt'), 'initial\n');
      git('add', 'new.txt');
      const indexBefore = readFileSync(join(root, '.git/index'));
      const artifact = await captureWorkingTree({ cwd: alias });
      expect(artifact.repositoryId).toBe(repository.repositoryId);
      expect(artifact.files[0]?.path).toBe('new.txt');
      expect(readFileSync(join(root, '.git/index'))).toEqual(indexBefore);
    } finally {
      rmSync(alias);
    }
  });

  it('preserves binary blocks, mode-only changes, renames, and no-newline markers', async () => {
    writeFileSync(join(root, 'binary.bin'), Buffer.from([0, 1, 2, 3]));
    writeFileSync(join(root, 'run'), 'script\n');
    writeFileSync(join(root, 'old name.txt'), 'rename contents\n');
    writeFileSync(join(root, 'text.txt'), 'before');
    commit();
    writeFileSync(join(root, 'binary.bin'), Buffer.from([0, 5, 6, 7]));
    chmodSync(join(root, 'run'), 0o755);
    renameSync(join(root, 'old name.txt'), join(root, 'new name.txt'));
    git('add', 'old name.txt', 'new name.txt');
    writeFileSync(join(root, 'text.txt'), 'after');
    const artifact = await captureWorkingTree({ cwd: root });
    expect(artifact.patch).toContain('GIT binary patch');
    expect(artifact.patch).toContain('old mode 100644\nnew mode 100755');
    expect(artifact.files.find((file) => file.path === 'new name.txt')?.oldPath).toBe(
      'old name.txt',
    );
    expect(artifact.patch).toContain('\\ No newline at end of file');
    const selected = selectCapture(artifact, [
      artifact.files.find((file) => file.path === 'text.txt')?.hunks[0]?.id ?? '',
    ]);
    expect(selected.files.map((file) => file.path)).toEqual(['text.txt']);
  });

  it('recovers both sides of a binary file from literal hunks', async () => {
    const before = Buffer.from([0, 1, 2, 3]);
    const after = Buffer.from([0, 5, 6, 7, 8]);
    writeFileSync(join(root, 'image.webp'), before);
    commit();
    writeFileSync(join(root, 'image.webp'), after);
    const artifact = await captureWorkingTree({ cwd: root });
    expect(artifact.patch).toContain('\nliteral 5\n');
    expect(await capturedFileContent(artifact, 'image.webp', 'new')).toEqual(after);
    expect(await capturedFileContent(artifact, 'image.webp', 'old')).toEqual(before);
  });

  it('recovers the new side of a binary file from a delta hunk and a rename', async () => {
    const before = randomBytes(64 * 1024);
    const after = Buffer.from(before);
    randomBytes(16).copy(after, 30_000);
    writeFileSync(join(root, 'old.webm'), before);
    commit();
    git('mv', 'old.webm', 'new.webm');
    writeFileSync(join(root, 'new.webm'), after);
    const artifact = await captureWorkingTree({ cwd: root });
    expect(artifact.patch).toMatch(/\ndelta \d+\n/);
    expect(artifact.files[0]).toMatchObject({ path: 'new.webm', oldPath: 'old.webm' });
    expect(await capturedFileContent(artifact, 'new.webm', 'new')).toEqual(after);
    expect(await capturedFileContent(artifact, 'old.webm', 'old')).toEqual(before);
  });

  it('serves no bytes for a binary file that is only renamed or only changes mode', async () => {
    const bytes = Buffer.from([0, 1, 2, 3]);
    writeFileSync(join(root, 'before.webp'), bytes);
    writeFileSync(join(root, 'mode.png'), bytes);
    commit();
    git('mv', 'before.webp', 'after.webp');
    chmodSync(join(root, 'mode.png'), 0o755);
    const artifact = await captureWorkingTree({ cwd: root });
    // Ground truth: git diff --binary --full-index HEAD prints no index line or binary block here,
    // and a piped patch's capture records the local HEAD, not the patch's base.
    expect(artifact.patch).not.toContain('GIT binary patch');
    for (const [path, side] of [
      ['before.webp', 'old'],
      ['after.webp', 'new'],
      ['mode.png', 'old'],
      ['mode.png', 'new'],
    ] as const) {
      await expect(capturedFileContent(artifact, path, side)).rejects.toThrow(
        `${path} has no content in this review`,
      );
    }
  });

  it('rebuilds a delta against an old blob larger than the capture limit', async () => {
    const before = randomBytes(MAX_CAPTURE_BYTES + 1024 * 1024);
    const after = Buffer.from(before);
    after[4096] = (after[4096] ?? 0) ^ 0xff;
    writeFileSync(join(root, 'big.webm'), before);
    commit();
    writeFileSync(join(root, 'big.webm'), after);
    const artifact = await captureWorkingTree({ cwd: root });
    expect(artifact.patch).toMatch(/\ndelta \d+\n/);
    // toEqual compares 9 MiB byte by byte for most of a minute; Buffer.equals takes milliseconds.
    expect((await capturedFileContent(artifact, 'big.webm', 'new')).equals(after)).toBe(true);
    expect((await capturedFileContent(artifact, 'big.webm', 'old')).equals(before)).toBe(true);
  });

  it('has no old side for an added binary file', async () => {
    writeFileSync(join(root, 'text.txt'), 'before\n');
    commit();
    const added = Buffer.from([0, 9, 8, 7]);
    writeFileSync(join(root, 'added.webp'), added);
    writeFileSync(join(root, 'text.txt'), 'after\n');
    const artifact = await captureWorkingTree({ cwd: root, includeUntracked: true });
    expect(await capturedFileContent(artifact, 'added.webp', 'new')).toEqual(added);
    await expect(capturedFileContent(artifact, 'added.webp', 'old')).rejects.toThrow(
      'added.webp has no old version in this review',
    );
    expect((await capturedFileContent(artifact, 'text.txt', 'new')).toString()).toBe('after\n');
    await expect(capturedFileContent(artifact, 'missing.webp', 'new')).rejects.toThrow(
      'missing.webp is not in this review',
    );
  });

  it('reads both sides by blob ID for a binary file in a patch made without --binary', async () => {
    const before = Buffer.from([0, 1, 2, 3]);
    const after = Buffer.from([0, 1, 2, 4]);
    writeFileSync(join(root, 'still.webp'), before);
    writeFileSync(join(root, 'gone.webp'), before);
    commit();
    writeFileSync(join(root, 'still.webp'), after);
    rmSync(join(root, 'gone.webp'));
    commit();
    // Ground truth: the gavel skill's command for committed work, git diff --full-index
    // <sha>^ <sha>, writes "Binary files … differ" under an index line with both blob IDs.
    const patch = git('diff', '--full-index', 'HEAD^', 'HEAD');
    expect(patch).toContain('Binary files a/still.webp and b/still.webp differ');
    const piped = capturePatch(patch, {
      source: 'worktree',
      repositoryRoot: root,
      baseCommit: git('rev-parse', 'HEAD').trim(),
    });
    expect(await capturedFileContent(piped, 'still.webp', 'old')).toEqual(before);
    expect(await capturedFileContent(piped, 'still.webp', 'new')).toEqual(after);
    expect(await capturedFileContent(piped, 'gone.webp', 'old')).toEqual(before);
    await expect(capturedFileContent(piped, 'gone.webp', 'new')).rejects.toThrow(
      'gone.webp has no new version in this review',
    );
    const newBlob = git('rev-parse', 'HEAD:still.webp').trim();
    const unknown = capturePatch(patch.replace(newBlob, 'f'.repeat(40)), {
      source: 'worktree',
      repositoryRoot: root,
      baseCommit: git('rev-parse', 'HEAD').trim(),
    });
    await expect(capturedFileContent(unknown, 'still.webp', 'new')).rejects.toThrow();
  });

  it('rebuilds both sides of an edited text file from its old blob and its hunks', async () => {
    const numbered = (count: number) =>
      Array.from({ length: count }, (_, index) => `line ${index + 1}\n`);
    const before = numbered(40).join('');
    const lines = numbered(40);
    lines[2] = 'line three\r\n';
    lines.splice(19, 1);
    lines.splice(29, 0, 'inserted\n');
    const after = lines.join('').replace(/\n$/, '');
    // Keep the CR: a developer's core.autocrlf=input would strip it from the working tree's blob.
    git('config', 'core.autocrlf', 'false');
    writeFileSync(join(root, 'file.txt'), before);
    writeFileSync(join(root, 'old name.txt'), before);
    commit();
    writeFileSync(join(root, 'file.txt'), after);
    git('mv', 'old name.txt', 'new name.txt');
    writeFileSync(join(root, 'new name.txt'), `${before}appended\n`);
    const artifact = await captureWorkingTree({ cwd: root });
    // A later edit cannot reach the review: both sides come from the repository and the patch.
    writeFileSync(join(root, 'file.txt'), 'later\n');
    expect(artifact.patch).toContain('\\ No newline at end of file');
    expect(artifact.files.find((file) => file.path === 'file.txt')?.hunks).toHaveLength(4);
    expect((await capturedFileContent(artifact, 'file.txt', 'old')).toString()).toBe(before);
    expect((await capturedFileContent(artifact, 'file.txt', 'new')).toString()).toBe(after);
    expect((await capturedFileContent(artifact, 'old name.txt', 'old')).toString()).toBe(before);
    expect((await capturedFileContent(artifact, 'new name.txt', 'new')).toString()).toBe(
      `${before}appended\n`,
    );
    expect(await pathsWithoutContext(artifact)).toEqual([]);
  });

  it('rebuilds a file whose unchanged runs are longer than a call can spread', async () => {
    // Reported by the Codex reviewer: 150,000 unchanged lines overflowed result.push(...lines).
    const lines = Array.from({ length: 300_000 }, (_, index) => `${index}\n`);
    const before = lines.join('');
    lines[150_000] = 'changed\n';
    const after = lines.join('');
    writeFileSync(join(root, 'long.txt'), before);
    commit();
    writeFileSync(join(root, 'long.txt'), after);
    const artifact = await captureWorkingTree({ cwd: root });
    expect((await capturedFileContent(artifact, 'long.txt', 'new')).toString()).toBe(after);
  });

  it('has no context for a file whose selected hunks skip one that shifts later lines', async () => {
    const lines = Array.from({ length: 60 }, (_, index) => `line ${index + 1}\n`);
    writeFileSync(join(root, 'file.txt'), lines.join(''));
    commit();
    const edited = [...lines];
    edited[49] = 'line fifty\n';
    writeFileSync(join(root, 'file.txt'), edited.slice(5).join(''));
    const artifact = await captureWorkingTree({ cwd: root });
    const [deletion, edit] = artifact.files[0]?.hunks ?? [];
    // Ground truth: git diff HEAD numbers the edit @@ -47,7 +42,7 @@, counting the deletion.
    expect(edit).toMatchObject({ oldStart: 47, newStart: 42 });
    expect(await pathsWithoutContext(artifact)).toEqual([]);
    const editOnly = selectCapture(artifact, [edit?.id ?? '']);
    expect(await pathsWithoutContext(editOnly)).toEqual(['file.txt']);
    await expect(capturedFileContent(editOnly, 'file.txt', 'new')).rejects.toThrow(
      "file.txt's hunks do not match its old version in this review",
    );
    expect(await pathsWithoutContext(selectCapture(artifact, [deletion?.id ?? '']))).toEqual([]);
  });

  it('has no context for a file whose old blob is not in the repository', async () => {
    writeFileSync(join(root, 'file.txt'), 'one\ntwo\n');
    commit();
    writeFileSync(join(root, 'file.txt'), 'one\nTWO\n');
    const patch = git('diff', '--full-index', 'HEAD');
    const oldBlob = git('rev-parse', 'HEAD:file.txt').trim();
    // A PR's diff names its base's blobs, which a clone that has not fetched the base lacks.
    const foreign = capturePatch(patch.replace(oldBlob, 'f'.repeat(40)), {
      source: 'worktree',
      repositoryRoot: root,
      baseCommit: git('rev-parse', 'HEAD').trim(),
    });
    expect(await pathsWithoutContext(foreign)).toEqual(['file.txt']);
  });

  it('refuses a text file whose hunks do not match the old blob its index line names', async () => {
    writeFileSync(join(root, 'file.txt'), 'one\ntwo\nthree\n');
    commit();
    writeFileSync(join(root, 'file.txt'), 'one\nTWO\nthree\n');
    const patch = git('diff', '--full-index', 'HEAD');
    const tampered = capturePatch(patch.replace('\n one\n', '\n uno\n'), {
      source: 'worktree',
      repositoryRoot: root,
      baseCommit: git('rev-parse', 'HEAD').trim(),
    });
    await expect(capturedFileContent(tampered, 'file.txt', 'new')).rejects.toThrow(
      "file.txt's hunks do not match its old version in this review",
    );
  });

  it('has no context for a file in a plain unified patch, which names no old blob', async () => {
    const plain = capturePatch(
      ['--- a/file.txt', '+++ b/file.txt', '@@ -2 +2 @@', '-two', '+TWO', ''].join('\n'),
      { source: 'worktree', repositoryRoot: root, baseCommit: BASE },
    );
    // A plain unified patch keeps its b/ prefix, since nothing marks it as Git's.
    expect(await pathsWithoutContext(plain)).toEqual(['b/file.txt']);
    await expect(capturedFileContent(plain, 'b/file.txt', 'new')).rejects.toThrow(
      'b/file.txt has no old version in this review',
    );
  });

  it('retains prefixed blank context when diff.suppressBlankEmpty is enabled', async () => {
    writeFileSync(join(root, 'file.txt'), 'before\n\nold\n\nafter\n');
    commit();
    git('config', 'diff.suppressBlankEmpty', 'true');
    writeFileSync(join(root, 'file.txt'), 'before\n\nnew\n\nafter\n');
    const configuredPatch = git('diff', 'HEAD', '--', 'file.txt');
    expect(configuredPatch).toContain('\n\n-old\n+new\n\n');
    expect(() => capture(configuredPatch)).toThrow('Malformed patch hunk body');
    const artifact = await captureWorkingTree({ cwd: root });
    expect(artifact.patch).toContain('\n \n-old\n+new\n \n');
    expect(artifact.files[0]?.hunks).toHaveLength(1);
  });

  it('uses standard line indicators for tracked and untracked patches', async () => {
    writeFileSync(join(root, 'file.txt'), 'old words\n');
    commit();
    git('config', 'diff.outputIndicatorNew', '>');
    git('config', 'diff.outputIndicatorOld', '<');
    git('config', 'diff.outputIndicatorContext', '.');
    writeFileSync(join(root, 'file.txt'), 'new words\n');
    writeFileSync(join(root, 'new.txt'), 'new untracked words\n');
    const artifact = await captureWorkingTree({ cwd: root, includeUntracked: true });
    expect(artifact.patch).toContain('-old words\n+new words\n');
    expect(artifact.patch).toContain('+new untracked words\n');
    expect(artifact.files.map((file) => file.path)).toEqual(['file.txt', 'new.txt']);
  });

  it.each(['log', 'diff'])('uses a short gitlink patch when diff.submodule=%s', async (format) => {
    const module = join(root, 'module');
    mkdirSync(module);
    git('-C', module, 'init', '--quiet');
    writeFileSync(join(module, 'file.txt'), 'base\n');
    git('-C', module, 'add', '.');
    git('-C', module, 'commit', '--quiet', '--no-verify', '-m', 'module base');
    writeFileSync(
      join(root, '.gitmodules'),
      '[submodule "module"]\n\tpath = module\n\turl = ./module\n',
    );
    commit();
    const oldHead = git('-C', module, 'rev-parse', 'HEAD').trim();
    writeFileSync(join(module, 'file.txt'), 'changed\n');
    git('-C', module, 'add', '.');
    git('-C', module, 'commit', '--quiet', '--no-verify', '-m', 'module change');
    const newHead = git('-C', module, 'rev-parse', 'HEAD').trim();
    git('config', 'diff.submodule', format);
    const configuredPatch = git('diff', 'HEAD', '--', 'module');
    expect(configuredPatch).toMatch(/^Submodule module /);
    expect(() => capture(configuredPatch)).toThrow('Git or unified patch');
    const rootIndex = readFileSync(join(root, '.git/index'));
    const moduleIndex = readFileSync(join(module, '.git/index'));
    const artifact = await captureWorkingTree({ cwd: root, pathspecs: ['module'] });
    expect(artifact.files.map((file) => file.path)).toEqual(['module']);
    expect(artifact.patch).toContain(
      `-Subproject commit ${oldHead}\n+Subproject commit ${newHead}\n`,
    );
    expect(artifact.patch).toContain(' 160000\n');
    expect(readFileSync(join(root, '.git/index'))).toEqual(rootIndex);
    expect(readFileSync(join(module, '.git/index'))).toEqual(moduleIndex);
  });

  it('includes submodule pointer and dirty markers despite configured ignore rules', async () => {
    const module = join(root, 'module');
    mkdirSync(module);
    git('-C', module, 'init', '--quiet');
    writeFileSync(join(module, 'file.txt'), 'base\n');
    git('-C', module, 'add', '.');
    git('-C', module, 'commit', '--quiet', '--no-verify', '-m', 'module base');
    writeFileSync(
      join(root, '.gitmodules'),
      '[submodule "module"]\n\tpath = module\n\turl = ./module\n',
    );
    commit();
    git('config', 'diff.ignoreSubmodules', 'all');
    git('config', 'submodule.module.ignore', 'all');
    writeFileSync(join(module, 'file.txt'), 'changed contents that are not recursively captured\n');
    expect(git('diff', 'HEAD', '--', 'module')).toBe('');
    const dirty = await captureWorkingTree({ cwd: root, pathspecs: ['module'] });
    expect(dirty.patch).toMatch(/\+Subproject commit [a-f\d]{40}-dirty\n/);
    expect(dirty.patch).not.toContain('changed contents');
    git('-C', module, 'add', '.');
    git('-C', module, 'commit', '--quiet', '--no-verify', '-m', 'module update');
    const newHead = git('-C', module, 'rev-parse', 'HEAD').trim();
    const moved = await captureWorkingTree({ cwd: root, pathspecs: ['module'] });
    expect(moved.patch).toContain(`+Subproject commit ${newHead}\n`);
    writeFileSync(join(module, 'untracked.txt'), 'untracked child content\n');
    const untrackedDirty = await captureWorkingTree({ cwd: root, pathspecs: ['module'] });
    expect(untrackedDirty.patch).toContain(`+Subproject commit ${newHead}-dirty\n`);
    expect(untrackedDirty.patch).not.toContain('untracked child content');
  });

  it.each([false, true])(
    'disables nested submodule filters with root Git environment selectors=%s',
    async (selectors) => {
      const module = join(root, 'module');
      const nested = join(module, 'nested');
      mkdirSync(nested, { recursive: true });
      for (const directory of [nested, module]) {
        git('-C', directory, 'init', '--quiet');
        git('-C', directory, 'config', 'advice.addEmbeddedRepo', 'false');
        writeFileSync(join(directory, 'file.txt'), 'base\n');
        const filter = directory === nested ? 'nestedunsafe' : 'moduleunsafe';
        writeFileSync(join(directory, '.gitattributes'), `*.txt filter=${filter}\n`);
        if (directory === module)
          writeFileSync(
            join(directory, '.gitmodules'),
            '[submodule "nested"]\n\tpath = nested\n\turl = ./nested\n',
          );
        git('-C', directory, 'add', '.');
        git('-C', directory, 'commit', '--quiet', '--no-verify', '-m', 'module base');
      }
      writeFileSync(
        join(root, '.gitmodules'),
        '[submodule "module"]\n\tpath = module\n\turl = ./module\n',
      );
      commit();
      const indexes = [root, module, nested].map((directory) =>
        readFileSync(join(directory, '.git/index')),
      );
      for (const directory of [module, nested]) {
        const marker = join(directory, 'filter-ran');
        const filter = directory === nested ? 'nestedunsafe' : 'moduleunsafe';
        git('-C', directory, 'config', `filter.${filter}.clean`, `touch '${marker}'; cat`);
        const future = new Date(Date.now() + 5000);
        utimesSync(join(directory, 'file.txt'), future, future);
      }
      if (selectors) {
        vi.stubEnv('GIT_DIR', join(root, '.git'));
        vi.stubEnv('GIT_WORK_TREE', root);
        vi.stubEnv('GIT_INDEX_FILE', join(root, '.git/index'));
      }
      // Ground truth: git -c diff.autoRefreshIndex=false -c filter.moduleunsafe.clean=
      // -c filter.nestedunsafe.clean= diff --ignore-submodules=none HEAD -- module
      const reference = execFileSync(
        'git',
        [
          '-c',
          'diff.autoRefreshIndex=false',
          '-c',
          'filter.moduleunsafe.clean=',
          '-c',
          'filter.nestedunsafe.clean=',
          'diff',
          '--ignore-submodules=none',
          'HEAD',
          '--',
          'module',
        ],
        { cwd: root, env: { ...setupEnv, GIT_OPTIONAL_LOCKS: '0' }, encoding: 'utf8' },
      );
      expect(reference).toBe('');
      await expect(captureWorkingTree({ cwd: root, pathspecs: ['module'] })).rejects.toThrow(
        /module\/file\.txt.*moduleunsafe/,
      );
      for (const directory of [module, nested])
        expect(readdirSync(directory)).not.toContain('filter-ran');
      writeFileSync(join(nested, 'file.txt'), 'changed nested content\n');
      await expect(captureWorkingTree({ cwd: root, pathspecs: ['module'] })).rejects.toThrow(
        /module\/file\.txt.*moduleunsafe/,
      );
      expect(
        [root, module, nested].map((directory) => readFileSync(join(directory, '.git/index'))),
      ).toEqual(indexes);
      for (const directory of [module, nested])
        expect(readdirSync(directory)).not.toContain('filter-ran');
    },
  );

  it.each([false, true])(
    'rejects native filtered content before patch collection (large=%s), while allowing safe subsets and supplied patches',
    async (large) => {
      const marker = join(root, 'filter-ran');
      writeFileSync(join(root, '.gitattributes'), '*.txt filter=normalize\n');
      git('config', 'filter.normalize.clean', `touch '${marker}'; sed 's/.*/stored/'`);
      writeFileSync(join(root, 'asset.txt'), 'working\n');
      writeFileSync(join(root, 'code.ts'), 'old\n');
      commit();
      if (large)
        writeFileSync(join(root, 'asset.txt'), 'w'.repeat(MAX_CAPTURE_BYTES + 1024) + '\n');
      else {
        const future = new Date(Date.now() + 5000);
        utimesSync(join(root, 'asset.txt'), future, future);
      }
      // Ground truth: native Git executes the clean filter and sees the same stored blob.
      expect(git('-c', 'diff.autoRefreshIndex=false', 'diff', 'HEAD', '--', 'asset.txt')).toBe('');
      rmSync(marker, { force: true });
      const indexBefore = readFileSync(join(root, '.git/index'));
      await expect(captureWorkingTree({ cwd: root, pathspecs: ['asset.txt'] })).rejects.toThrow(
        /asset\.txt.*normalize/,
      );
      expect(readdirSync(root)).not.toContain('filter-ran');
      expect(readFileSync(join(root, '.git/index'))).toEqual(indexBefore);
      writeFileSync(join(root, 'code.ts'), 'new\n');
      const safe = await captureWorkingTree({ cwd: root, pathspecs: ['code.ts'] });
      expect(safe.files.map((file) => file.path)).toEqual(['code.ts']);
      expect(safe.patch).toContain('-old\n+new\n');
      const supplied = capturePatch(
        'diff --git a/asset.txt b/asset.txt\n--- a/asset.txt\n+++ b/asset.txt\n@@ -1 +1 @@\n-stored\n+next stored\n',
        { source: 'worktree', repositoryRoot: root, baseCommit: git('rev-parse', 'HEAD').trim() },
      );
      expect(supplied.files[0]?.path).toBe('asset.txt');
      expect(readdirSync(root)).not.toContain('filter-ran');
    },
  );

  it.each([false, true])(
    'rejects affected filtered paths in nested submodules with root selectors=%s',
    async (selectors) => {
      const module = join(root, 'module');
      const nested = join(module, 'nested');
      const marker = join(root, 'nested-filter-ran');
      mkdirSync(nested, { recursive: true });
      git('-C', nested, 'init', '--quiet');
      git(
        '-C',
        nested,
        'config',
        'filter.normalize.clean',
        `touch '${marker}'; sed 's/.*/stored/'`,
      );
      writeFileSync(join(nested, '.gitattributes'), '*.txt filter=normalize\n');
      writeFileSync(join(nested, 'file.txt'), 'working\n');
      git('-C', nested, 'add', '.');
      git('-C', nested, 'commit', '--quiet', '--no-verify', '-m', 'nested base');
      rmSync(marker, { force: true });
      git('-C', module, 'init', '--quiet');
      writeFileSync(
        join(module, '.gitmodules'),
        '[submodule "nested"]\n\tpath = nested\n\turl = ./nested\n',
      );
      git('-C', module, 'add', '.');
      git('-C', module, 'commit', '--quiet', '--no-verify', '-m', 'module base');
      writeFileSync(
        join(root, '.gitmodules'),
        '[submodule "module"]\n\tpath = module\n\turl = ./module\n',
      );
      writeFileSync(join(root, 'code.ts'), 'old\n');
      commit();
      const future = new Date(Date.now() + 5000);
      utimesSync(join(nested, 'file.txt'), future, future);
      // Ground truth: native Git's nested clean filter leaves this gitlink clean.
      expect(git('-c', 'diff.autoRefreshIndex=false', 'diff', 'HEAD', '--', 'module')).toBe('');
      const staleAgain = new Date(Date.now() + 10000);
      utimesSync(join(nested, 'file.txt'), staleAgain, staleAgain);
      rmSync(marker, { force: true });
      const indexes = [root, module, nested].map((directory) =>
        readFileSync(join(directory, '.git/index')),
      );
      if (selectors) {
        vi.stubEnv('GIT_DIR', join(root, '.git'));
        vi.stubEnv('GIT_WORK_TREE', root);
        vi.stubEnv('GIT_INDEX_FILE', join(root, '.git/index'));
      }
      await expect(captureWorkingTree({ cwd: root, pathspecs: ['module'] })).rejects.toThrow(
        /module\/nested\/file\.txt.*normalize/,
      );
      expect(readdirSync(root)).not.toContain('nested-filter-ran');
      expect(
        [root, module, nested].map((directory) => readFileSync(join(directory, '.git/index'))),
      ).toEqual(indexes);
      writeFileSync(join(root, 'code.ts'), 'new\n');
      const safe = await captureWorkingTree({ cwd: root, pathspecs: ['code.ts'] });
      expect(safe.files.map((file) => file.path)).toEqual(['code.ts']);
      expect(readdirSync(root)).not.toContain('nested-filter-ran');
    },
  );

  it('captures symlink targets without applying regular-file filter attributes', async () => {
    const marker = join(root, 'filter-ran');
    writeFileSync(join(root, '.gitattributes'), '*.txt filter=unsafe\n');
    git('config', 'filter.unsafe.clean', `touch '${marker}'; cat`);
    commit();
    symlinkSync('/outside/capture/target', join(root, 'link.txt'));
    git('add', 'link.txt');
    // Ground truth: Git stores/diffs a symlink target without invoking clean filters.
    const reference = git('-c', 'diff.autoRefreshIndex=false', 'diff', 'HEAD', '--', 'link.txt');
    expect(reference).toContain('new file mode 120000');
    expect(readdirSync(root)).not.toContain('filter-ran');
    const indexBefore = readFileSync(join(root, '.git/index'));
    const artifact = await captureWorkingTree({ cwd: root, pathspecs: ['link.txt'] });
    expect(artifact.patch).toContain('+/outside/capture/target');
    expect(readdirSync(root)).not.toContain('filter-ran');
    expect(readFileSync(join(root, '.git/index'))).toEqual(indexBefore);
  });

  it.each([false, true])(
    'limits submodule filter discovery to native pathspec selections with selectors=%s',
    async (selectors) => {
      const marker = join(root, 'healthy-filter-ran');
      for (const name of ['broken', 'healthy']) {
        const directory = join(root, name);
        mkdirSync(directory);
        git('-C', directory, 'init', '--quiet');
        writeFileSync(join(directory, 'file.txt'), 'base\n');
        writeFileSync(join(directory, '.gitattributes'), '*.txt filter=identity\n');
        git('-C', directory, 'add', '.');
        git('-C', directory, 'commit', '--quiet', '--no-verify', '-m', 'module base');
      }
      writeFileSync(
        join(root, '.gitmodules'),
        '[submodule "broken"]\n\tpath = broken\n\turl = ./broken\n[submodule "healthy"]\n\tpath = healthy\n\turl = ./healthy\n',
      );
      mkdirSync(join(root, 'sub'));
      writeFileSync(join(root, 'root.ts'), 'old\n');
      writeFileSync(join(root, 'sub/code.ts'), 'old\n');
      commit();
      git('-C', 'healthy', 'config', 'filter.identity.clean', `touch '${marker}'; cat`);
      renameSync(join(root, 'broken/.git'), join(root, 'saved-broken-git'));
      writeFileSync(join(root, 'broken/.git'), 'gitdir: missing-gitdir\n');
      writeFileSync(join(root, 'root.ts'), 'new\n');
      writeFileSync(join(root, 'sub/code.ts'), 'new\n');
      const cases = [
        { cwd: root, pathspecs: ['root.ts'] },
        { cwd: join(root, 'sub'), pathspecs: ['code.ts'] },
        { cwd: join(root, 'sub'), pathspecs: ['../root.ts'] },
        { cwd: join(root, 'sub'), pathspecs: [':/root.ts'] },
        { cwd: join(root, 'sub'), pathspecs: [':(top)root.ts'] },
        { cwd: join(root, 'sub'), pathspecs: [':'] },
        { cwd: join(root, 'sub'), pathspecs: [':(top,exclude)broken'], rejectsFilter: true },
        { cwd: join(root, 'sub'), pathspecs: [':!../broken'], rejectsFilter: true },
        { cwd: join(root, 'sub'), pathspecs: [':^../broken'], rejectsFilter: true },
        { cwd: join(root, 'sub'), pathspecs: [':/!broken'], rejectsFilter: true },
      ];
      for (const [index, selection] of cases.entries()) {
        const future = new Date(Date.now() + (index + 1) * 5000);
        utimesSync(join(root, 'healthy/file.txt'), future, future);
        // Ground truth: real Git owns matching and negative-only/top/cwd semantics.
        const reference = execFileSync(
          'git',
          [
            '-c',
            'diff.autoRefreshIndex=false',
            'diff',
            '--name-only',
            '--no-color',
            '--no-relative',
            '--ignore-submodules=none',
            'HEAD',
            '--',
            ...selection.pathspecs,
          ],
          { cwd: selection.cwd, env: { ...setupEnv, GIT_OPTIONAL_LOCKS: '0' }, encoding: 'utf8' },
        );
        const expected = reference.trim().split('\n').filter(Boolean).sort();
        expect(expected.length).toBeGreaterThan(0);
        rmSync(marker, { force: true });
        if (selectors) {
          const nestedCwd = selection.cwd !== root;
          vi.stubEnv('GIT_DIR', nestedCwd ? '../.git' : '.git');
          vi.stubEnv('GIT_WORK_TREE', nestedCwd ? '..' : '.');
          vi.stubEnv('GIT_INDEX_FILE', nestedCwd ? '../.git/index' : '.git/index');
        }
        const indexes = [
          readFileSync(join(root, '.git/index')),
          readFileSync(join(root, 'healthy/.git/index')),
        ];
        if (selection.rejectsFilter) {
          // Negative-only selection includes the stat-uncertain filtered healthy module.
          await expect(captureWorkingTree(selection)).rejects.toThrow(
            /healthy\/file\.txt.*identity/,
          );
        } else {
          const artifact = await captureWorkingTree(selection);
          expect(artifact.files.map((file) => file.path).sort()).toEqual(expected);
        }
        expect(readdirSync(root)).not.toContain('healthy-filter-ran');
        expect([
          readFileSync(join(root, '.git/index')),
          readFileSync(join(root, 'healthy/.git/index')),
        ]).toEqual(indexes);
      }
      vi.stubEnv('GIT_DIR', join(root, '.git'));
      vi.stubEnv('GIT_WORK_TREE', root);
      vi.stubEnv('GIT_INDEX_FILE', join(root, '.git/index'));
      // Git 2.56 reports a broken gitfile as "gitfile does not point to a valid
      // repository"; earlier versions say "not a git repository".
      const brokenRepository = /not a git repository|does not point to a valid repository/;
      await expect(captureWorkingTree({ cwd: root, pathspecs: ['broken'] })).rejects.toThrow(
        brokenRepository,
      );
      expect(() => git('diff', 'HEAD', '--', 'broken')).toThrow(brokenRepository);
    },
  );

  it.each(['untracked', 'typechange'])(
    'does not inspect filters in an undiscovered %s embedded repository',
    async (kind) => {
      const vendor = join(root, 'vendor');
      const inner = join(vendor, 'inner');
      const marker = join(root, 'embedded-filter-ran');
      writeFileSync(join(root, 'root.txt'), 'old\n');
      if (kind === 'typechange') writeFileSync(vendor, 'old blob\n');
      commit();
      if (kind === 'typechange') rmSync(vendor);
      mkdirSync(inner, { recursive: true });
      git('-C', inner, 'init', '--quiet');
      writeFileSync(join(inner, '.gitattributes'), '*.txt filter=innerunsafe\n');
      writeFileSync(join(inner, 'file.txt'), 'base\n');
      git('-C', inner, 'add', '.');
      git('-C', inner, 'commit', '--quiet', '--no-verify', '-m', 'inner base');
      git('-C', inner, 'config', 'filter.innerunsafe.clean', `touch '${marker}'; cat`);
      git('-C', vendor, 'init', '--quiet');
      git('-C', vendor, 'config', 'advice.addEmbeddedRepo', 'false');
      writeFileSync(
        join(vendor, '.gitmodules'),
        '[submodule "inner"]\n\tpath = inner\n\turl = ./inner\n',
      );
      git('-C', vendor, 'add', '.');
      git('-C', vendor, 'commit', '--quiet', '--no-verify', '-m', 'vendor base');
      const later = new Date(Date.now() + 5000);
      utimesSync(join(inner, 'file.txt'), later, later);
      writeFileSync(join(root, 'root.txt'), 'new\n');
      // Ground truth: the parent Git diff does not dirty-check repositories absent from its gitlink index.
      const reference = git(
        '-c',
        'diff.autoRefreshIndex=false',
        'diff',
        '--binary',
        '--full-index',
        '--no-color',
        '--no-ext-diff',
        '--no-textconv',
        '--submodule=short',
        '--ignore-submodules=none',
        '--src-prefix=a/',
        '--dst-prefix=b/',
        '--no-relative',
        'HEAD',
        '--',
      );
      expect(readdirSync(root)).not.toContain('embedded-filter-ran');
      const indexBefore = readFileSync(join(root, '.git/index'));
      if (kind === 'untracked')
        await expect(captureWorkingTree({ cwd: root, includeUntracked: true })).rejects.toThrow(
          'Cannot capture untracked directory: vendor/',
        );
      else expect((await captureWorkingTree({ cwd: root })).patch).toBe(reference);
      expect(readdirSync(root)).not.toContain('embedded-filter-ran');
      expect(readFileSync(join(root, '.git/index'))).toEqual(indexBefore);
    },
  );

  it.each([
    { selectors: false, offCwd: false },
    { selectors: true, offCwd: false },
    { selectors: false, offCwd: true },
    { selectors: true, offCwd: true },
  ])(
    'rejects filter-hidden dirty nested state: $selectors/$offCwd',
    async ({ selectors, offCwd }) => {
      const module = join(root, 'module');
      const nested = join(module, 'nested');
      const marker = join(root, 'hidden-filter-ran');
      mkdirSync(nested, { recursive: true });
      git('-C', nested, 'init', '--quiet');
      writeFileSync(join(nested, '.gitattributes'), '*.txt filter=upper\n');
      writeFileSync(join(nested, 'file.txt'), 'old\n');
      git('-C', nested, 'add', '.');
      git('-C', nested, 'commit', '--quiet', '--no-verify', '-m', 'nested base');
      git('-C', module, 'init', '--quiet');
      git('-C', module, 'config', 'advice.addEmbeddedRepo', 'false');
      writeFileSync(
        join(module, '.gitmodules'),
        '[submodule "nested"]\n\tpath = nested\n\turl = ./nested\n',
      );
      git('-C', module, 'add', '.');
      git('-C', module, 'commit', '--quiet', '--no-verify', '-m', 'module base');
      writeFileSync(
        join(root, '.gitmodules'),
        '[submodule "module"]\n\tpath = module\n\turl = ./module\n',
      );
      commit();
      git('-C', nested, 'config', 'filter.upper.clean', `touch '${marker}'; tr a-z A-Z`);
      const later = new Date(Date.now() + 5000);
      utimesSync(join(nested, 'file.txt'), later, later);
      mkdirSync(join(root, 'sub'));
      const cwd = offCwd ? join(root, 'sub') : root;
      const pathspecs = [offCwd ? '../module' : 'module'];
      // Ground truth: adding a transform after commit makes the raw-equal file natively dirty.
      const reference = execFileSync(
        'git',
        [
          '-c',
          'diff.autoRefreshIndex=false',
          'diff',
          '--no-color',
          '--ignore-submodules=none',
          'HEAD',
          '--',
          ...pathspecs,
        ],
        { cwd, env: { ...setupEnv, GIT_OPTIONAL_LOCKS: '0' }, encoding: 'utf8' },
      );
      expect(reference).toMatch(/\+Subproject commit [a-f\d]{40}-dirty\n/);
      rmSync(marker, { force: true });
      if (selectors) {
        vi.stubEnv('GIT_DIR', offCwd ? '../.git' : '.git');
        vi.stubEnv('GIT_WORK_TREE', offCwd ? '..' : '.');
        vi.stubEnv('GIT_INDEX_FILE', offCwd ? '../.git/index' : '.git/index');
      }
      const indexes = [root, module, nested].map((directory) =>
        readFileSync(join(directory, '.git/index')),
      );
      await expect(captureWorkingTree({ cwd, pathspecs })).rejects.toThrow(
        /module\/nested\/file\.txt.*upper/,
      );
      expect(readdirSync(root)).not.toContain('hidden-filter-ran');
      expect(readFileSync(join(nested, 'file.txt'), 'utf8')).toBe('old\n');
      expect(
        [root, module, nested].map((directory) => readFileSync(join(directory, '.git/index'))),
      ).toEqual(indexes);
    },
  );

  it.each([
    { pathspecs: [] },
    { pathspecs: [':!s.txt'] },
    { pathspecs: [':/root-untracked.txt'] },
    { pathspecs: [':(top)root.txt', ':(top)root-untracked.txt'] },
  ])('includes native off-cwd untracked selection $pathspecs', async ({ pathspecs }) => {
    mkdirSync(join(root, 'sub'));
    writeFileSync(join(root, 'root.txt'), 'old\n');
    writeFileSync(join(root, 'sub/s.txt'), 'old\n');
    commit();
    writeFileSync(join(root, 'root.txt'), 'new\n');
    writeFileSync(join(root, 'sub/s.txt'), 'new\n');
    writeFileSync(join(root, 'root-untracked.txt'), 'untracked\n');
    writeFileSync(join(root, 'sub/sub-untracked.txt'), 'untracked\n');
    const cwd = join(root, 'sub');
    // Ground truth: porcelain -z reports root-relative tracked and untracked names under these pathspecs.
    const reference = execFileSync(
      'git',
      ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--', ...pathspecs],
      { cwd, env: { ...setupEnv, GIT_OPTIONAL_LOCKS: '0' }, encoding: 'utf8' },
    );
    const expected = reference
      .split('\0')
      .filter(Boolean)
      .map((entry) => entry.slice(3))
      .sort();
    const indexBefore = readFileSync(join(root, '.git/index'));
    const artifact = await captureWorkingTree({ cwd, pathspecs, includeUntracked: true });
    expect(artifact.files.map((file) => file.path).sort()).toEqual(expected);
    expect(readFileSync(join(root, 'root-untracked.txt'), 'utf8')).toBe('untracked\n');
    expect(readFileSync(join(root, '.git/index'))).toEqual(indexBefore);
  });

  it('keeps large submodule preflight metadata outside the patch byte limit', async () => {
    const module = join(root, 'module');
    mkdirSync(module);
    git('-C', module, 'init', '--quiet');
    const oldBlob = git('-C', module, 'hash-object', '-w', '--stdin').trim();
    const newBlob = execFileSync('git', ['hash-object', '-w', '--stdin'], {
      cwd: module,
      env: setupEnv,
      input: 'new\n',
      encoding: 'utf8',
    }).trim();
    const paths = Array.from(
      { length: 22000 },
      (_, index) => `${'p'.repeat(200)}/${'f'.repeat(200)}${String(index).padStart(5, '0')}`,
    );
    const names = paths.join('\n') + '\n';
    expect(Buffer.byteLength(names)).toBeGreaterThan(MAX_CAPTURE_BYTES);
    const setIndex = (blob: string) => {
      execFileSync('git', ['update-index', '--index-info'], {
        cwd: module,
        env: setupEnv,
        input: paths.map((path) => `100644 ${blob}\t${path}\n`).join(''),
      });
      execFileSync('git', ['update-index', '--skip-worktree', '--stdin'], {
        cwd: module,
        env: setupEnv,
        input: names,
      });
    };
    setIndex(oldBlob);
    git('-C', module, 'commit', '--quiet', '--no-verify', '-m', 'indexed module base');
    writeFileSync(
      join(root, '.gitmodules'),
      '[submodule "module"]\n\tpath = module\n\turl = ./module\n',
    );
    commit();
    setIndex(newBlob);
    const marker = join(root, 'unused-filter-ran');
    git('-C', module, 'config', 'filter.unused.clean', `touch '${marker}'; cat`);
    // Ground truth: native Git reduces all staged module changes to one small dirty gitlink patch.
    const reference = git(
      '-c',
      'diff.autoRefreshIndex=false',
      'diff',
      '--binary',
      '--full-index',
      '--ignore-submodules=none',
      'HEAD',
      '--',
      'module',
    );
    expect(Buffer.byteLength(reference)).toBeLessThan(1024);
    expect(reference).toContain('-dirty');
    const indexDigest = () =>
      createHash('sha256')
        .update(readFileSync(join(module, '.git/index')))
        .digest('hex');
    const before = indexDigest();
    const artifact = await captureWorkingTree({ cwd: root, pathspecs: ['module'] });
    expect(artifact.files.map((file) => file.path)).toEqual(['module']);
    expect(artifact.patch).toContain('-dirty');
    expect(indexDigest()).toBe(before);
    expect(readdirSync(root)).not.toContain('unused-filter-ran');
  });

  it('captures a small selection when unrelated index metadata exceeds the patch limit', async () => {
    writeFileSync(join(root, 'target.txt'), 'old\n');
    commit();
    const blob = git('hash-object', '-w', '--stdin').trim();
    const entries = Array.from(
      { length: 22000 },
      (_, index) =>
        `100644 ${blob}\t${'p'.repeat(200)}/${'f'.repeat(200)}${String(index).padStart(5, '0')}\n`,
    ).join('');
    expect(Buffer.byteLength(entries)).toBeGreaterThan(MAX_CAPTURE_BYTES);
    execFileSync('git', ['update-index', '--index-info'], {
      cwd: root,
      env: setupEnv,
      input: entries,
    });
    writeFileSync(join(root, 'target.txt'), 'new\n');
    const indexDigest = () =>
      createHash('sha256')
        .update(readFileSync(join(root, '.git/index')))
        .digest('hex');
    const indexBefore = indexDigest();
    // Ground truth: git -c diff.autoRefreshIndex=false diff HEAD -- target.txt
    const reference = git('-c', 'diff.autoRefreshIndex=false', 'diff', 'HEAD', '--', 'target.txt');
    expect(Buffer.byteLength(reference)).toBeLessThan(1024);
    expect(indexDigest()).toBe(indexBefore);
    const artifact = await captureWorkingTree({ cwd: root, pathspecs: ['target.txt'] });
    expect(artifact.files.map((file) => file.path)).toEqual(['target.txt']);
    expect(artifact.patch).toContain('-old\n+new\n');
    const complete = await captureWorkingTree({ cwd: root });
    expect(complete.files.map((file) => file.path)).toEqual(['target.txt']);
    expect(indexDigest()).toBe(indexBefore);
  });

  it('disables filter names containing equals without changing tracked files', async () => {
    writeFileSync(join(root, '.gitattributes'), '*.txt filter=odd=name\n');
    writeFileSync(join(root, 'file.txt'), 'old\n');
    writeFileSync(join(root, 'sentinel'), 'untouched\n');
    commit();
    const sentinel = join(root, 'sentinel');
    git('config', 'filter.odd=name.clean', `printf overwritten > '${sentinel}'; cat`);
    writeFileSync(join(root, 'file.txt'), 'new\n');
    writeFileSync(join(root, 'new.txt'), 'untracked\n');
    const indexBefore = readFileSync(join(root, '.git/index'));
    // Ground truth: GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0='filter.odd=name.clean'
    // GIT_CONFIG_VALUE_0= git -c diff.autoRefreshIndex=false diff HEAD -- file.txt
    const reference = execFileSync(
      'git',
      ['-c', 'diff.autoRefreshIndex=false', 'diff', 'HEAD', '--', 'file.txt'],
      {
        cwd: root,
        env: {
          ...setupEnv,
          GIT_CONFIG_COUNT: '1',
          GIT_CONFIG_KEY_0: 'filter.odd=name.clean',
          GIT_CONFIG_VALUE_0: '',
        },
        encoding: 'utf8',
      },
    );
    expect(reference).toContain('-old\n+new\n');
    expect(readFileSync(sentinel, 'utf8')).toBe('untouched\n');
    await expect(captureWorkingTree({ cwd: root, pathspecs: ['file.txt'] })).rejects.toThrow(
      /file\.txt.*odd=name/,
    );
    await expect(
      captureWorkingTree({
        cwd: root,
        pathspecs: ['new.txt'],
        includeUntracked: true,
      }),
    ).rejects.toThrow(/new\.txt.*odd=name/);
    expect(readFileSync(sentinel, 'utf8')).toBe('untouched\n');
    expect(readFileSync(join(root, '.git/index'))).toEqual(indexBefore);
  });

  it('does not execute repository diff, clean-filter, or filesystem-monitor commands', async () => {
    writeFileSync(join(root, 'file.txt'), 'old\n');
    writeFileSync(join(root, '.gitattributes'), '*.txt filter=unsafe diff=unsafe\n');
    commit();
    const marker = join(root, 'external-command-ran');
    const external = join(root, 'external.sh');
    writeFileSync(external, `#!/bin/sh\ntouch '${marker}'\ncat\n`);
    chmodSync(external, 0o755);
    git('config', 'diff.external', external);
    git('config', 'diff.unsafe.command', external);
    git('config', 'diff.unsafe.textconv', external);
    git('config', 'filter.unsafe.clean', external);
    git('config', 'filter.unsafe.process', external);
    git('config', 'filter.unsafe.required', 'true');
    git('config', 'core.fsmonitor', external);
    writeFileSync(join(root, 'file.txt'), 'new\n');
    await expect(captureWorkingTree({ cwd: root })).rejects.toThrow(/file\.txt.*unsafe/);
    expect(readdirSync(root)).not.toContain('external-command-ran');
  });
});
