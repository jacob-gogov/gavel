import type {
  CommentImport,
  DiffCommentPosition,
  DiffCommentThread,
  DiffLineRange,
  DiffCommentCodeSnapshot,
  DiffCommentMessage,
  ReplyCommentImport,
  ThreadCommentImport,
} from '../types/diff.js';
import type { CapturedFile } from '../types/review.js';
import { createId } from './createId.js';

interface MergeCommentImportsResult {
  threads: DiffCommentThread[];
  warnings: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isValidIsoTimestamp(value: string): boolean {
  return Number.isFinite(Date.parse(value));
}

function normalizeTimestamp(
  value: unknown,
  fieldName: 'createdAt' | 'updatedAt',
): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string' || value.trim().length === 0 || !isValidIsoTimestamp(value)) {
    throw new Error(`Invalid comment import field: ${fieldName}`);
  }
  return value;
}

function normalizeLineRange(value: unknown): DiffLineRange {
  if (typeof value === 'number' && Number.isInteger(value) && value > 0) {
    return value;
  }

  if (!isRecord(value)) {
    throw new Error('Invalid comment import field: position.line');
  }

  const start = value.start;
  const end = value.end;
  if (
    typeof start !== 'number' ||
    typeof end !== 'number' ||
    !Number.isInteger(start) ||
    !Number.isInteger(end) ||
    start <= 0 ||
    end <= 0 ||
    start > end
  ) {
    throw new Error('Invalid comment import field: position.line');
  }

  return { start, end };
}

function normalizePosition(value: unknown): DiffCommentPosition {
  if (!isRecord(value)) {
    throw new Error('Invalid comment import field: position');
  }

  if (value.side !== 'old' && value.side !== 'new') {
    throw new Error('Invalid comment import field: position.side');
  }

  return {
    side: value.side,
    line: normalizeLineRange(value.line),
  };
}

function normalizeCodeSnapshot(value: unknown): DiffCommentCodeSnapshot | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!isRecord(value) || typeof value.content !== 'string') {
    throw new Error('Invalid comment import field: codeSnapshot');
  }

  if (value.language !== undefined && typeof value.language !== 'string') {
    throw new Error('Invalid comment import field: codeSnapshot.language');
  }

  return {
    content: value.content,
    language: value.language,
  };
}

function normalizeOptionalString(value: unknown, fieldName: string): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string') {
    throw new Error(`Invalid comment import field: ${fieldName}`);
  }
  return value;
}

function normalizeRequiredBody(value: unknown): string {
  if (typeof value !== 'string') {
    throw new Error('Invalid comment import field: body');
  }

  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new Error('Invalid comment import field: body');
  }

  return trimmed;
}

function normalizeCommentImportEntry(value: unknown): CommentImport {
  if (!isRecord(value)) {
    throw new Error('Comment import must be an object');
  }

  if (value.type !== 'thread' && value.type !== 'reply') {
    throw new Error('Invalid comment import field: type');
  }

  if (typeof value.filePath !== 'string' || value.filePath.trim().length === 0) {
    throw new Error('Invalid comment import field: filePath');
  }

  const createdAt = normalizeTimestamp(value.createdAt, 'createdAt');
  const updatedAt = normalizeTimestamp(value.updatedAt, 'updatedAt');

  const normalized = {
    type: value.type,
    id: normalizeOptionalString(value.id, 'id'),
    filePath: value.filePath,
    position: value.position === undefined ? undefined : normalizePosition(value.position),
    body: normalizeRequiredBody(value.body),
    author: normalizeOptionalString(value.author, 'author'),
    createdAt,
    updatedAt,
    codeSnapshot: normalizeCodeSnapshot(value.codeSnapshot),
  };

  return normalized as CommentImport;
}

export function normalizeCommentImports(input: unknown): CommentImport[] {
  if (Array.isArray(input)) {
    return input.map((entry) => normalizeCommentImportEntry(entry));
  }

  return [normalizeCommentImportEntry(input)];
}

/** Credits imports that name no author to `agent`, the host that launched the review. */
export function creditCommentImports(
  commentImports: CommentImport[],
  agent: string | undefined,
): CommentImport[] {
  return commentImports.map((commentImport) => ({
    ...commentImport,
    author: commentImport.author ?? agent,
  }));
}

export function parseCommentImportValue(value: string): CommentImport[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error('Invalid --comment JSON');
  }

  return normalizeCommentImports(parsed);
}

function getPositionKey(position: DiffCommentPosition): string {
  if (typeof position.line === 'number') {
    return `${position.side}:${position.line}`;
  }

  return `${position.side}:${position.line.start}-${position.line.end}`;
}

function positionsMatch(left: DiffCommentPosition, right: DiffCommentPosition): boolean {
  return getPositionKey(left) === getPositionKey(right);
}

