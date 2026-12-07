import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import { promisify } from 'node:util';

import type { CaptureSource, CapturedFile, CapturedHunk, ReviewCapture } from '../types/review.js';

const CAPTURE_SOURCES: CaptureSource[] = ['worktree', 'revisions', 'patch'];

import { applyGitDelta, forwardBinaryHunk, MAX_REVIEW_BLOB_BYTES } from './binary-patch.js';
import {
  CONFIG_FILE_ENVIRONMENT,
  PATCH_HEADER_OPTIONS,
  QUOTE_PATH_CONFIG,
  REPOSITORY_ENVIRONMENT,
} from './git-client.js';

export const MAX_CAPTURE_BYTES = 8 * 1024 * 1024;

const execFileAsync = promisify(execFile);
const GIT_OPTIONS = [
  '-c',
  QUOTE_PATH_CONFIG,
  '-c',
  'core.fsmonitor=false',
  '-c',
  'diff.suppressBlankEmpty=false',
  '-c',
  'diff.autoRefreshIndex=false',
];
const DIFF_OPTIONS = [
  '--patch',
  '--binary',
  '--full-index',
  '--no-color',
  '--no-ext-diff',
  '--no-textconv',
  ...PATCH_HEADER_OPTIONS,
  '--ignore-submodules=none',
  '--word-diff=none',
  '--output-indicator-new=+',
  '--output-indicator-old=-',
  '--output-indicator-context= ',
  '--no-relative',
  '--line-prefix=',
];

interface CaptureRepository {
  repositoryRoot: string;
  repositoryId: string;
  baseCommit: string;
}

interface PatchLine {
  text: string;
  start: number;
  end: number;
}

interface RawHunk {
  raw: string;
  metadata: Omit<CapturedHunk, 'id'>;
}

interface RawFile {
  raw: string;
  header: string;
  path: string;
  oldPath?: string;
  hunks: RawHunk[];
  partialSafe: boolean;
}

export function digest(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function repositoryId(repositoryRoot: string): string {
  return digest(repositoryRoot);
}

export function gitEnvironment(cwd: string): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {
    ...Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) =>
          !key.startsWith('GIT_') ||
          REPOSITORY_ENVIRONMENT.includes(key) ||
          CONFIG_FILE_ENVIRONMENT.includes(key),
      ),
    ),
    GIT_OPTIONAL_LOCKS: '0',
  };
  for (const key of REPOSITORY_ENVIRONMENT) {
    const value = environment[key];
    if (value) environment[key] = resolve(cwd, value);
  }
  return environment;
}

async function runGit(
  cwd: string,
  args: string[],
  acceptedCodes: number[] = [],
  environment = gitEnvironment(cwd),
  input?: string,
): Promise<{ output: Buffer; code: number }> {
  try {
    const command = execFileAsync('git', [...GIT_OPTIONS, ...args], {
      cwd,
      env: environment,
      encoding: 'buffer',
      maxBuffer: MAX_CAPTURE_BYTES + 1,
    });
    command.child.stdin?.end(input);
    const result = await command;
    return { output: result.stdout, code: 0 };
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error) {
      if (typeof error.code === 'number' && acceptedCodes.includes(error.code)) {
        const output =
          'stdout' in error && Buffer.isBuffer(error.stdout) ? error.stdout : Buffer.alloc(0);
        return { output, code: error.code };
      }
      if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
        throw new Error('Review capture exceeds the 8 MiB limit');
      }
    }
    throw error;
  }
}

function decodeOutput(output: Buffer, kind: 'patch' | 'path' = 'patch'): string {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(output);
  } catch {
    if (kind === 'path')
      throw new Error(
        'Git paths must contain valid UTF-8; rename non-UTF-8 paths before capturing them',
      );
    throw new Error(
      'Review patches must contain valid UTF-8; mark non-text files as binary in Git attributes',
    );
  }
}

/** Resolve the actual worktree without refreshing or writing its index. */
export async function getCaptureRepository(cwd = process.cwd()): Promise<CaptureRepository> {
  const rootOutput = await runGit(cwd, ['rev-parse', '--show-toplevel']);
  const repositoryRoot = await realpath(decodeOutput(rootOutput.output, 'path').replace(/\n$/, ''));
  const head = await runGit(cwd, ['rev-parse', '--verify', 'HEAD^{commit}'], [128]);
  let baseCommit = decodeOutput(head.output).trim();
  if (head.code !== 0) {
    const symbolicHead = await runGit(cwd, ['symbolic-ref', '--quiet', 'HEAD']);
    const ref = decodeOutput(symbolicHead.output).trim();
    const existingRef = await runGit(cwd, ['show-ref', '--verify', '--quiet', ref], [1]);
    if (existingRef.code === 0) throw new Error('HEAD does not resolve to a commit');
    baseCommit = 'unborn';
  }
  return { repositoryRoot, repositoryId: repositoryId(repositoryRoot), baseCommit };
}

/** The Git directory a repository's worktrees share, as an absolute path. */
export async function getGitCommonDirectory(cwd: string): Promise<string> {
  // Git prints the path relative to cwd; --path-format=absolute needs Git 2.31.
  const { output } = await runGit(cwd, ['rev-parse', '--git-common-dir']);
  return resolve(cwd, decodeOutput(output, 'path').replace(/\n$/, ''));
}