function normalizeAuthor(author: string | undefined): string {
  return author?.trim() || '';
}

function messageMatchesImport(
  message: DiffCommentMessage,
  commentImport: CommentImport,
  includeId = true,
): boolean {
  if (includeId && commentImport.id && message.id === commentImport.id) {
    return true;
  }

  if (normalizeAuthor(message.author) !== normalizeAuthor(commentImport.author)) {
    return false;
  }

  if (message.body !== commentImport.body) {
    return false;
  }

  if (commentImport.createdAt && message.createdAt !== commentImport.createdAt) {
    return false;
  }

  return true;
}

function rootThreadMatchesImport(
  thread: DiffCommentThread,
  commentImport: ThreadCommentImport,
): boolean {
  if (thread.scope === 'review') return false;
  if (commentImport.id && thread.id === commentImport.id) {
    return true;
  }

  if (!importTargetsThread(commentImport, thread)) {
    return false;
  }

  const rootMessage = thread.messages[0];
  if (!rootMessage) {
    return false;
  }

  return messageMatchesImport(rootMessage, commentImport, true);
}

/** Whether the import names the thread's place: its file, and its lines or the whole file. */
function importTargetsThread(commentImport: CommentImport, thread: DiffCommentThread): boolean {
  if (thread.scope === 'review' || thread.filePath !== commentImport.filePath) return false;
  if (thread.scope === 'file') return commentImport.position === undefined;
  return (
    commentImport.position !== undefined && positionsMatch(thread.position, commentImport.position)
  );
}

function describeImportPlace(commentImport: CommentImport): string {
  return commentImport.position === undefined
    ? `${commentImport.filePath} (whole file)`
    : `${commentImport.filePath}:${getPositionKey(commentImport.position)}`;
}

function toThreadTimestamp(
  commentImport: CommentImport,
  now: string,
): { createdAt: string; updatedAt: string } {
  const createdAt = commentImport.createdAt ?? now;
  const updatedAt = commentImport.updatedAt ?? createdAt;
  return { createdAt, updatedAt };
}

function maxIsoTimestamp(left: string, right: string): string {
  return left.localeCompare(right) >= 0 ? left : right;
}

function sortByNewestThread(left: DiffCommentThread, right: DiffCommentThread): number {
  return right.updatedAt.localeCompare(left.updatedAt);
}

function createImportedThread(commentImport: ThreadCommentImport, now: string): DiffCommentThread {
  const { createdAt, updatedAt } = toThreadTimestamp(commentImport, now);
  const threadId = commentImport.id ?? createId();
  const messages: DiffCommentMessage[] = [
    {
      id: commentImport.id ?? threadId,
      body: commentImport.body,
      author: commentImport.author,
      origin: 'agent',
      createdAt,
      updatedAt,
    },
  ];
  if (commentImport.position === undefined)
    return {
      id: threadId,
      scope: 'file',
      filePath: commentImport.filePath,
      createdAt,
      updatedAt,
      messages,
    };

  return {
    id: threadId,
    filePath: commentImport.filePath,
    createdAt,
    updatedAt,
    position: commentImport.position,
    codeSnapshot: commentImport.codeSnapshot,
    messages,
  };
}

function createImportedReply(commentImport: ReplyCommentImport, now: string): DiffCommentMessage {
  const { createdAt, updatedAt } = toThreadTimestamp(commentImport, now);

  return {
    id: commentImport.id ?? createId(),
    body: commentImport.body,
    author: commentImport.author,
    origin: 'agent',
    createdAt,
    updatedAt,
  };
}

function cloneLineRange(line: DiffLineRange): DiffLineRange {
  if (typeof line === 'number') {
    return line;
  }

  return {
    start: line.start,
    end: line.end,
  };
}

function clonePosition(position: DiffCommentPosition): DiffCommentPosition {
  return {
    side: position.side,
    line: cloneLineRange(position.line),
  };
}

function cloneCodeSnapshot(
  snapshot: DiffCommentCodeSnapshot | undefined,
): DiffCommentCodeSnapshot | undefined {
  if (!snapshot) {
    return undefined;
  }

  return {
    content: snapshot.content,
    language: snapshot.language,
  };
}

function cloneMessage(message: DiffCommentMessage): DiffCommentMessage {
  return {
    id: message.id,
    body: message.body,
    author: message.author,
    origin: message.origin,
    intent: message.intent,
    progress: message.progress ? { ...message.progress } : undefined,
    createdAt: message.createdAt,
    updatedAt: message.updatedAt,
  };
}

function cloneThread(thread: DiffCommentThread): DiffCommentThread {
  if (thread.scope === 'review' || thread.scope === 'file')
    return {
      ...thread,
      capture: thread.capture ? { ...thread.capture } : undefined,
      messages: thread.messages.map(cloneMessage),
      resolution: thread.resolution ? { ...thread.resolution } : undefined,
    };
  return {
    capture: thread.capture ? { ...thread.capture } : undefined,
    resolution: thread.resolution ? { ...thread.resolution } : undefined,
    id: thread.id,
    filePath: thread.filePath,
    createdAt: thread.createdAt,
    updatedAt: thread.updatedAt,
    position: clonePosition(thread.position),
    codeSnapshot: cloneCodeSnapshot(thread.codeSnapshot),
    ...(thread.isQuestion ? { isQuestion: true } : {}),
    messages: thread.messages.map(cloneMessage),
  };
}

function messagesMatch(left: DiffCommentMessage, right: DiffCommentMessage): boolean {
  if (left.id === right.id) {
    return true;
  }

  if (normalizeAuthor(left.author) !== normalizeAuthor(right.author)) {
    return false;
  }

  return left.body === right.body && left.createdAt === right.createdAt;
}

function threadsMatch(left: DiffCommentThread, right: DiffCommentThread): boolean {
  if (left.id === right.id) {
    return true;
  }

  if (left.scope === 'review' || left.scope === 'file') return false;
  if (right.scope === 'review' || right.scope === 'file') return false;
  if (left.filePath !== right.filePath || !positionsMatch(left.position, right.position)) {
    return false;
  }

  const leftRoot = left.messages[0];
  const rightRoot = right.messages[0];
  if (!leftRoot || !rightRoot) {
    return false;
  }

  return messagesMatch(leftRoot, rightRoot);
}

function sortReplies(left: DiffCommentMessage, right: DiffCommentMessage): number {
  const createdAtOrder = left.createdAt.localeCompare(right.createdAt);
  if (createdAtOrder !== 0) {
    return createdAtOrder;
  }

  return left.id.localeCompare(right.id);
}

function pickNewerMessage(
  existingMessage: DiffCommentMessage,
  incomingMessage: DiffCommentMessage,
): DiffCommentMessage {
  if (incomingMessage.updatedAt.localeCompare(existingMessage.updatedAt) >= 0) {
    const message = cloneMessage(incomingMessage);
    // Existing threads are the server snapshot; browser storage cannot attest
    // to current agent activity. A local body edit also invalidates old progress.
    message.progress =
      incomingMessage.body === existingMessage.body && existingMessage.progress
        ? { ...existingMessage.progress }
        : undefined;
    return message;
  }

  return cloneMessage(existingMessage);
}

function mergeThread(
  existingThread: DiffCommentThread,
  incomingThread: DiffCommentThread,
): DiffCommentThread {
  const mergedMessages = existingThread.messages.map(cloneMessage);

  for (const incomingMessage of incomingThread.messages) {
    const matchIndex = mergedMessages.findIndex((message) =>
      messagesMatch(message, incomingMessage),
    );
    if (matchIndex >= 0) {
      mergedMessages[matchIndex] = pickNewerMessage(mergedMessages[matchIndex], incomingMessage);
      continue;
    }

    mergedMessages.push(cloneMessage(incomingMessage));
  }

  const [rootMessage, ...replyMessages] = mergedMessages;
  const orderedMessages = rootMessage
    ? [rootMessage, ...replyMessages.sort(sortReplies)]
    : replyMessages.sort(sortReplies);
  const updatedAt = orderedMessages.reduce(
    (latest, message) => maxIsoTimestamp(latest, message.updatedAt),
    maxIsoTimestamp(existingThread.updatedAt, incomingThread.updatedAt),
  );

  return {
    ...cloneThread(existingThread),
    createdAt:
      existingThread.createdAt.localeCompare(incomingThread.createdAt) <= 0
        ? existingThread.createdAt
        : incomingThread.createdAt,
    updatedAt,
    resolution:
      !existingThread.resolution ||
      (incomingThread.resolution &&
        incomingThread.resolution.updatedAt >= existingThread.resolution.updatedAt)
        ? incomingThread.resolution
        : existingThread.resolution,
    isQuestion:
      incomingThread.updatedAt.localeCompare(existingThread.updatedAt) >= 0
        ? incomingThread.isQuestion
        : existingThread.isQuestion,
    codeSnapshot: cloneCodeSnapshot(incomingThread.codeSnapshot ?? existingThread.codeSnapshot),
    messages: orderedMessages,
  };
}

export function mergeCommentThreads(
  existingThreads: DiffCommentThread[],
  incomingThreads: DiffCommentThread[],
): MergeCommentImportsResult {
  const threads = existingThreads.map(cloneThread);

  for (const candidate of incomingThreads) {
    const incomingThread = {
      ...candidate,
      messages: candidate.messages.map((message) => ({ ...message, progress: undefined })),
    };
    const existingIndex = threads.findIndex((thread) => threadsMatch(thread, incomingThread));
    if (existingIndex < 0) {
      threads.push(cloneThread(incomingThread));
      continue;
    }

    threads[existingIndex] = mergeThread(threads[existingIndex], incomingThread);
  }

  return { threads, warnings: [] };
}