function patchLines(patch: string): PatchLine[] {
  const lines: PatchLine[] = [];
  let start = 0;
  while (start < patch.length) {
    const newline = patch.indexOf('\n', start);
    const end = newline === -1 ? patch.length : newline + 1;
    lines.push({ text: patch.slice(start, newline === -1 ? end : newline), start, end });
    start = end;
  }
  return lines;
}

function decodePath(raw: string, stripPrefix: boolean): string | undefined {
  let value = raw.split('\t')[0] ?? '';
  if (value.startsWith('"')) {
    if (!value.endsWith('"')) throw new Error('Malformed quoted patch path');
    value = value.slice(1, -1);
    const parts: Buffer[] = [];
    const escapes: Record<string, string> = {
      a: '\x07',
      b: '\b',
      f: '\f',
      n: '\n',
      r: '\r',
      t: '\t',
      v: '\v',
      '\\': '\\',
      '"': '"',
    };
    for (let i = 0; i < value.length;) {
      if (value[i] !== '\\') {
        const character = String.fromCodePoint(value.codePointAt(i) ?? 0);
        parts.push(Buffer.from(character));
        i += character.length;
        continue;
      }
      i++;
      const octal = value.slice(i).match(/^[0-7]{1,3}/)?.[0];
      if (octal) {
        parts.push(Buffer.from([parseInt(octal, 8)]));
        i += octal.length;
      } else {
        const escaped = value[i];
        if (!escaped || escapes[escaped] === undefined)
          throw new Error('Malformed quoted patch path');
        parts.push(Buffer.from(escapes[escaped]));
        i++;
      }
    }
    try {
      value = decodeOutput(Buffer.concat(parts), 'path');
    } catch {
      throw new Error(`Patch path is not valid UTF-8: ${raw}`);
    }
  }
  if (value === '/dev/null') return undefined;
  if (stripPrefix && /^[abciw]\//.test(value)) value = value.slice(2);
  if (!value || value.includes('\0')) throw new Error('Invalid patch path');
  return value;
}

function gitHeaderPaths(header: string): { oldPath?: string; path?: string } {
  const raw = header.slice('diff --git '.length);
  const candidates: { oldPath?: string; path?: string }[] = [];
  const leadingQuoted = raw.startsWith('"');
  let closingQuote = -1;
  let quoted = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i++) {
    const character = raw[i];
    if (escaped) {
      escaped = false;
    } else if (character === '\\' && quoted) {
      escaped = true;
    } else if (character === '"') {
      quoted = !quoted;
      if (leadingQuoted && !quoted && closingQuote === -1) closingQuote = i;
    } else if (
      character === ' ' &&
      !quoted &&
      (!leadingQuoted || i === closingQuote + 1) &&
      /^(?:"?[abciw]\/)/.test(raw.slice(i + 1))
    ) {
      candidates.push({
        oldPath: decodePath(raw.slice(0, i), true),
        path: decodePath(raw.slice(i + 1), true),
      });
    }
  }
  const samePath = candidates.find((candidate) => candidate.path === candidate.oldPath);
  return samePath ?? (candidates.length === 1 ? (candidates[0] ?? {}) : {});
}

function parseHunk(
  patch: string,
  lines: PatchLine[],
  start: number,
): { hunk: RawHunk; next: number } {
  const first = lines[start];
  const match = first?.text.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
  if (!first || !match) throw new Error('Unsupported or malformed patch hunk');
  const metadata = {
    oldStart: Number(match[1]),
    oldLines: Number(match[2] ?? 1),
    newStart: Number(match[3]),
    newLines: Number(match[4] ?? 1),
  };
  if (!Object.values(metadata).every(Number.isSafeInteger))
    throw new Error('Invalid patch hunk range');
  let oldRemaining = metadata.oldLines;
  let newRemaining = metadata.newLines;
  let next = start + 1;
  let changes = 0;
  while (oldRemaining > 0 || newRemaining > 0) {
    const line = lines[next]?.text;
    if (line === undefined) throw new Error('Truncated patch hunk');
    if (line.startsWith(' ')) {
      oldRemaining--;
      newRemaining--;
    } else if (line.startsWith('-')) {
      oldRemaining--;
      changes++;
    } else if (line.startsWith('+')) {
      newRemaining--;
      changes++;
    } else {
      throw new Error('Malformed patch hunk body');
    }
    if (oldRemaining < 0 || newRemaining < 0)
      throw new Error('Patch hunk range does not match its contents');
    next++;
    if (lines[next]?.text === '\\ No newline at end of file') next++;
  }
  if (changes === 0) throw new Error('Patch hunk contains no changes');
  const end = lines[next - 1]?.end ?? first.end;
  return { hunk: { raw: patch.slice(first.start, end), metadata }, next };
}

function parseGitFile(patch: string): RawFile {
  const lines = patchLines(patch);
  const first = lines[0];
  if (!first?.text.startsWith('diff --git ')) throw new Error('Unsupported patch format');
  const paths = gitHeaderPaths(first.text);
  let oldPath = paths.oldPath;
  let path = paths.path;
  let oldMarker: string | undefined;
  let newMarker: string | undefined;
  let cursor = 1;
  let partialSafe = true;
  let binary = false;
  for (; cursor < lines.length; cursor++) {
    const line = lines[cursor]?.text ?? '';
    if (line.startsWith('@@')) break;
    if (line === 'GIT binary patch' || line.startsWith('Binary files ')) {
      binary = true;
      partialSafe = false;
      break;
    }
    if (line.startsWith('--- ')) {
      oldMarker = line.slice(4);
      oldPath = decodePath(oldMarker, true);
    } else if (line.startsWith('+++ ')) {
      newMarker = line.slice(4);
      path = decodePath(newMarker, true);
    } else if (line.startsWith('rename from ') || line.startsWith('copy from ')) {
      oldPath = decodePath(line.slice(line.startsWith('rename') ? 12 : 10), false);
      partialSafe = false;
    } else if (line.startsWith('rename to ') || line.startsWith('copy to ')) {
      path = decodePath(line.slice(line.startsWith('rename') ? 10 : 8), false);
      partialSafe = false;
    } else if (/^(?:old mode|new mode|new file mode|deleted file mode) \d+$/.test(line)) {
      partialSafe = false;
    } else if (/^index [\da-f]+\.\.[\da-f]+(?: \d+)?$/i.test(line)) {
      if (line.endsWith(' 160000')) partialSafe = false;
    } else if (!/^(?:dis)?similarity index \d+%$/.test(line)) {
      throw new Error(`Unsupported patch header: ${line.slice(0, 80)}`);
    }
  }
  path ??= oldPath;
  if (!path) throw new Error('Cannot determine patch file path');
  if (oldMarker === '/dev/null' || newMarker === '/dev/null') partialSafe = false;
  if (oldPath && oldPath !== path) partialSafe = false;
  const headerEnd = lines[cursor]?.start ?? patch.length;
  const hunks: RawHunk[] = [];
  if (!binary) {
    while (cursor < lines.length) {
      const parsed = parseHunk(patch, lines, cursor);
      hunks.push(parsed.hunk);
      cursor = parsed.next;
    }
  }
  return {
    raw: patch,
    header: patch.slice(0, headerEnd),
    path,
    oldPath: oldPath !== path ? oldPath : undefined,
    hunks,
    partialSafe,
  };
}

export function parsePatch(patch: string): RawFile[] {
  if (Buffer.byteLength(patch, 'utf8') > MAX_CAPTURE_BYTES)
    throw new Error('Review capture exceeds the 8 MiB limit');
  if (Buffer.from(patch).toString('utf8') !== patch)
    throw new Error('Review patches must contain valid UTF-8');
  if (patch === '') return [];
  if (patch.startsWith('diff --git ')) {
    // Only LF separates Git records; JS multiline anchors also match CR and Unicode separators.
    const starts = [...patch.matchAll(/(?<=^|\n)diff --git /g)].map((match) => match.index);
    return starts.map((start, index) =>
      parseGitFile(patch.slice(start, starts[index + 1] ?? patch.length)),
    );
  }
  // Plain unified patches have no Git metadata. Match the viewer's CRLF transport
  // handling only in parsed records; offsets/raw slices retain the original bytes.
  // Consume hunk lengths before headers, since removed content may start with ---.
  const lines = patchLines(patch).map((line) =>
    line.text.endsWith('\r') ? { ...line, text: line.text.slice(0, -1) } : line,
  );
  const files: RawFile[] = [];
  let cursor = 0;
  while (cursor < lines.length) {
    const first = lines[cursor];
    const second = lines[cursor + 1];
    if (!first?.text.startsWith('--- ') || !second?.text.startsWith('+++ '))
      throw new Error('Capture requires a Git or unified patch');
    const oldPath = decodePath(first.text.slice(4), false);
    const newPath = decodePath(second.text.slice(4), false);
    const path = newPath ?? oldPath;
    if (!path) throw new Error('Cannot determine patch file path');
    cursor += 2;
    const hunks: RawHunk[] = [];
    while (lines[cursor]?.text.startsWith('@@')) {
      const parsed = parseHunk(patch, lines, cursor);
      hunks.push(parsed.hunk);
      cursor = parsed.next;
    }
    if (hunks.length === 0) throw new Error('Unified patch file contains no hunks');
    files.push({
      raw: patch.slice(first.start, lines[cursor]?.start ?? patch.length),
      header: patch.slice(first.start, second.end),
      path,
      oldPath: oldPath !== path ? oldPath : undefined,
      hunks,
      partialSafe: oldPath === newPath && oldPath !== undefined,
    });
  }
  return files;
}

/** Build an immutable catalogue from the exact patch, without running Git. */
export function capturePatch(
  patch: string,
  context: {
    repositoryRoot: string;
    baseCommit: string;
    targetCommit?: string;
    source: CaptureSource;
  },
): ReviewCapture {
  if (typeof patch !== 'string') throw new Error('Capture patch must be a string');
  if (!CAPTURE_SOURCES.includes(context.source))
    throw new Error('Capture source must be worktree, revisions, or patch');
  if (typeof context.repositoryRoot !== 'string' || !isAbsolute(context.repositoryRoot))
    throw new Error('Capture repository root must be an absolute path');
  if (!/^(?:[a-f\d]{40}|[a-f\d]{64}|unborn)$/i.test(context.baseCommit))
    throw new Error('Capture base must be a full commit hash or unborn');
  if (
    context.targetCommit !== undefined &&
    !/^(?:[a-f\d]{40}|[a-f\d]{64})$/i.test(context.targetCommit)
  )
    throw new Error('Capture target must be a full commit hash');
  const repositoryRoot = resolve(context.repositoryRoot);
  const patchDigest = digest(patch);
  const rawFiles = parsePatch(patch);
  return {
    schemaVersion: 1,
    source: context.source,
    repositoryRoot,
    repositoryId: repositoryId(repositoryRoot),
    baseCommit: context.baseCommit,
    ...(context.targetCommit !== undefined ? { targetCommit: context.targetCommit } : {}),
    patch,
    patchDigest,
    files: rawFiles.map((file, fileIndex) => ({
      id: `${patchDigest}:f${fileIndex + 1}`,
      path: file.path,
      oldPath: file.oldPath,
      hunks: file.hunks.map((hunk, hunkIndex) => ({
        id: `${patchDigest}:f${fileIndex + 1}:h${hunkIndex + 1}`,
        ...hunk.metadata,
      })),
    })),
  };
}

/** The patch section of `path` in `capture`, or undefined when the capture does not change it. */
export function capturedFileSection(capture: ReviewCapture, path: string): string | undefined {
  return parsePatch(capture.patch).find((file) => file.path === path)?.raw;
}

/**
 * `capture` with the section of `path` replaced by its section in `fresh`, a capture of that one
 * file from the same base. A file `fresh` no longer changes drops out of the capture.
 */
export function replaceCapturedFile(
  capture: ReviewCapture,
  path: string,
  fresh: ReviewCapture,
): ReviewCapture {
  const replacement = capturedFileSection(fresh, path);
  const sections = parsePatch(capture.patch).flatMap((file) =>
    file.path !== path ? [file.raw] : replacement === undefined ? [] : [replacement],
  );
  return capturePatch(sections.join(''), capture);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function catalogueMatches(value: unknown, files: CapturedFile[]): boolean {
  if (!Array.isArray(value) || value.length !== files.length) return false;
  return files.every((expected, index) => {
    const file: unknown = value[index];
    if (
      !isRecord(file) ||
      file.id !== expected.id ||
      file.path !== expected.path ||
      file.oldPath !== expected.oldPath ||
      !Array.isArray(file.hunks) ||
      file.hunks.length !== expected.hunks.length
    )
      return false;
    const hunks: unknown[] = file.hunks;
    return expected.hunks.every((hunk, hunkIndex) => {
      const actual: unknown = hunks[hunkIndex];
      return (
        isRecord(actual) &&
        actual.id === hunk.id &&
        actual.oldStart === hunk.oldStart &&
        actual.oldLines === hunk.oldLines &&
        actual.newStart === hunk.newStart &&
        actual.newLines === hunk.newLines
      );
    });
  });
}

/** Validate persisted JSON by deriving every identity and range from its patch. */
export function validateCapture(value: unknown): ReviewCapture {
  if (
    typeof value !== 'object' ||
    value === null ||
    !('schemaVersion' in value) ||
    value.schemaVersion !== 1
  )
    throw new Error('Unsupported review capture schema');
  if (
    !('patch' in value) ||
    typeof value.patch !== 'string' ||
    !('repositoryRoot' in value) ||
    typeof value.repositoryRoot !== 'string' ||
    !('baseCommit' in value) ||
    typeof value.baseCommit !== 'string'
  )
    throw new Error('Malformed review capture');
  const targetCommit = 'targetCommit' in value ? value.targetCommit : undefined;
  if (targetCommit !== undefined && typeof targetCommit !== 'string')
    throw new Error('Malformed review capture');
  const source = 'source' in value ? value.source : undefined;
  if (!CAPTURE_SOURCES.includes(source as CaptureSource))
    throw new Error('Review capture source must be worktree, revisions, or patch');
  const capture = capturePatch(value.patch, {
    source: source as CaptureSource,
    repositoryRoot: value.repositoryRoot,
    baseCommit: value.baseCommit,
    ...(targetCommit !== undefined ? { targetCommit } : {}),
  });
  if (!('patchDigest' in value) || value.patchDigest !== capture.patchDigest)
    throw new Error('Review capture patch digest does not match its patch');
  if (!('repositoryId' in value) || value.repositoryId !== capture.repositoryId)
    throw new Error('Review capture repository ID does not match its root');
  if (!('files' in value) || !catalogueMatches(value.files, capture.files))
    throw new Error('Review capture catalogue does not match its patch');
  return capture;
}

async function readBlob(repositoryRoot: string, object: string): Promise<Buffer> {
  const { stdout } = await execFileAsync('git', [...GIT_OPTIONS, 'cat-file', 'blob', object], {
    cwd: repositoryRoot,
    env: gitEnvironment(repositoryRoot),
    encoding: 'buffer',
    maxBuffer: MAX_REVIEW_BLOB_BYTES,
  });
  return stdout;
}

/** The old and new blob IDs a Git patch's `index` line names, if it has one. */
function indexBlobIds(raw: RawFile): { old: string; new: string } | undefined {
  const match = raw.header.match(/^index ([\da-f]+)\.\.([\da-f]+)/m);
  return match?.[1] && match[2] ? { old: match[1], new: match[2] } : undefined;
}

const isMissingBlob = (blob: string | undefined) => blob === undefined || /^0+$/.test(blob);

/** `text`'s lines, each with its `\n`, except a last line that has none. */
function linesWithEnds(text: string): string[] {
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

/** The 0-based line index a hunk side starts at; a side with no lines names the line before. */
const hunkPosition = (start: number, lines: number) => (lines === 0 ? start : start - 1);

/**
 * Whether each hunk's new-side position follows from its old-side position and the hunks
 * before it. It does not when a selection dropped an earlier hunk that added or removed
 * lines, or when Git hid a change (`--ignore-blank-lines`), so applying the hunks to the old
 * version would not reproduce the numbering the review shows.
 */
function hunksLineUp(hunks: RawHunk[]): boolean {
  let shift = 0;
  return hunks.every(({ metadata }) => {
    const linesUp =
      hunkPosition(metadata.newStart, metadata.newLines) ===
      hunkPosition(metadata.oldStart, metadata.oldLines) + shift;
    shift += metadata.newLines - metadata.oldLines;
    return linesUp;
  });
}

/**
 * `old` with `hunks` applied. Every context and removed line must equal the old line it
 * stands for, so a capture whose `index` line names a different blob is refused.
 */
function applyTextHunks(path: string, old: string, hunks: RawHunk[]): string {
  const oldLines = linesWithEnds(old);
  const result: string[] = [];
  let cursor = 0;
  const mismatch = () => new Error(`${path}'s hunks do not match its old version in this review`);
  // A loop, not push(...lines): a long unchanged run would exceed the engine's argument limit.
  const copyOldLines = (end: number) => {
    for (; cursor < end; cursor++) result.push(oldLines[cursor] ?? '');
  };
  if (!hunksLineUp(hunks)) throw mismatch();
  for (const hunk of hunks) {
    const start = hunkPosition(hunk.metadata.oldStart, hunk.metadata.oldLines);
    if (start < cursor || start > oldLines.length) throw mismatch();
    copyOldLines(start);
    const body = hunk.raw.split('\n').slice(1);
    body.forEach((line, index) => {
      if (line === '' || line.startsWith('\\')) return;
      const text = `${line.slice(1)}${body[index + 1]?.startsWith('\\') ? '' : '\n'}`;
      if (line.startsWith('+')) {
        result.push(text);
        return;
      }
      if (oldLines[cursor] !== text) throw mismatch();
      cursor++;
      if (line.startsWith(' ')) result.push(text);
    });
  }
  copyOldLines(oldLines.length);
  return result.join('');
}

/**
 * The bytes one side of a captured file held, read from the repository and the capture's
 * patch, so it is the captured version even if the working tree has changed since. The old
 * side is the blob the patch's `index` line names. The new side of a text file is that blob
 * with the file's hunks applied; of a binary file, it comes from the `GIT binary patch` block.
 * A patch made without `--binary`, such as a piped `git diff --full-index <sha>^ <sha>`,
 * has only `Binary files … differ`, so both sides are the blobs its `index` line names.
 * A plain unified patch names no blobs, and a file that is only renamed, copied or changes mode
 * has no content in the patch; the capture's base commit is the local HEAD for a piped patch,
 * so neither is read from there. `path` is the file's path on that side.
 */
export async function capturedFileContent(
  capture: ReviewCapture,
  path: string,
  side: 'old' | 'new',
): Promise<Buffer> {
  const index = capture.files.findIndex(
    (file) => (side === 'old' ? (file.oldPath ?? file.path) : file.path) === path,
  );
  const raw = parsePatch(capture.patch)[index];
  if (!raw) throw new Error(`${path} is not in this review`);
  const body = raw.raw.slice(raw.header.length);
  const blobIds = indexBlobIds(raw);
  const readVersion = async (version: 'old' | 'new'): Promise<Buffer> => {
    const blob = blobIds?.[version];
    if (blob === undefined || isMissingBlob(blob))
      throw new Error(`${path} has no ${version} version in this review`);
    return readBlob(capture.repositoryRoot, blob);
  };
  if (body.startsWith('Binary files ')) return readVersion(side);
  const lines = body.split('\n');
  const binary = lines[0] === 'GIT binary patch';
  if (!binary && raw.hunks.length === 0) throw new Error(`${path} has no content in this review`);
  if (side === 'old') return readVersion('old');
  if (binary) {
    const forward = forwardBinaryHunk(lines.slice(1));
    return forward.kind === 'literal'
      ? forward.data
      : applyGitDelta(await readVersion('old'), forward.data);
  }
  if (blobIds && isMissingBlob(blobIds.new))
    throw new Error(`${path} has no new version in this review`);
  const old = blobIds && isMissingBlob(blobIds.old) ? '' : (await readVersion('old')).toString();
  return Buffer.from(applyTextHunks(path, old, raw.hunks));
}

/** The blobs among `blobs` that the repository does not have. */
async function missingBlobs(repositoryRoot: string, blobs: string[]): Promise<Set<string>> {
  if (blobs.length === 0) return new Set();
  const request = execFileAsync(
    'git',
    [...GIT_OPTIONS, 'cat-file', '--batch-check=%(objectname)'],
    { cwd: repositoryRoot, env: gitEnvironment(repositoryRoot), encoding: 'utf8' },
  );
  request.child.stdin?.end(`${blobs.join('\n')}\n`);
  // One line per request, in order: the full ID, or the request followed by "missing".
  const answers = (await request).stdout.split('\n');
  return new Set(blobs.filter((_blob, index) => !/^[\da-f]+$/.test(answers[index] ?? '')));
}

/**
 * Paths of the files whose lines outside their hunks cannot be rebuilt: the patch has no
 * `index` line (a plain unified patch), the repository lacks the old blob it names (a PR's
 * base that was never fetched), or the hunks' numbering does not follow from applying them.
 */
export async function pathsWithoutContext(capture: ReviewCapture): Promise<string[]> {
  const rawFiles = parsePatch(capture.patch);
  const oldBlobs = rawFiles.flatMap((raw) => {
    const blob = indexBlobIds(raw)?.old;
    return blob === undefined || isMissingBlob(blob) ? [] : [blob];
  });
  const missing = await missingBlobs(capture.repositoryRoot, oldBlobs);
  return capture.files
    .filter((_file, index) => {
      const raw = rawFiles[index];
      const blobIds = raw && indexBlobIds(raw);
      return !raw || !blobIds || missing.has(blobIds.old) || !hunksLineUp(raw.hunks);
    })
    .map((file) => file.path);
}

/** IDs of the files with a hunk that adds no lines, such as a hunk that only deletes lines. */
export function filesWithoutAddedLines(capture: ReviewCapture): string[] {
  const rawFiles = parsePatch(capture.patch);
  return capture.files
    .filter((_file, index) =>
      rawFiles[index]?.hunks.some(
        (hunk) =>
          !hunk.raw
            .split('\n')
            .slice(1)
            .some((line) => line.startsWith('+')),
      ),
    )
    .map((file) => file.id);
}

/** Select only explicit immutable IDs; file-only changes require a file ID. */
export function selectCapture(value: ReviewCapture, ids: string[]): ReviewCapture {
  const capture = validateCapture(value);
  if (!Array.isArray(ids) || ids.some((id) => typeof id !== 'string'))
    throw new Error('Capture selection IDs must be strings');
  if (ids.length === 0) return capture;
  const selected = new Set(ids);
  const known = new Set(
    capture.files.flatMap((file) => [file.id, ...file.hunks.map((hunk) => hunk.id)]),
  );
  for (const id of selected) {
    if (!known.has(id)) throw new Error(`Unknown or stale capture selection ID: ${id}`);
  }
  const rawFiles = parsePatch(capture.patch);
  const sections: string[] = [];
  capture.files.forEach((file, index) => {
    const raw = rawFiles[index];
    if (!raw) throw new Error('Review capture catalogue is incomplete');
    if (selected.has(file.id)) {
      sections.push(raw.raw);
      return;
    }
    const hunks = raw.hunks.filter((_hunk, hunkIndex) =>
      selected.has(file.hunks[hunkIndex]?.id ?? ''),
    );
    if (hunks.length === 0) return;
    if (!raw.partialSafe)
      throw new Error(
        `Cannot select individual hunks for ${file.path}: select its file ID to include binary, mode, rename, addition, deletion, or submodule changes`,
      );
    sections.push(raw.header + hunks.map((hunk) => hunk.raw).join(''));
  });
  return capturePatch(sections.join(''), capture);
}

/** Stream NUL-delimited metadata independently of the captured-patch size limit. */
async function gitRecords(
  cwd: string,
  args: string[],
  environment: NodeJS.ProcessEnv,
  consume: (record: Buffer) => void,
  input?: string,
): Promise<void> {
  return new Promise<void>((accept, reject) => {
    const child = spawn('git', [...GIT_OPTIONS, ...args], {
      cwd,
      env: environment,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let parts: Buffer[] = [];
    let bytes = 0;
    let stderr = Buffer.alloc(0);
    child.stdout.on('data', (chunk: Buffer) => {
      try {
        let start = 0;
        while (start < chunk.length) {
          const nul = chunk.indexOf(0, start);
          const part = chunk.subarray(start, nul === -1 ? chunk.length : nul);
          bytes += part.length;
          if (bytes > MAX_CAPTURE_BYTES)
            throw new Error('Git metadata record exceeds the 8 MiB limit');
          if (part.length > 0) parts.push(part);
          if (nul !== -1) {
            consume(Buffer.concat(parts));
            parts = [];
            bytes = 0;
          }
          start = nul === -1 ? chunk.length : nul + 1;
        }
      } catch (error) {
        child.kill();
        reject(error);
      }
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = Buffer.concat([stderr, chunk.subarray(0, Math.max(0, 65536 - stderr.length))]);
    });
    child.stdin.on('error', reject);
    child.stdout.on('error', reject);
    child.stderr.on('error', reject);
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) reject(new Error(`Cannot read Git metadata: ${stderr.toString('utf8')}`));
      else if (bytes !== 0) reject(new Error('Truncated Git metadata'));
      else accept();
    });
    child.stdin.end(input);
  });
}

async function gitPaths(
  cwd: string,
  args: string[],
  environment: NodeJS.ProcessEnv,
): Promise<string[]> {
  const paths: string[] = [];
  await gitRecords(cwd, args, environment, (record) => {
    if (record.length > 0) paths.push(decodeOutput(record, 'path'));
  });
  return paths;
}

async function gitlinkPaths(
  cwd: string,
  environment: NodeJS.ProcessEnv,
  pathspecs: string[] = [],
): Promise<string[]> {
  const paths = new Set<string>();
  await gitRecords(
    cwd,
    ['ls-files', '--stage', '--full-name', '-z', '--', ...pathspecs],
    environment,
    (record) => {
      if (record.subarray(0, 7).toString('ascii') !== '160000 ') return;
      const tab = record.indexOf(9);
      if (tab !== -1) paths.add(decodeOutput(record.subarray(tab + 1), 'path'));
    },
  );
  return [...paths];
}

/** Match diff's whole-tree default; ls-files otherwise scopes negative-only queries to cwd. */
function discoveryPathspecs(pathspecs: string[]): string[] {
  const hasPositive = pathspecs.some((pathspec) => {
    if (pathspec.startsWith(':(')) {
      const magic = pathspec.slice(2, pathspec.indexOf(')')).split(',');
      return !magic.includes('exclude');
    }
    if (!pathspec.startsWith(':')) return true;
    let shortMagic = '';
    for (const character of pathspec.slice(1)) {
      if (!'/!^'.includes(character)) break;
      shortMagic += character;
    }
    return !shortMagic.includes('!') && !shortMagic.includes('^');
  });
  // Git still performs all matching. The explicit top-level universe only fixes
  // the commands' different defaults; positive and lone-colon pathspecs stay as supplied.
  return hasPositive ? pathspecs : [':/', ...pathspecs];
}

interface CaptureFilterEnvironment {
  environment: NodeJS.ProcessEnv;
  filtersByRepository: Map<string, Set<string>>;
  submodulesByRepository: Map<string, string[]>;
}

/** Include filters used by Git's recursive submodule dirtiness checks. */
async function disabledFilterEnvironment(
  repositoryRoot: string,
  environment: NodeJS.ProcessEnv,
  selection: { cwd: string; pathspecs: string[] },
): Promise<CaptureFilterEnvironment> {
  const filtersByRepository = new Map<string, Set<string>>();
  const submodulesByRepository = new Map<string, string[]>();
  const keys = new Set<string>();
  const visited = new Set<string>();
  const submoduleEnvironment = { ...environment };
  // Root selectors must not redirect queries intended for a nested repository.
  for (const key of REPOSITORY_ENVIRONMENT) delete submoduleEnvironment[key];
  async function collect(
    cwd: string,
    env: NodeJS.ProcessEnv,
    discoveryCwd = cwd,
    pathspecs: string[] = [],
  ): Promise<void> {
    const canonicalRoot = await realpath(cwd);
    if (visited.has(canonicalRoot)) return;
    visited.add(canonicalRoot);
    const filters = await runGit(
      cwd,
      [
        'config',
        '--null',
        '--name-only',
        '--get-regexp',
        '^filter\\..*\\.(clean|process|smudge|required)$',
      ],
      [1],
      env,
    );
    const drivers = new Set<string>();
    for (const key of decodeOutput(filters.output).split('\0').filter(Boolean)) {
      keys.add(key);
      if (/\.(?:clean|process|required)$/.test(key))
        drivers.add(key.slice('filter.'.length, key.lastIndexOf('.')));
    }
    filtersByRepository.set(canonicalRoot, drivers);
    const submodules: string[] = [];
    for (const path of await gitlinkPaths(discoveryCwd, env, pathspecs)) {
      const submodule = resolve(cwd, path);
      try {
        if (!(await lstat(submodule)).isDirectory()) continue;
        await lstat(resolve(submodule, '.git'));
      } catch (error) {
        if (
          typeof error === 'object' &&
          error !== null &&
          'code' in error &&
          (error.code === 'ENOENT' || error.code === 'ENOTDIR')
        )
          continue;
        throw error;
      }
      submodules.push(path);
      await collect(submodule, submoduleEnvironment);
    }
    submodulesByRepository.set(canonicalRoot, submodules);
  }
  await collect(
    repositoryRoot,
    environment,
    selection.cwd,
    discoveryPathspecs(selection.pathspecs),
  );
  const filteredEnvironment: NodeJS.ProcessEnv = {
    ...environment,
    GIT_CONFIG_COUNT: String(keys.size),
  };
  [...keys].forEach((key, index) => {
    // Keys and values stay separate: valid filter names may themselves contain '='.
    filteredEnvironment[`GIT_CONFIG_KEY_${index}`] = key;
    filteredEnvironment[`GIT_CONFIG_VALUE_${index}`] = key.endsWith('.required') ? 'false' : '';
  });
  return { environment: filteredEnvironment, filtersByRepository, submodulesByRepository };
}

const NATIVE_PATH_OPTIONS = [
  '--name-only',
  '-z',
  '--no-color',
  '--no-ext-diff',
  '--no-textconv',
  '--ignore-submodules=none',
  '--no-relative',
  '--no-renames',
  '--diff-filter=d',
];

/** Reject transformations we cannot reproduce without executing configured commands. */
async function assertNativeFilterSupport(
  cwd: string,
  paths: string[],
  filters: CaptureFilterEnvironment,
  environment: NodeJS.ProcessEnv,
  prefix = '',
): Promise<void> {
  const canonicalRoot = await realpath(cwd);
  const drivers = filters.filtersByRepository.get(canonicalRoot);
  if (drivers && drivers.size > 0 && paths.length > 0) {
    const candidates: { path: string; driver: string }[] = [];
    let field = 0;
    let path = '';
    await gitRecords(
      cwd,
      ['check-attr', '-z', '--stdin', 'filter'],
      environment,
      (record) => {
        if (field === 0) path = decodeOutput(record, 'path');
        else if (field === 2) {
          const driver = decodeOutput(record);
          if (drivers.has(driver)) candidates.push({ path, driver });
        }
        field = (field + 1) % 3;
      },
      paths.map((path) => `${path}\0`).join(''),
    );
    if (field !== 0) throw new Error('Malformed Git attribute metadata');
    for (const candidate of candidates) {
      try {
        if (!(await lstat(resolve(cwd, candidate.path))).isFile()) continue;
      } catch (error) {
        if (
          typeof error === 'object' &&
          error !== null &&
          'code' in error &&
          (error.code === 'ENOENT' || error.code === 'ENOTDIR')
        )
          continue;
        throw error;
      }
      throw new Error(
        `Cannot natively capture selected path ${prefix}${candidate.path}: configured filter ${candidate.driver} requires command execution. Use narrower pathspecs or supply an explicitly generated patch instead`,
      );
    }
  }
  const nestedEnvironment = { ...environment };
  for (const key of REPOSITORY_ENVIRONMENT) delete nestedEnvironment[key];
  // Visit exactly the selection-pruned graph discovered from index gitlinks.
  // Filter-disabled parent dirtiness can hide a natively dirty selected module.
  for (const path of filters.submodulesByRepository.get(canonicalRoot) ?? []) {
    const submodule = resolve(cwd, path);
    const nestedDrivers = filters.filtersByRepository.get(await realpath(submodule));
    const changed =
      nestedDrivers && nestedDrivers.size > 0
        ? await gitPaths(
            submodule,
            ['diff', ...NATIVE_PATH_OPTIONS, 'HEAD', '--'],
            nestedEnvironment,
          )
        : [];
    await assertNativeFilterSupport(
      submodule,
      changed,
      filters,
      nestedEnvironment,
      `${prefix}${path}/`,
    );
  }
}

/**
 * Capture HEAD to the working tree without executing external filters.
 * Selected filter-sensitive paths reject rather than substituting raw working bytes for
 * Git's stored content. Narrow pathspecs or import an explicitly generated patch
 * with capturePatch when configured transformations are required.
 */
export async function captureWorkingTree(
  options: { cwd?: string; pathspecs?: string[]; includeUntracked?: boolean } = {},
): Promise<ReviewCapture> {
  const cwd = options.cwd ?? process.cwd();
  const environment = gitEnvironment(cwd);
  const repository = await getCaptureRepository(cwd);
  const pathspecs = options.pathspecs ?? [];
  if (
    !Array.isArray(pathspecs) ||
    pathspecs.some((pathspec) => typeof pathspec !== 'string' || pathspec.includes('\0'))
  )
    throw new Error('Git pathspecs must be strings without NUL bytes');
  // Git applies clean filters even with --no-textconv. Disable configured
  // filter commands as well as external diff and filesystem-monitor hooks.
  const filters = await disabledFilterEnvironment(repository.repositoryRoot, environment, {
    cwd,
    pathspecs,
  });
  const filteredEnvironment = filters.environment;
  const base =
    repository.baseCommit === 'unborn'
      ? decodeOutput((await runGit(cwd, ['hash-object', '-t', 'tree', '--stdin'])).output).trim()
      : repository.baseCommit;
  const untrackedPaths = options.includeUntracked
    ? await gitPaths(
        cwd,
        [
          'ls-files',
          '--others',
          '--exclude-standard',
          '--full-name',
          '-z',
          '--',
          ...discoveryPathspecs(pathspecs),
        ],
        environment,
      )
    : [];
  // Reject unsupported untracked directories before any repository preflight.
  for (const path of untrackedPaths) {
    const info = await lstat(resolve(repository.repositoryRoot, path));
    if (!info.isFile() && !info.isSymbolicLink())
      throw new Error(`Cannot capture untracked directory: ${path}`);
  }
  const changed = await gitPaths(
    cwd,
    ['diff', ...NATIVE_PATH_OPTIONS, base, '--', ...pathspecs],
    filteredEnvironment,
  );
  await assertNativeFilterSupport(
    repository.repositoryRoot,
    [...new Set([...changed, ...untrackedPaths])],
    filters,
    filteredEnvironment,
  );
  const tracked = await runGit(
    cwd,
    ['diff', ...DIFF_OPTIONS, base, '--', ...pathspecs],
    [],
    filteredEnvironment,
  );
  let patch = decodeOutput(tracked.output);
  if (options.includeUntracked) {
    for (const path of untrackedPaths) {
      const info = await lstat(resolve(repository.repositoryRoot, path));
      if (!info.isFile() && !info.isSymbolicLink())
        throw new Error(`Cannot capture untracked directory: ${path}`);
      const addition = await runGit(
        repository.repositoryRoot,
        ['diff', '--no-index', ...DIFF_OPTIONS, '--', '/dev/null', path],
        [1],
        filteredEnvironment,
      );
      patch += decodeOutput(addition.output);
      if (Buffer.byteLength(patch, 'utf8') > MAX_CAPTURE_BYTES)
        throw new Error('Review capture exceeds the 8 MiB limit');
    }
  }
  return capturePatch(patch, { ...repository, source: 'worktree' });
}

/** Capture the diff from one commit to another, as `git diff --full-index <base> <target>` shows it. */
export async function captureRevisions(options: {
  cwd?: string;
  base: string;
  target: string;
}): Promise<ReviewCapture> {
  const cwd = options.cwd ?? process.cwd();
  const { repositoryRoot } = await getCaptureRepository(cwd);
  const resolveCommit = async (revision: string) => {
    const result = await runGit(
      cwd,
      ['rev-parse', '--verify', '--quiet', `${revision}^{commit}`],
      [1],
    );
    if (result.code !== 0) throw new Error(`${revision} does not name a commit`);
    return decodeOutput(result.output).trim();
  };
  const targetCommit = await resolveCommit(options.target);
  const baseCommit = await resolveCommit(options.base);
  const { output } = await runGit(cwd, ['diff', ...DIFF_OPTIONS, baseCommit, targetCommit]);
  return capturePatch(decodeOutput(output), {
    repositoryRoot,
    baseCommit,
    targetCommit,
    source: 'revisions',
  });
}