function serializeLineRange(line: DiffLineRange): number | { start: number; end: number } {
  if (typeof line === 'number') {
    return line;
  }

  return { start: line.start, end: line.end };
}

export function serializeCommentImports(commentImports: CommentImport[]): string {
  return JSON.stringify(
    commentImports.map((commentImport) => ({
      type: commentImport.type,
      id: commentImport.id,
      filePath: commentImport.filePath,
      position: commentImport.position && {
        side: commentImport.position.side,
        line: serializeLineRange(commentImport.position.line),
      },
      body: commentImport.body,
      author: commentImport.author,
      createdAt: commentImport.createdAt,
      updatedAt: commentImport.updatedAt,
      codeSnapshot: commentImport.codeSnapshot
        ? {
            content: commentImport.codeSnapshot.content,
            language: commentImport.codeSnapshot.language,
          }
        : undefined,
    })),
  );
}

/**
 * Why a named review refuses these imports, or undefined when it accepts them. A thread must lie
 * inside one hunk of its file on the side it names: a line outside every hunk either has no row
 * in the diff or, when gavel shows the lines around the hunks, opens on whatever line the captured
 * file has there. Replies attach to an existing thread, so they are not checked.
 */
export function commentsOutsideHunks(
  commentImports: CommentImport[],
  files: CapturedFile[],
): string | undefined {
  const refusals = commentImports.flatMap((commentImport) => {
    if (commentImport.type !== 'thread') return [];
    const { filePath, position } = commentImport;
    // A type change, such as a file turned into a symlink, captures two records for one path.
    const records = files.filter((entry) => entry.path === filePath);
    if (position === undefined)
      return records.length === 0 ? [`${filePath} (whole file): the review has no such file`] : [];
    const { side, line } = position;
    const [start, end] = typeof line === 'number' ? [line, line] : [line.start, line.end];
    const comment = `${filePath} ${side} ${start === end ? `line ${start}` : `lines ${start}-${end}`}`;
    if (records.length === 0) return [`${comment}: the review has no such file`];
    const ranges = records
      .flatMap((record) => record.hunks)
      .map((hunk) =>
        side === 'old'
          ? { first: hunk.oldStart, last: hunk.oldStart + hunk.oldLines - 1 }
          : { first: hunk.newStart, last: hunk.newStart + hunk.newLines - 1 },
      )
      .filter(({ first, last }) => first <= last);
    if (ranges.some(({ first, last }) => first <= start && end <= last)) return [];
    if (ranges.length === 0)
      return [`${comment}: the review has no ${side}-side lines of this file`];
    const spans = ranges.map(({ first, last }) =>
      first === last ? `${first}` : `${first}-${last}`,
    );
    return [`${comment}: its ${side}-side hunks are at ${spans.join(', ')}`];
  });
  if (refusals.length === 0) return undefined;
  return [
    'No comments were added: a named review shows only its hunks, numbered as its patch numbers them, and these comments fall outside them:',
    ...refusals,
  ].join('\n');
}

export function mergeCommentImports(
  existingThreads: DiffCommentThread[],
  commentImports: CommentImport[],
): MergeCommentImportsResult {
  // Clone (don't shallow-copy) so appending a reply doesn't mutate the caller's
  // thread objects in place — otherwise the server can't detect the change and
  // skips the commentsChanged broadcast, leaving open browsers stale.
  const threads = existingThreads.map(cloneThread);
  const warnings: string[] = [];

  for (const commentImport of commentImports) {
    const now = new Date().toISOString();

    if (commentImport.type === 'thread') {
      const hasDuplicate = threads.some((thread) => rootThreadMatchesImport(thread, commentImport));
      if (hasDuplicate) {
        continue;
      }

      threads.push(createImportedThread(commentImport, now));
      continue;
    }

    const targetThreads = threads
      .filter((thread) => importTargetsThread(commentImport, thread))
      .sort(sortByNewestThread);

    const targetThread = targetThreads[0];
    if (!targetThread) {
      warnings.push(
        `Skipped reply import for ${describeImportPlace(commentImport)} because no matching thread was found.`,
      );
      continue;
    }

    const hasDuplicateReply = targetThread.messages.some((message) =>
      messageMatchesImport(message, commentImport, true),
    );
    if (hasDuplicateReply) {
      continue;
    }

    const importedReply = createImportedReply(commentImport, now);
    targetThread.messages = [...targetThread.messages, importedReply];
    targetThread.updatedAt = maxIsoTimestamp(targetThread.updatedAt, importedReply.updatedAt);
  }

  return { threads, warnings };
}
