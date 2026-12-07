import { toCommentThread } from '../utils/commentThreads.js';
import { spawn } from 'child_process';
import { createHash, randomUUID, timingSafeEqual } from 'crypto';
import { type Server } from 'http';
import type { AddressInfo, Socket } from 'net';
import { readFile, realpath } from 'fs/promises';
import { hostname } from 'os';
import { join, dirname, isAbsolute, resolve, sep } from 'path';
import { fileURLToPath } from 'url';

import express, { type Express, type ErrorRequestHandler } from 'express';
import open from 'open';
import { WebSocket, WebSocketServer } from 'ws';

import type {
  ReviewApproval,
  ReviewStoreStatus,
  ReviewSummary,
  ReviewVerdict,
  ConversationStreamEvent,
  RecaptureSkipped,
} from '../types/conversation.js';
import type { ServerEvent, ServerShutdownEvent } from '../types/events.js';
import { writeJsonl } from './event-output.js';
import type { NamedReviewMetadata, NamedReviewStart, ReviewCapture } from '../types/review.js';
import { captureDelta, carryLineRange } from './capture-delta.js';
import { NamedReviewError, NamedReviewStore, type NamedReviewState } from './named-reviews.js';
import { createPatch } from 'diff';
import {
  captureWorkingTree,
  capturedFileContent,
  capturedFileSection,
  replaceCapturedFile,
  getCaptureRepository,
  pathsWithoutContext,
  validateCapture,
} from './review-capture.js';
import { openReviewStore, savedReviewKey, type SavedReview } from './review-store.js';
import { firstPort, nextPort } from './server-port.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
import type { ReviewOpResult, ReviewOpsResponse } from '../types/reviewOps.js';
import { type DiffMode, type WatchEvent } from '../types/watch.js';
import {
  LIVE_OTHER_SERVER,
  LIVE_RESTARTED,
  LIVE_PATH,
  type LiveServerMessage,
  type LiveVisibilityMessage,
} from '../types/live.js';
import { formatCommentsOutput } from '../utils/commentFormatting.js';
import {
  commentsOutsideHunks,
  creditCommentImports,
  mergeCommentImports,
  mergeCommentThreads,
  normalizeCommentImports,
  serializeCommentImports,
} from '../utils/commentImports.js';
import {
  buildEditorSpawnSpec,
  CUSTOM_EDITOR_ID,
  EDITOR_OPTIONS,
  NONE_EDITOR_ID,
  parseEditorArgsTemplate,
  resolveEditorOption,
} from '../utils/editorOptions.js';
import { ACCESS_TOKEN_HEADER, ACCESS_TOKEN_PARAM } from '../utils/accessToken.js';
import { getFileExtension } from '../utils/fileUtils.js';
import { applyReviewOp, parseReviewOp, parseReviewOpBatch } from '../utils/reviewOps.js';

import { FileWatcherService } from './file-watcher.js';
import { Conversation, registerConversationRoutes } from './conversation.js';
import { ReviewPresence } from './review-presence.js';
import {
  SessionInbox,
  inboxRuntimeDir,
  parseInboxTarget,
  type InboxTarget,
} from './session-inbox.js';
import { startLocalControl } from './local-control.js';
import { emptyReviewSummary, parseReviewSummaryInput } from './review-summary.js';
import { GitDiffParser } from './git-diff.js';
import { LanguageServer, registerLanguageServerRoutes } from './language-server.js';
import { registerWorktreeFileRoutes } from './worktree-files.js';
import { isLspPath } from '../utils/lspPath.js';
import {
  parseAutoViewedPatternsBody,
  readUserConfig,
  writeAutoViewedPatterns,
} from './user-config.js';

import {
  type BaseMode,
  type CommentImport,
  type Comment,
  type CommentThread,
  type DiffCommentThread,
  type DiffResponse,
  type DiffSelection,
  type GeneratedStatusResponse,
  type RevisionsResponse,
  type ReviewContext,
} from '@/types/diff.js';
import {
  createDiffSelection,
  diffSelectionsEqual,
  getDiffSelectionKey,
  isSessionSelection,
  isWorkingTreeTarget,
  reviewLabel,
} from '../utils/diffSelection.js';
import { verdictTabReviews } from '../utils/reviewTabs.js';

export interface ServerOptions {
  /** Every `/api` request and live WebSocket must carry this token; see `loadAccessToken`. */
  accessToken: string;
  namedReview?: NamedReviewStart;
  selection?: DiffSelection;
  // The command line named the commit-ish rather than defaulting to HEAD.
  explicitTarget?: boolean;
  stdinDiff?: string;
  preferredPort?: number;
  host?: string;
  openBrowser?: boolean;
  ignoreWhitespace?: boolean;
  clearComments?: boolean;
  shipIt?: boolean;
  conversation?: boolean;
  jsonl?: boolean;
  onEvent?: (event: ServerEvent) => void;
  onReady?: (server: {
    shutdown: (reason: ServerShutdownEvent['reason']) => Promise<void>;
    port: number;
    /** What keeps this server from being done with its reviews; empty once it is. */
    whyNotDone: () => string[];
  }) => void;
  commitMessage?: string;
  why?: string;
  commentImports?: CommentImport[];
  keepAlive?: boolean;
  diffMode?: DiffMode;
  repoPath?: string;
  contextLines?: number;
  title?: string;
  agent?: string;
  /** Reads the launching session's current name, which can change while the server runs. */
  readAgentSessionName?: () => Promise<string | undefined>;
  agentSessionId?: string;
  /** The launching Claude Code session's inbox: human review activity is sent there. */
  inbox?: InboxTarget;
}

const GENERATED_STATUS_CACHE_TTL_MS = 60_000;
const MAX_DIFF_CACHE_ENTRIES = 8;

function createDiffCacheKey(selection: DiffSelection, ignoreWhitespace: boolean) {
  return `${getDiffSelectionKey(selection)}\u0000${ignoreWhitespace ? '1' : '0'}`;
}

function getCachedDiffResponse(
  cache: Map<string, DiffResponse>,
  key: string,
): DiffResponse | undefined {
  const cached = cache.get(key);
  if (!cached) {
    return undefined;
  }

  // Refresh insertion order to keep the most recently used entry.
  cache.delete(key);
  cache.set(key, cached);
  return cached;
}

function setCachedDiffResponse(cache: Map<string, DiffResponse>, key: string, value: DiffResponse) {
  if (cache.has(key)) {
    cache.delete(key);
  }
  cache.set(key, value);

  while (cache.size > MAX_DIFF_CACHE_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    if (typeof oldestKey !== 'string') {
      break;
    }
    cache.delete(oldestKey);
  }
}

interface CommentSessionState {
  threads: DiffCommentThread[];
  version: number;
  /** Ids of every review op applied, oldest first, so a replay changes nothing. */
  appliedOps: string[];
}

function createResolvedCommentSelection(
  responseDiffData: DiffResponse,
  fallbackSelection: DiffSelection,
  stdinDiff: boolean,
): DiffSelection {
  const baseCommitish =
    responseDiffData.baseCommitish ?? (stdinDiff ? 'stdin' : fallbackSelection.baseCommitish);
  const targetCommitish =
    responseDiffData.targetCommitish ?? (stdinDiff ? 'stdin' : fallbackSelection.targetCommitish);
  const baseMode = responseDiffData.requestedBaseMode ?? fallbackSelection.baseMode;

  return createDiffSelection(
    baseCommitish,
    targetCommitish,
    baseMode,
    fallbackSelection.reviewName,
  );
}

// A save that found its lock briefly contended tries again after this long.
const SAVE_RETRY_MS = 50;
const VERDICT_LOG_NAMES: Record<ReviewVerdict, string> = {
  approve: 'approved',
  reject: 'rejected',
};

function createCommentSessionKey(selection: DiffSelection): string {
  return getDiffSelectionKey(selection);
}

// The digest of a staged or worktree diff with no changes, whitespace included.
const EMPTY_DIFF_DIGEST = createHash('sha256').digest('hex');

// What `git commit` stores for a message: no trailing spaces, at most one blank line in a row.
function normalizeCommitMessage(message: string): string {
  return message
    .split('\n')
    .map((line) => line.trimEnd())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export async function startServer(options: ServerOptions): Promise<{
  port: number;
  url: string;
  launchUrl: string;
  isEmpty?: boolean;
  server?: Server;
  shutdown: (reason: ServerShutdownEvent['reason']) => Promise<void>;
}> {
  if (options.namedReview && options.conversation === false) {
    throw new Error('Named reviews require conversation mode');
  }
  const app = express();
  const captureRepository = await getCaptureRepository(options.repoPath ?? process.cwd()).catch(
    (error) => {
      if (options.namedReview) throw error;
      // Stdin patches also work outside Git, but a Git-backed server must bind
      // future named captures to the canonical worktree root, not the launch folder.
      return undefined;
    },
  );
  const repositoryPath =
    captureRepository?.repositoryRoot ?? resolve(options.repoPath ?? process.cwd());
  const repositoryId =
    captureRepository?.repositoryId ?? createHash('sha256').update(repositoryPath).digest('hex');
  const namedReviews = new NamedReviewStore({ repositoryRoot: repositoryPath, repositoryId });
  const conversationEnabled = Boolean(
    options.namedReview || options.conversation || options.jsonl || options.onEvent,
  );
  // Review state outlives this process only for a Git repository's conversation reviews.
  const reviewStore =
    captureRepository && conversationEnabled ? await openReviewStore(repositoryPath) : undefined;
  const storeServer = reviewStore?.registerServer();
  // Cleanup that fails, such as on a read-only store, leaves the files and lets the server run.
  let cleanupError: string | undefined;
  if (reviewStore && storeServer) {
    let problems: string[];
    try {
      problems = reviewStore.vacuum(storeServer.owner);
    } catch (error) {
      problems = [
        `${reviewStore.directory}: ${error instanceof Error ? error.message : String(error)}`,
      ];
    }
    if (problems.length) {
      cleanupError = `could not clean up ${problems.length} saved-review file(s), which stay; saving is unaffected: ${problems.join('; ')}`;
      console.error(`gavel ${cleanupError}`);
    }
  }
  // Reviews another running server owns: this one neither restores nor saves them, and the
  // snapshot names them, so an agent knows their changes here are not being saved.
  const ownedElsewhere = new Set<string>();
  // Under --clean, the launched review's key: it alone starts without its saved comments.
  let cleanKey: string | undefined;
  function loadSavedReview(key: string | undefined): SavedReview | undefined {
    if (!reviewStore || !storeServer || !key) return undefined;
    if (reviewStore.ownedByAnotherServer(key, storeServer.owner)) {
      ownedElsewhere.add(key);
      return undefined;
    }
    const saved = reviewStore.load(key);
    return saved && key === cleanKey ? { ...saved, threads: [], progress: [] } : saved;
  }
  const reviewKey = (selection: DiffSelection) =>
    savedReviewKey(
      repositoryId,
      selection,
      selection.reviewName ? namedReviews.get(selection.reviewName)?.metadata : undefined,
    );
  // A name and patch an earlier server saved come back with their capture history.
  function createNamedReview(name: string, capture: ReviewCapture): NamedReviewState {
    const saved = loadSavedReview(
      savedReviewKey(
        repositoryId,
        createDiffSelection(capture.baseCommit, '.', undefined, name),
        capture,
      ),
    );
    if (!reviewStore || !saved?.captures) return namedReviews.create(name, capture);
    const restored = namedReviews.restore(
      name,
      saved.captures.map((entry) => reviewStore.loadCapture(repositoryId, entry)),
    );
    // The same patch may come from new commits, as after a rebase; record them.
    return namedReviews.update(name, restored.metadata.version, capture).review;
  }
  const initialNamedReview = options.namedReview
    ? createNamedReview(options.namedReview.name, options.namedReview.capture)
    : undefined;
  const commentRefusal =
    initialNamedReview &&
    commentsOutsideHunks(options.commentImports ?? [], initialNamedReview.capture.files);
  if (commentRefusal) throw new Error(commentRefusal);
  const accessTokenBytes = Buffer.from(options.accessToken);
  const hasAccessToken = (supplied: unknown): boolean => {
    if (typeof supplied !== 'string') return false;
    const suppliedBytes = Buffer.from(supplied);
    return (
      suppliedBytes.length === accessTokenBytes.length &&
      timingSafeEqual(suppliedBytes, accessTokenBytes)
    );
  };
  // Privacy opt-outs that stop About from asking registry.npmjs.org for the latest release.
  // DO_NOT_TRACK, DNT, and GPC count only as 1 or true, as PhotoStructure reads them;
  // NO_UPDATE_NOTIFIER counts whenever it is set, as the update-notifier package documents.
  const updateCheckDisabledBy =
    ['DO_NOT_TRACK', 'DNT', 'GPC'].find((name) =>
      ['1', 'true'].includes(process.env[name]?.trim().toLowerCase() ?? ''),
    ) ?? ('NO_UPDATE_NOTIFIER' in process.env ? 'NO_UPDATE_NOTIFIER' : undefined);
  const editorSelection = process.env.GAVEL_EDITOR ?? process.env.EDITOR;
  const editorOption = resolveEditorOption(editorSelection);
  if (
    process.env.GAVEL_EDITOR &&
    !EDITOR_OPTIONS.some((option) => option.id === process.env.GAVEL_EDITOR?.toLowerCase())
  ) {
    console.warn(`Unknown GAVEL_EDITOR preset: ${process.env.GAVEL_EDITOR}; using vscode`);
  }
  const editorCommand =
    editorOption.id === CUSTOM_EDITOR_ID
      ? (process.env.GAVEL_EDITOR_COMMAND ?? '').trim()
      : editorOption.command;
  const editorArgsTemplate =
    editorOption.id === CUSTOM_EDITOR_ID
      ? (process.env.GAVEL_EDITOR_ARGS ?? '').trim()
      : editorOption.argsTemplate;
  const customEditorArgsSafe =
    editorOption.id !== CUSTOM_EDITOR_ID ||
    (() => {
      const tokens = parseEditorArgsTemplate(editorArgsTemplate);
      return (
        tokens.some((token) => token === '%file' || token === '%file:%line') &&
        tokens.every(
          (token) => !token.includes('%file') || token === '%file' || token === '%file:%line',
        )
      );
    })();
  if (editorOption.id === CUSTOM_EDITOR_ID) {
    if (!editorCommand) {
      console.warn('GAVEL_EDITOR=custom requires GAVEL_EDITOR_COMMAND');
    } else if (!editorArgsTemplate) {
      console.warn('GAVEL_EDITOR=custom requires GAVEL_EDITOR_ARGS');
    } else if (!customEditorArgsSafe) {
      console.warn('GAVEL_EDITOR_ARGS must pass %file or %file:%line as a separate argument');
    }
  }
  const editorAvailable =
    !options.stdinDiff &&
    editorOption.id !== NONE_EDITOR_ID &&
    editorCommand !== '' &&
    editorArgsTemplate !== '' &&
    customEditorArgsSafe;
  const initialCommentImports = creditCommentImports(options.commentImports ?? [], options.agent);
  const initialSelection =
    initialNamedReview?.selection ?? options.selection ?? createDiffSelection('', '');
  const commentImportId =
    initialCommentImports.length > 0
      ? createHash('sha256').update(serializeCommentImports(initialCommentImports)).digest('hex')
      : undefined;
  const stdinDiffDigest = options.stdinDiff
    ? createHash('sha256').update(options.stdinDiff).digest('hex')
    : undefined;
  const parser = new GitDiffParser(repositoryPath);
  // The language server and the editor's saves act on the repository: a piped diff has none, and
  // a server reachable from other hosts must not spawn processes or write files on request.
  const repositoryTools =
    captureRepository !== undefined &&
    !options.stdinDiff &&
    ['127.0.0.1', '::1'].includes(listenHost(options.host));
  const languageServer = repositoryTools ? new LanguageServer(repositoryPath) : undefined;
  const reviewContext: ReviewContext = {
    source: options.stdinDiff ? 'stdin' : 'git',
    ...(options.stdinDiff
      ? {}
      : { repositoryName: await parser.getRepositoryName(), repositoryPath }),
    workingDirectory: process.cwd(),
    hostname: hostname(),
    ...(options.agent ? { agent: options.agent } : {}),
    ...(options.agentSessionId ? { agentSessionId: options.agentSessionId } : {}),
  };
  // The name comes from files the agent hosts do not document; About shows a failed read.
  async function currentReviewContext(): Promise<ReviewContext> {
    try {
      const agentSessionName = await options.readAgentSessionName?.();
      return agentSessionName ? { ...reviewContext, agentSessionName } : reviewContext;
    } catch (error) {
      return { ...reviewContext, agentSessionNameError: (error as Error).message };
    }
  }
  const fileWatcher = new FileWatcherService();
  const presence = new ReviewPresence();
  let closing = false;
  let reviewerDisconnectTimer: NodeJS.Timeout | undefined;
  const pendingEvents: ConversationStreamEvent[] = [];
  let ready = false;
  // Created once the port is known; human events cannot arrive before the server listens.
  let inbox: SessionInbox | undefined;
  const emit = (event: ServerEvent) => {
    if (options.jsonl) writeJsonl(event);
    options.onEvent?.(event);
  };
  const liveServerId = randomUUID();
  const localConnections = new WeakSet<Socket>();
  let localControl: Server | undefined;
  const isLocalControl = (req: express.Request) => localConnections.has(req.socket);
  const conversation = conversationEnabled
    ? new Conversation(
        (event) => {
          scheduleSave(event.reviewId);
          inbox?.handle(event);
          if (ready) emit(event);
          else pendingEvents.push(event);
        },
        undefined,
        (selection) => (reviewStore ? loadSavedReview(reviewKey(selection)) : undefined),
      )
    : undefined;
  // One request can emit several events, such as a summary change and the approval that follows it.
  // Saving once they have all run keeps every saved state one the server actually reached.
  const unsavedReviews = new Set<string>();
  let saveQueued = false;
  // Set once the server closes and gives up its locks; a pending retry then saves nothing.
  let storeReleased = false;
  // Why the latest save failed or waits, until every queued review saves; the snapshot reports it.
  let saveError: string | undefined;
  function scheduleSave(reviewId: string): void {
    if (!reviewStore) return;
    unsavedReviews.add(reviewId);
    if (saveQueued) return;
    saveQueued = true;
    queueMicrotask(flushSaves);
  }
  function flushSaves(): void {
    if (!reviewStore || storeReleased) return;
    saveQueued = false;
    let busy = false;
    for (const id of [...unsavedReviews]) {
      try {
        if (saveReview(id)) {
          unsavedReviews.delete(id);
          continue;
        }
        busy = true;
        saveError = `waiting for another server to release the lock on review ${id} under ${reviewStore.directory}`;
      } catch (error) {
        // Throwing here would end the server and lose every review it holds in memory. The
        // review stays queued, so its next change retries the save.
        saveError = `could not save review ${id} under ${reviewStore.directory}: ${error instanceof Error ? error.message : String(error)}`;
        console.error(`gavel ${saveError}`);
      }
    }
    if (unsavedReviews.size === 0) saveError = undefined;
    // A contended lock frees within milliseconds, so retry without waiting for the next change.
    if (busy && !saveQueued) {
      saveQueued = true;
      setTimeout(flushSaves, SAVE_RETRY_MS).unref();
    }
  }
  // The saved file each review last wrote, so a named review's recapture replaces its old file.
  const savedReviewKeys = new Map<string, string>();
  /** Saves a review if it needs it; false when its lock is briefly contended and it must retry. */
  function saveReview(reviewId: string): boolean {
    if (!reviewStore || !storeServer || !conversation) return true;
    const review = conversation.exportReview(reviewId);
    const key = reviewKey(review.selection);
    if (!key || ownedElsewhere.has(key)) return true;
    // Browsing a commit seeds its own message; that alone is not worth a file.
    const worthSaving =
      review.capture ||
      review.threads.length > 0 ||
      (review.appliedOps?.length ?? 0) > 0 ||
      review.approval.updatedAt !== undefined ||
      (review.summary.version > 0 && !review.summary.fromCommit);
    if (!worthSaving && !reviewStore.has(key)) return true;
    const history = review.selection.reviewName
      ? namedReviews.history(review.selection.reviewName)
      : [];
    for (const entry of history) reviewStore.saveCapture(entry.capture);
    const result = reviewStore.save(
      key,
      {
        format: 1,
        repositoryId,
        ...review,
        ...(history.length
          ? {
              captures: history.map(({ metadata }) => ({
                version: metadata.version,
                patchDigest: metadata.patchDigest,
                baseCommit: metadata.baseCommit,
                ...(metadata.targetCommit !== undefined
                  ? { targetCommit: metadata.targetCommit }
                  : {}),
              })),
            }
          : {}),
        updatedAt: new Date().toISOString(),
      },
      storeServer.owner,
    );
    if (result === 'busy') return false;
    // Another running server saved it first; this one keeps its copy in memory only.
    if (result === 'owned') {
      ownedElsewhere.add(key);
      return true;
    }
    // Only now that the replacement is saved does the record of an earlier capture go.
    const previousKey = savedReviewKeys.get(reviewId);
    if (previousKey && previousKey !== key) reviewStore.remove(previousKey, storeServer.owner);
    savedReviewKeys.set(reviewId, key);
    return true;
  }
  const humanLog = options.jsonl ? console.error : console.log;
  const approvals = new Map<string, ReviewApproval>();
  const summaries = new Map<string, ReviewSummary>();
  const initialSummary = parseReviewSummaryInput({
    commitMessage: options.commitMessage ?? '',
    rationale: options.why ?? '',
    baseVersion: 0,
  });
  if (!initialSummary) {
    throw new Error('Commit message must be at most 16000 characters and rationale at most 4000');
  }
  const generatedStatusCache = new Map<
    string,
    { value: GeneratedStatusResponse; expiresAt: number }
  >();
  const diffDataCache = new Map<string, DiffResponse>();
  const initialIgnoreWhitespace = options.ignoreWhitespace || false;
  const parseBaseMode = (value: unknown): BaseMode | undefined => {
    if (value === 'merge-base') {
      return 'merge-base';
    }

    return undefined;
  };

  // Give clients of the 16 MiB routes a machine-readable size error.
  const handleJsonBodyLimit =
    (message: string): ErrorRequestHandler =>
    (error: unknown, _req, res, next) => {
      if (
        typeof error === 'object' &&
        error !== null &&
        'type' in error &&
        error.type === 'entity.too.large'
      ) {
        res.status(413).json({ error: message });
        return;
      }
      next(error);
    };
  // Checked before any body is parsed. `<img>` and `<video>` sources cannot set a header, so
  // they name the token in the query instead.
  app.use('/api', (req, res, next) => {
    if (hasAccessToken(req.get(ACCESS_TOKEN_HEADER) ?? req.query[ACCESS_TOKEN_PARAM])) {
      next();
      return;
    }
    res.status(401).json({ error: 'Missing or wrong gavel access token' });
  });
  app.use(
    '/api/reviews',
    express.json({ limit: '16mb' }),
    handleJsonBodyLimit(
      'Named review request exceeds the 16 MiB serialized JSON limit. Narrow the selected patch, or launch a new local review with --review and --capture.',
    ),
  );
  app.use(
    '/api/review-ops',
    express.json({ limit: '16mb' }),
    handleJsonBodyLimit('Review ops request exceeds the 16 MiB serialized JSON limit.'),
  );
  app.use(
    '/api/worktree-file',
    express.json({ limit: '16mb' }),
    handleJsonBodyLimit('A saved file exceeds the 16 MiB serialized JSON limit.'),
  );
  // An editor request carries the whole buffer.
  app.use(
    '/api/lsp',
    express.json({ limit: '16mb' }),
    handleJsonBodyLimit('Language server request exceeds the 16 MiB serialized JSON limit.'),
  );
  app.use(express.json());

  // Skip validation if using stdin diff
  if (!options.stdinDiff && !initialNamedReview) {
    const isValidCommit = await parser.validateCommit(initialSelection.targetCommitish);
    if (!isValidCommit) {
      throw new Error(`Invalid or non-existent commit: ${initialSelection.targetCommitish}`);
    }
  }

  // Generate initial diff data for isEmpty check
  let initialDiffData: DiffResponse;
  async function parseNamedDiff(review: NamedReviewState): Promise<DiffResponse> {
    const parsed = parser.parseStdinDiff(review.capture.patch);
    const withoutContext = new Set(await pathsWithoutContext(review.capture));
    return {
      ...parsed,
      files: parsed.files.map((file) =>
        withoutContext.has(file.path) ? { ...file, contextUnavailable: true } : file,
      ),
      commit: `Review: ${review.metadata.name}`,
      baseCommitish: review.metadata.baseCommit,
      targetCommitish: '.',
      capture: review.metadata,
    };
  }
  if (initialNamedReview) {
    initialDiffData = await parseNamedDiff(initialNamedReview);
  } else if (options.stdinDiff) {
    // Parse stdin diff directly
    initialDiffData = parser.parseStdinDiff(options.stdinDiff);
  } else {
    initialDiffData = await parser.parseDiff(
      initialSelection,
      initialIgnoreWhitespace,
      options.contextLines,
    );
    setCachedDiffResponse(
      diffDataCache,
      createDiffCacheKey(initialSelection, initialIgnoreWhitespace),
      initialDiffData,
    );
  }

  // Function to invalidate cache when file changes are detected
  const invalidateCache = () => {
    diffDataCache.clear();
    generatedStatusCache.clear();
    parser.clearResolvedCommitCache();
  };

  // Track current revisions for cache invalidation
  let currentSelection = initialSelection;
  let currentCommentSelection = createResolvedCommentSelection(
    initialDiffData,
    initialSelection,
    Boolean(options.stdinDiff),
  );
  // The latest resolved review for each requested index or worktree diff, such as HEAD vs staged.
  const resolvedWorkingTreeSelections = new Map<string, DiffSelection>();
  const workingTreeTracking = new Map<string, Promise<void>>();
  // Resolved commits, so the launched diff stays put when HEAD moves and matches its review.
  let launch = initialNamedReview || options.explicitTarget ? currentCommentSelection : undefined;
  // The review the launch's --comment imports belong to; a rename or delete moves or drops it.
  let commentImportSelection: DiffSelection | undefined = initialSelection;
  if (options.clearComments) cleanKey = reviewKey(currentCommentSelection);
  // The diff of that review alone tells the page not to send an old browser copy of its comments.
  const cleanSelection = options.clearComments ? currentCommentSelection : undefined;
  // Ensure agents can discover the initial review even before a comment is posted.
  conversation?.getSummary(currentCommentSelection);
  if (initialNamedReview)
    conversation?.setCapture(currentCommentSelection, initialNamedReview.metadata);
  // Capture the initial review before listening; requests during later startup can change selection.
  const launchReview = conversation
    ?.snapshot()
    .reviews.find((entry) => diffSelectionsEqual(entry.selection, currentCommentSelection));
  // Save the cleared comments now, so a later launch without --clean does not bring them back.
  if (options.clearComments && launchReview) scheduleSave(launchReview.id);
  // A restored review that already proposes this message keeps it and its summary version. A
  // message copied from the commit is no proposal, so passing the same text still proposes it.
  const restoredSummary = conversation?.getSummary(currentCommentSelection);
  if (
    (initialSummary.commitMessage || initialSummary.rationale) &&
    (restoredSummary?.commitMessage !== initialSummary.commitMessage ||
      restoredSummary.rationale !== initialSummary.rationale ||
      restoredSummary.fromCommit)
  ) {
    const summary = {
      commitMessage: initialSummary.commitMessage,
      rationale: initialSummary.rationale,
      version: (restoredSummary?.version ?? 0) + 1,
      updatedAt: new Date().toISOString(),
    };
    summaries.set(getDiffSelectionKey(currentCommentSelection), summary);
    conversation?.setSummary(currentCommentSelection, summary);
  }

  seedCommittedSummary(currentCommentSelection, initialDiffData);
  await trackWorkingTreeReview(initialSelection, currentCommentSelection, initialDiffData);

  function parseRepositoryRelativePath(filepath: unknown):
    | { ok: true; path: string }
    | {
        ok: false;
        error: 'Invalid file path' | 'File path outside repository';
      } {
    if (typeof filepath !== 'string' || filepath.length === 0) {
      return { ok: false, error: 'Invalid file path' };
    }

    // Git's quoted form of a non-UTF-8 name names no file, and argv cannot carry the real bytes.
    if (/^".*\\[0-7]{3}.*"$/s.test(filepath)) {
      return { ok: false, error: 'Invalid file path' };
    }

    const normalizedFilepath = filepath.replace(/\\/g, '/');
    const hasParentTraversal = normalizedFilepath.split('/').some((segment) => segment === '..');
    if (isAbsolute(filepath) || normalizedFilepath.startsWith('/') || hasParentTraversal) {
      return { ok: false, error: 'File path outside repository' };
    }

    const resolvedPath = resolve(repositoryPath, normalizedFilepath);
    if (resolvedPath !== repositoryPath && !resolvedPath.startsWith(`${repositoryPath}${sep}`)) {
      return { ok: false, error: 'File path outside repository' };
    }

    return { ok: true, path: normalizedFilepath };
  }

  const commentSessions = new Map<string, CommentSessionState>();
  // A relaunch that repeats its reading-guide comments finds them already in a restored review.
  const restoredCommentThreads = conversation?.getThreads(currentCommentSelection) ?? [];
  const initialCommentThreads = mergeCommentImports(
    restoredCommentThreads,
    initialCommentImports,
  ).threads.map((thread) => ({
    ...thread,
    ...(initialNamedReview && !thread.capture
      ? {
          capture: {
            version: initialNamedReview.metadata.version,
            patchDigest: initialNamedReview.metadata.patchDigest,
          },
        }
      : {}),
  }));
  if (initialCommentThreads.length > 0) {
    commentSessions.set(createCommentSessionKey(currentCommentSelection), {
      threads: initialCommentThreads,
      version: 1,
      appliedOps: conversation?.getAppliedOps(currentCommentSelection) ?? [],
    });
    conversation?.update(
      currentCommentSelection,
      restoredCommentThreads,
      initialCommentThreads,
      'agent',
    );
  }

  function getCommentSelectionFromQuery(query: Record<string, unknown>): DiffSelection {
    if (typeof query.review === 'string') {
      const review = namedReviews.get(query.review);
      if (!review) throw new NamedReviewError('Named review not found', 404);
      return review.selection;
    }
    const hasBase = typeof query.base === 'string';
    const hasTarget = typeof query.target === 'string';
    const hasBaseMode = typeof query.baseMode === 'string';

    if (!hasBase && !hasTarget && !hasBaseMode) {
      return currentCommentSelection;
    }

    return createDiffSelection(
      hasBase ? (query.base as string) : currentCommentSelection.baseCommitish,
      hasTarget ? (query.target as string) : currentCommentSelection.targetCommitish,
      hasBaseMode
        ? parseBaseMode(query.baseMode)
        : hasBase || hasTarget
          ? undefined
          : currentCommentSelection.baseMode,
    );
  }

  // Never silently fall back to another task for a misspelled review name.
  app.use('/api', (req, res, next) => {
    if (req.query.review !== undefined) {
      try {
        if (typeof req.query.review !== 'string')
          throw new NamedReviewError('Expected one review name', 400);
        if (!namedReviews.get(req.query.review))
          throw new NamedReviewError('Named review not found', 404);
      } catch (error) {
        res
          .status(error instanceof NamedReviewError ? error.status : 400)
          .json({ error: error instanceof Error ? error.message : 'Invalid review name' });
        return;
      }
    }
    next();
  });

  function describeNamedReview(review: NamedReviewState) {
    const snapshot = conversation
      ?.snapshot()
      .reviews.find((entry) => diffSelectionsEqual(entry.selection, review.selection));
    return { reviewId: snapshot?.id, ...review.metadata };
  }

  function reviewError(res: express.Response, error: unknown) {
    res.status(error instanceof NamedReviewError ? error.status : 400).json({
      error: error instanceof Error ? error.message : 'Invalid capture',
      ...(error instanceof NamedReviewError && error.current ? { current: error.current } : {}),
    });
  }

  app.get('/api/reviews/:name', (req, res) => {
    try {
      const version = req.query.version === undefined ? undefined : Number(req.query.version);
      const review = namedReviews.get(req.params.name, version);
      if (!review) throw new NamedReviewError('Named review capture not found', 404);
      res.setHeader('Cache-Control', 'no-store');
      res.json({ ...describeNamedReview(review), files: review.capture.files });
    } catch (error) {
      reviewError(res, error);
    }
  });

  app.post('/api/reviews', (req, res) => {
    try {
      if (!conversation) throw new NamedReviewError('Named reviews require conversation mode', 400);
      const input = req.body as { name?: unknown; capture?: unknown; inbox?: unknown } | null;
      if (!input || typeof input.name !== 'string')
        throw new NamedReviewError('Expected review name and capture', 400);
      // null: the creator has no inbox, so the launching session must not receive this review.
      const owner =
        input.inbox === undefined || input.inbox === null
          ? input.inbox
          : parseInboxTarget(input.inbox);
      if (owner === undefined && input.inbox !== undefined)
        throw new NamedReviewError(
          'Expected inbox with sessionId, socket, and optional token',
          400,
        );
      if (owner && !isLocalControl(req))
        throw new NamedReviewError('Inbox targets require the local control socket', 403);
      const capture = validateCapture(input.capture);
      parser.parseStdinDiff(capture.patch);
      const review = createNamedReview(input.name, capture);
      conversation.setCapture(review.selection, review.metadata);
      const described = describeNamedReview(review);
      if (owner !== undefined && described.reviewId) inbox?.setOwner(described.reviewId, owner);
      res.json({ ...described, updated: true });
      fileWatcher.broadcast({
        type: 'reviewCaptureChanged',
        reviewName: review.metadata.name,
        timestamp: new Date().toISOString(),
      });
    } catch (error) {
      reviewError(res, error);
    }
  });

  /**
   * Replaces a named review's capture when `expectedVersion` is still its version, carries its
   * threads to the new capture, and tells open pages.
   */
  function updateNamedCapture(name: string, expectedVersion: number, capture: ReviewCapture) {
    parser.parseStdinDiff(capture.patch);
    const previous = namedReviews.get(name);
    const { review, changed } = namedReviews.update(name, expectedVersion, capture);
    if (changed && previous) carryThreads(previous, review);
    // An identical patch keeps its version and verdict but may come from new commits.
    if (
      changed ||
      review.metadata.baseCommit !== previous?.metadata.baseCommit ||
      review.metadata.targetCommit !== previous?.metadata.targetCommit
    ) {
      conversation?.setCapture(review.selection, review.metadata);
      if (currentSelection.reviewName === review.metadata.name) {
        currentSelection = review.selection;
        currentCommentSelection = review.selection;
      }
      fileWatcher.broadcast({
        type: 'reviewCaptureChanged',
        reviewName: review.metadata.name,
        timestamp: new Date().toISOString(),
      });
    }
    if (changed)
      fileWatcher.broadcast({ type: 'approvalChanged', timestamp: new Date().toISOString() });
    return { review, changed };
  }

  app.post('/api/reviews/:name/capture', (req, res) => {
    try {
      const input = req.body as { expectedVersion?: unknown; capture?: unknown } | null;
      if (!input || typeof input.expectedVersion !== 'number')
        throw new NamedReviewError('Expected expectedVersion and capture', 400);
      const { review, changed } = updateNamedCapture(
        req.params.name,
        input.expectedVersion,
        validateCapture(input.capture),
      );
      res.json({ ...describeNamedReview(review), updated: changed });
    } catch (error) {
      reviewError(res, error);
    }
  });

  /**
   * Moves each line thread anchored to the previous capture whose hunk the new capture keeps
   * unchanged to its new line numbers and capture, so it no longer reads as outdated, and each file
   * thread whose file the new capture still changes. Threads on edited hunks, removed files and
   * older captures, and review-scope threads, keep their capture.
   */
  function carryThreads(previous: NamedReviewState, current: NamedReviewState): void {
    const session = getOrCreateCommentSession(current.selection);
    const carry = carryLineRange(previous.capture.patch, current.capture.patch);
    const capture = {
      version: current.metadata.version,
      patchDigest: current.metadata.patchDigest,
    };
    const previousThreads = session.threads;
    const currentPaths = new Set(current.capture.files.map((file) => file.path));
    let carried = false;
    const nextThreads = previousThreads.map((thread): DiffCommentThread => {
      if (thread.capture?.version !== previous.metadata.version || thread.scope === 'review')
        return thread;
      if (thread.scope === 'file') {
        if (!currentPaths.has(thread.filePath)) return thread;
        carried = true;
        return { ...thread, capture };
      }
      const line = carry(thread.filePath, thread.position.side, thread.position.line);
      if (line === undefined) return thread;
      carried = true;
      return { ...thread, capture, position: { ...thread.position, line } };
    });
    if (!carried) return;
    session.threads = nextThreads;
    session.version += 1;
    conversation?.update(current.selection, previousThreads, nextThreads, 'agent');
    broadcastCommentsChanged(current.selection);
  }

  /**
   * Points the server's own references to a renamed named review at its new selection, or drops
   * them after a delete. The delete route replaces the default view itself.
   */
  function retargetNamedReview(name: string, to: DiffSelection | undefined): void {
    if (to && currentCommentSelection.reviewName === name) {
      currentSelection = to;
      currentCommentSelection = to;
    }
    if (launch?.reviewName === name) launch = to;
    if (commentImportSelection?.reviewName === name) commentImportSelection = to;
    const sessionKey = createCommentSessionKey(createDiffSelection('', '', undefined, name));
    const session = commentSessions.get(sessionKey);
    commentSessions.delete(sessionKey);
    if (to && session) commentSessions.set(createCommentSessionKey(to), session);
  }

  app.post('/api/reviews/:name/rename', (req, res) => {
    try {
      const input = req.body as { name?: unknown } | null;
      if (!input || typeof input.name !== 'string')
        throw new NamedReviewError('Expected the new review name', 400);
      const previous = namedReviews.get(req.params.name);
      if (!previous || !conversation)
        throw new NamedReviewError(`Review "${req.params.name}" does not exist`, 404);
      // A review an earlier server saved under the new name and this patch would be overwritten.
      const target = savedReviewKey(
        repositoryId,
        { ...previous.selection, reviewName: input.name },
        previous.metadata,
      );
      if (target && reviewStore?.has(target))
        throw new NamedReviewError(`Review "${input.name}" already exists`, 409);
      const review = namedReviews.rename(previous.metadata.name, input.name);
      // The review.renamed event saves the review under its new name and removes the old file.
      conversation.rename(previous.metadata.name, review.selection, review.metadata);
      retargetNamedReview(previous.metadata.name, review.selection);
      res.json(describeNamedReview(review));
      fileWatcher.broadcast({
        type: 'reviewRenamed',
        previousName: previous.metadata.name,
        reviewName: review.metadata.name,
        timestamp: new Date().toISOString(),
      });
    } catch (error) {
      reviewError(res, error);
    }
  });

  // The default view after deleting the review it showed: the uncommitted changes, resolved the
  // way /api/diff resolves them, or a stdin server's own patch. A repository with no commits has
  // no HEAD to resolve, so its view stays unresolved.
  async function defaultSelectionAfterDelete(): Promise<{
    selection: DiffSelection;
    commentSelection: DiffSelection;
  }> {
    const selection = options.stdinDiff ? initialSelection : createDiffSelection('HEAD', '.');
    if (!options.stdinDiff && !(await parser.validateCommit('HEAD')))
      return { selection, commentSelection: selection };
    const diff = options.stdinDiff
      ? initialDiffData
      : await parser.parseDiff(selection, false, options.contextLines);
    return {
      selection,
      commentSelection: createResolvedCommentSelection(diff, selection, Boolean(options.stdinDiff)),
    };
  }

  app.delete('/api/reviews/:name', async (req, res) => {
    try {
      const shown = currentCommentSelection.reviewName === req.params.name;
      const fallback = shown ? await defaultSelectionAfterDelete() : undefined;
      const review = namedReviews.get(req.params.name);
      if (!review || !conversation)
        throw new NamedReviewError(`Review "${req.params.name}" does not exist`, 404);
      const { name } = review.metadata;
      // A recapture whose save failed leaves the previous capture's file; both go.
      const savedKey = reviewKey(review.selection);
      namedReviews.delete(name);
      const reviewId = conversation.delete(review.selection);
      const savedKeys = new Set([savedKey, savedReviewKeys.get(reviewId)]);
      retargetNamedReview(name, undefined);
      if (fallback && currentCommentSelection.reviewName === name) {
        currentSelection = fallback.selection;
        currentCommentSelection = fallback.commentSelection;
      }
      savedReviewKeys.delete(reviewId);
      unsavedReviews.delete(reviewId);
      if (reviewStore && storeServer)
        for (const key of savedKeys) if (key) reviewStore.remove(key, storeServer.owner);
      res.json({ reviewId, name, deleted: true });
      fileWatcher.broadcast({
        type: 'reviewDeleted',
        reviewName: name,
        timestamp: new Date().toISOString(),
      });
    } catch (error) {
      reviewError(res, error);
    }
  });

  app.post('/api/reviews/:name/withdraw', (req, res) => {
    try {
      const input = req.body as { reason?: unknown } | null;
      const reason = typeof input?.reason === 'string' ? input.reason.trim() : '';
      if (!reason || reason.length > 4000)
        throw new NamedReviewError('Expected a reason of 1 to 4000 characters', 400);
      const review = namedReviews.get(req.params.name);
      if (!review || !conversation)
        throw new NamedReviewError(`Review "${req.params.name}" does not exist`, 404);
      const withdrawal = conversation.withdraw(review.selection, review.metadata, reason);
      const { reviewId } = describeNamedReview(review);
      res.json({ reviewId, name: review.metadata.name, withdrawal });
      // Pages reread the snapshot, which carries the withdrawal, and the verdict it now refuses.
      fileWatcher.broadcast({ type: 'approvalChanged', timestamp: new Date().toISOString() });
    } catch (error) {
      reviewError(res, error);
    }
  });

  function getOrCreateCommentSession(selection: DiffSelection): CommentSessionState {
    const key = createCommentSessionKey(selection);
    const existing = commentSessions.get(key);
    if (existing) {
      return existing;
    }

    // A review an earlier server saved opens with its comments.
    const threads = conversation?.getThreads(selection) ?? [];
    const nextSession: CommentSessionState = {
      threads,
      version: threads.length > 0 ? 1 : 0,
      appliedOps: conversation?.getAppliedOps(selection) ?? [],
    };
    commentSessions.set(key, nextSession);
    return nextSession;
  }

  app.get('/api/diff', async (req, res) => {
    const ignoreWhitespace = req.query.ignoreWhitespace === 'true';
    const hasBase = typeof req.query.base === 'string';
    const hasTarget = typeof req.query.target === 'string';
    const hasBaseMode = typeof req.query.baseMode === 'string';
    const namedReview =
      typeof req.query.review === 'string'
        ? namedReviews.get(req.query.review)
        : !hasBase && !hasTarget && !hasBaseMode && currentSelection.reviewName
          ? namedReviews.get(currentSelection.reviewName)
          : undefined;
    // since=N: which hunks of the named review changed since its capture version N.
    let delta: DiffResponse['delta'];
    if (typeof req.query.since === 'string') {
      try {
        if (!namedReview) throw new NamedReviewError('since applies only to a named review', 400);
        const since = Number(req.query.since);
        const earlier = namedReviews.get(namedReview.metadata.name, since);
        if (!earlier) throw new NamedReviewError('Named review capture version not found', 404);
        delta = { since, ...captureDelta(earlier.capture.patch, namedReview.capture.patch) };
      } catch (error) {
        reviewError(res, error);
        return;
      }
    }
    const requestedSelection =
      namedReview?.selection ??
      createDiffSelection(
        hasBase ? (req.query.base as string) : currentSelection.baseCommitish,
        hasTarget ? (req.query.target as string) : currentSelection.targetCommitish,
        hasBaseMode
          ? parseBaseMode(req.query.baseMode)
          : hasBase || hasTarget
            ? undefined
            : currentSelection.baseMode,
      );
    const shouldIncludeCommentImports =
      initialCommentImports.length > 0 &&
      (Boolean(options.stdinDiff) ||
        diffSelectionsEqual(requestedSelection, commentImportSelection));

    let responseDiffData = initialDiffData;
    if (namedReview) {
      responseDiffData = await parseNamedDiff(namedReview);
    } else if (!options.stdinDiff) {
      // Retained reviews already have a resolved base. Keep their original
      // mode for comment identity while calculating the saved comparison directly.
      const calculationSelection =
        req.query.retainedReview === '1'
          ? createDiffSelection(
              requestedSelection.baseCommitish,
              requestedSelection.targetCommitish,
            )
          : requestedSelection;
      const cacheKey = createDiffCacheKey(calculationSelection, ignoreWhitespace);
      const cached = getCachedDiffResponse(diffDataCache, cacheKey);
      if (cached) {
        responseDiffData = cached;
      } else {
        try {
          responseDiffData = await parser.parseDiff(
            calculationSelection,
            ignoreWhitespace,
            options.contextLines,
          );
        } catch (error) {
          console.error('Error fetching diff:', error);
          res.status(500).json({
            error: error instanceof Error ? error.message : 'Failed to fetch diff',
          });
          return;
        }
        setCachedDiffResponse(diffDataCache, cacheKey, responseDiffData);
        generatedStatusCache.clear();
      }
    }

    currentSelection = requestedSelection;

    // Other requests change currentCommentSelection while this one awaits below.
    const responseSelection = createResolvedCommentSelection(
      responseDiffData,
      requestedSelection,
      Boolean(options.stdinDiff),
    );
    currentCommentSelection = responseSelection;

    await trackWorkingTreeReview(requestedSelection, responseSelection, responseDiffData);
    seedCommittedSummary(responseSelection, responseDiffData);

    const baseCommitish =
      responseDiffData.baseCommitish ?? (options.stdinDiff ? 'stdin' : undefined);
    const targetCommitish =
      responseDiffData.targetCommitish ?? (options.stdinDiff ? 'stdin' : undefined);
    const requestedBaseCommitish =
      responseDiffData.requestedBaseCommitish ??
      (requestedSelection.baseCommitish || (options.stdinDiff ? 'stdin' : undefined));
    const requestedTargetCommitish =
      responseDiffData.requestedTargetCommitish ??
      (requestedSelection.targetCommitish || (options.stdinDiff ? 'stdin' : undefined));
    const requestedBaseMode = responseDiffData.requestedBaseMode ?? requestedSelection.baseMode;

    // A config.json the user broke by hand blocks the diff; the message names
    // the file so the page can say what to fix.
    let autoViewedPatterns: string[];
    try {
      ({ autoViewedPatterns } = await readUserConfig());
    } catch (error) {
      res.status(500).json({ error: (error as Error).message });
      return;
    }

    const reviewedVersion = namedReview
      ? conversation?.getReviewedVersion(namedReview.selection)
      : undefined;
    res.json({
      ...responseDiffData,
      ...(delta ? { delta } : {}),
      ...(reviewedVersion ? { reviewedVersion } : {}),
      ignoreWhitespace,
      openInEditorAvailable: editorAvailable,
      editable: isEditable(responseSelection),
      updateCheckDisabledBy,
      baseCommitish,
      targetCommitish,
      requestedBaseCommitish,
      requestedTargetCommitish,
      requestedBaseMode,
      ...(cleanSelection && diffSelectionsEqual(cleanSelection, responseSelection)
        ? { clearComments: true }
        : {}),
      shipIt: options.shipIt,
      repositoryId,
      reviewContext: await currentReviewContext(),
      title: options.title,
      commentImports: shouldIncludeCommentImports ? initialCommentImports : undefined,
      commentImportId: shouldIncludeCommentImports ? commentImportId : undefined,
      stdinDiffDigest: namedReview ? undefined : stdinDiffDigest,
      autoViewedPatterns,
    });
  });

  app.get(/^\/api\/generated-status\/(.*)$/, async (req, res) => {
    if (typeof req.query.review === 'string') {
      res.status(404).json({ error: 'Generated status is not available for a frozen capture' });
      return;
    }
    if (options.stdinDiff) {
      res.status(400).json({ error: 'Generated status is not available for stdin diff' });
      return;
    }

    try {
      const filepathResult = parseRepositoryRelativePath(req.params[0]);
      if (!filepathResult.ok) {
        res.status(400).json({ error: filepathResult.error });
        return;
      }
      const normalizedFilepath = filepathResult.path;

      const ref = (req.query.ref as string) || currentSelection.targetCommitish || 'HEAD';
      const cacheKey = `${ref}:${normalizedFilepath}`;
      const now = Date.now();
      const cached = generatedStatusCache.get(cacheKey);
      if (cached && cached.expiresAt > now) {
        res.json(cached.value);
        return;
      }

      const status = await parser.getGeneratedStatus(normalizedFilepath, ref);
      const response: GeneratedStatusResponse = {
        path: normalizedFilepath,
        ref,
        ...status,
      };
      generatedStatusCache.set(cacheKey, {
        value: response,
        expiresAt: now + GENERATED_STATUS_CACHE_TTL_MS,
      });

      res.json(response);
    } catch (error) {
      console.error('Error fetching generated status:', error);
      res.status(500).json({ error: 'Failed to get generated status' });
    }
  });

  // Get available revisions for revision selector
  app.get('/api/revisions', async (_req, res) => {
    if (currentSelection.reviewName && currentSelection.baseCommitish === 'unborn') {
      res.json({
        specialOptions: [],
        branches: [],
        commits: [],
        ...(launch ? { launch } : {}),
      } satisfies RevisionsResponse);
      return;
    }
    if (options.stdinDiff) {
      res.status(400).json({ error: 'Revision selection not available for stdin diff' });
      return;
    }

    try {
      const { branches, commits, originDefaultBranch, resolvedBase, resolvedTarget } =
        await parser.getRevisionOptions(
          currentSelection.baseCommitish,
          currentSelection.targetCommitish,
        );

      const response: RevisionsResponse = {
        specialOptions: [
          { value: '.', label: 'All Uncommitted Changes' },
          { value: 'staged', label: 'Staging Area' },
          { value: 'working', label: 'Working Directory' },
        ],
        branches,
        commits,
        originDefaultBranch,
        resolvedBase,
        resolvedTarget,
        ...(launch ? { launch } : {}),
      };

      res.json(response);
    } catch (error) {
      console.error('Error fetching revisions:', error);
      res.status(500).json({ error: 'Failed to fetch revisions' });
    }
  });

  app.get(/^\/api\/line-count\/(.*)$/, async (req, res) => {
    try {
      if (typeof req.query.review === 'string') {
        res.status(404).json({ error: 'Extra context is not available for a frozen capture' });
        return;
      }
      if (options.stdinDiff) {
        res.status(404).json({ error: 'Line count not available for stdin diff' });
        return;
      }

      const filepathResult = parseRepositoryRelativePath(req.params[0]);
      if (!filepathResult.ok) {
        res.status(400).json({ error: filepathResult.error });
        return;
      }
      const filepath = filepathResult.path;
      const oldRef = req.query.oldRef as string | undefined;
      const oldPathResult = req.query.oldPath
        ? parseRepositoryRelativePath(req.query.oldPath)
        : { ok: true as const, path: filepath };
      if (!oldPathResult.ok) {
        res.status(400).json({ error: oldPathResult.error });
        return;
      }
      const newRef = req.query.newRef as string | undefined;
      const oldPath = oldPathResult.path;

      const result: { oldLineCount?: number; newLineCount?: number } = {};

      if (oldRef) {
        try {
          result.oldLineCount = await parser.getLineCount(oldPath, oldRef);
        } catch {
          result.oldLineCount = 0;
        }
      }
      if (newRef) {
        try {
          result.newLineCount = await parser.getLineCount(filepath, newRef);
        } catch {
          result.newLineCount = 0;
        }
      }

      res.json(result);
    } catch (error) {
      console.error('Error fetching line count:', error);
      res.status(500).json({ error: 'Failed to get line count' });
    }
  });

  app.get(/^\/api\/blob\/(.*)$/, async (req, res) => {
    try {
      const filepathResult = parseRepositoryRelativePath(req.params[0]);
      if (!filepathResult.ok) {
        res.status(400).json({ error: filepathResult.error });
        return;
      }
      const filepath = filepathResult.path;
      let blob: Buffer;
      if (typeof req.query.review === 'string') {
        // A review shows its capture: each side comes from its index blobs and its patch.
        const side = req.query.side;
        if (side !== 'old' && side !== 'new') {
          res.status(400).json({ error: 'Expected side=old or side=new for a review' });
          return;
        }
        const version = req.query.version === undefined ? undefined : Number(req.query.version);
        const review = namedReviews.get(req.query.review, version);
        if (!review) {
          res.status(404).json({ error: 'Named review capture not found' });
          return;
        }
        blob = await capturedFileContent(review.capture, filepath, side);
      } else if (options.stdinDiff) {
        res.status(404).json({ error: 'Blob content not available for stdin diff' });
        return;
      } else {
        blob = await parser.getBlobContent(filepath, (req.query.ref as string) || 'HEAD');
      }

      // Determine content type based on file extension
      const ext = getFileExtension(filepath);
      const contentTypes: { [key: string]: string } = {
        jpg: 'image/jpeg',
        jpeg: 'image/jpeg',
        png: 'image/png',
        gif: 'image/gif',
        bmp: 'image/bmp',
        svg: 'image/svg+xml',
        webp: 'image/webp',
        ico: 'image/x-icon',
        tiff: 'image/tiff',
        tif: 'image/tiff',
        avif: 'image/avif',
        heic: 'image/heic',
        heif: 'image/heif',
        webm: 'video/webm',
      };

      const contentType = contentTypes[ext || ''] || 'application/octet-stream';

      res.setHeader('Content-Type', contentType);
      // A blob opened as a document must not acquire the review application's origin or scripts.
      res.setHeader(
        'Content-Security-Policy',
        "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:",
      );
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
      res.send(blob);
    } catch (error) {
      console.error('Error fetching blob:', error);
      res.status(404).json({ error: 'File not found' });
    }
  });

  async function readDependencyFile(path: string): Promise<Buffer> {
    const absolute = await realpath(resolve(repositoryPath, path));
    if (!absolute.startsWith(`${repositoryPath}${sep}`))
      throw new Error('File path outside repository');
    return readFile(absolute);
  }

  registerLanguageServerRoutes(app, {
    languageServer,
    parsePath: parseRepositoryRelativePath,
    async readContent({ path, buffer, review, version, ref }) {
      if (buffer !== undefined) return buffer;
      if (review !== undefined) {
        const state = namedReviews.get(review, version);
        if (!state) throw new Error('Named review capture not found');
        return (await capturedFileContent(state.capture, path, 'new')).toString('utf8');
      }
      if (typeof ref !== 'string') throw new Error('Expected a review or a ref');
      return (await parser.getBlobContent(path, ref)).toString('utf8');
    },
  });

  /** Whether the browser may edit working-tree files from the tab of `selection`. */
  function isEditable(selection: DiffSelection): boolean {
    if (!repositoryTools) return false;
    return (
      selection.reviewName === undefined || namedReviews.get(selection.reviewName) !== undefined
    );
  }

  /** Whether `selection` shows the working tree, so that a save changes what the tab shows. */
  function showsWorkingTree(selection: DiffSelection): boolean {
    if (selection.reviewName !== undefined)
      return namedReviews.get(selection.reviewName)?.capture.source === 'worktree';
    return selection.targetCommitish === '.' || selection.targetCommitish === 'working';
  }

  /** The content of `path` that the tab of `selection` shows; undefined when it shows none. */
  async function reviewedContent(selection: DiffSelection, path: string) {
    try {
      const content =
        selection.reviewName !== undefined
          ? await capturedFileContent(namedReviews.get(selection.reviewName)!.capture, path, 'new')
          : await parser.getBlobContent(path, selection.targetCommitish);
      return content.toString('utf8');
    } catch {
      return undefined;
    }
  }

  /** A capture of `path` from HEAD to the working tree, untracked or not. */
  function captureFile(path: string) {
    return captureWorkingTree({
      cwd: repositoryPath,
      pathspecs: [`:(literal)${path}`],
      includeUntracked: true,
    });
  }

  registerWorktreeFileRoutes(app, {
    root: repositoryPath,
    parsePath: parseRepositoryRelativePath,
    canEdit: (request) =>
      isEditable(getCommentSelectionFromQuery(request.query as Record<string, unknown>)),
    // A named review can hold some of a file's changes, or the file can have changed since its
    // capture; a save then puts the file's full changes in the review. A tab of commits or a
    // patch keeps its content, so it says only whether the disk holds other content.
    async describe(path, content, request) {
      const selection = getCommentSelectionFromQuery(request.query as Record<string, unknown>);
      if (!showsWorkingTree(selection)) {
        const reviewed = await reviewedContent(selection, path);
        return {
          showsWorkingTree: false,
          captureDiffers: reviewed !== undefined && reviewed !== content,
        };
      }
      if (selection.reviewName === undefined) return { showsWorkingTree: true };
      const { capture } = namedReviews.get(selection.reviewName)!;
      return {
        showsWorkingTree: true,
        captureDiffers:
          capturedFileSection(capture, path) !== capturedFileSection(await captureFile(path), path),
      };
    },
    // A named review takes the saved file's new changes in place of its old ones, unless HEAD
    // moved since its capture or it does not show the working tree: the agent then moves the
    // change or updates the review itself.
    async onSaved({ path, before, after, request }) {
      // The watcher drops cached diffs only after its delay; the editor reloads the diff at once.
      invalidateCache();
      const selection = getCommentSelectionFromQuery(request.query as Record<string, unknown>);
      let recapture: { capture?: NamedReviewMetadata; recaptureSkipped?: RecaptureSkipped } = {};
      if (!showsWorkingTree(selection)) recapture = { recaptureSkipped: 'not-working-tree' };
      else if (selection.reviewName !== undefined) {
        const state = namedReviews.get(selection.reviewName)!;
        const fresh = await captureFile(path);
        if (fresh.baseCommit !== state.capture.baseCommit)
          recapture = { recaptureSkipped: 'head-moved' };
        else {
          const { review } = updateNamedCapture(
            state.metadata.name,
            state.metadata.version,
            replaceCapturedFile(state.capture, path, fresh),
          );
          recapture = { capture: review.metadata };
        }
      }
      conversation?.recordFileEdit(selection, {
        file: path,
        patch: createPatch(path, before, after, 'before', 'saved by the reviewer'),
        ...recapture,
      });
      return recapture;
    },
  });

  // The working-tree content of a repository file, for code the diff does not show. Git ignores
  // node_modules, but a definition often lands in a dependency's declarations, so the
  // TypeScript and JavaScript files there are readable too.
  app.get(/^\/api\/file\/(.*)$/, async (req, res) => {
    const filepathResult = parseRepositoryRelativePath(req.params[0]);
    if (!filepathResult.ok) {
      res.status(400).json({ error: filepathResult.error });
      return;
    }
    const path = filepathResult.path;
    try {
      const content =
        isLspPath(path) && path.split('/').includes('node_modules')
          ? await readDependencyFile(path)
          : await parser.getBlobContent(path, '.');
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.send(content);
    } catch {
      res.status(404).json({ error: 'File not found' });
    }
  });

  function normalizeLineValue(line: unknown): NonNullable<DiffCommentThread['position']>['line'] {
    if (Array.isArray(line) && line.length === 2) {
      const start = line[0] as unknown;
      const end = line[1] as unknown;
      if (
        typeof start === 'number' &&
        typeof end === 'number' &&
        Number.isInteger(start) &&
        Number.isInteger(end) &&
        start > 0 &&
        end > 0 &&
        start <= end
      ) {
        return { start, end };
      }
    }

    if (typeof line === 'number' && Number.isInteger(line) && line > 0) {
      return line;
    }

    return 1;
  }

  function normalizeComment(comment: Comment): DiffCommentThread {
    const now = new Date().toISOString();
    const timestamp = typeof comment.timestamp === 'string' ? comment.timestamp : now;
    const threadId =
      typeof comment.id === 'string' && comment.id.length > 0
        ? comment.id
        : createHash('sha256').update(JSON.stringify(comment)).digest('hex').slice(0, 12);
    const filePath =
      typeof comment.file === 'string' && comment.file.length > 0 ? comment.file : '<unknown file>';

    return {
      id: threadId,
      filePath,
      createdAt: timestamp,
      updatedAt: timestamp,
      position: {
        side: comment.side ?? 'new',
        line: normalizeLineValue(comment.line),
      },
      codeSnapshot:
        typeof comment.codeContent === 'string'
          ? {
              content: comment.codeContent,
            }
          : undefined,
      messages: [
        {
          id: threadId,
          body: comment.body,
          author: comment.author,
          createdAt: timestamp,
          updatedAt: timestamp,
        },
      ],
    };
  }

  function normalizeThreadPayload(thread: CommentThread | DiffCommentThread): DiffCommentThread {
    if (thread.scope === 'review') {
      return {
        id: thread.id,
        scope: 'review',
        createdAt: thread.createdAt,
        updatedAt: thread.updatedAt,
        messages: thread.messages,
        resolution: thread.resolution,
        isQuestion: thread.isQuestion,
        capture: thread.capture,
      };
    }
    if (thread.scope === 'file') {
      return {
        id: thread.id,
        scope: 'file',
        filePath: 'filePath' in thread ? thread.filePath : thread.file,
        createdAt: thread.createdAt,
        updatedAt: thread.updatedAt,
        messages: thread.messages,
        resolution: thread.resolution,
        isQuestion: thread.isQuestion,
        capture: thread.capture,
      };
    }
    if ('filePath' in thread && 'position' in thread) {
      return thread;
    }

    const threadId =
      typeof thread.id === 'string' && thread.id.length > 0
        ? thread.id
        : createHash('sha256').update(JSON.stringify(thread)).digest('hex').slice(0, 12);
    const now = new Date().toISOString();
    const messages =
      Array.isArray(thread.messages) && thread.messages.length > 0
        ? thread.messages.map((message, index) => ({
            id:
              typeof message.id === 'string' && message.id.length > 0
                ? message.id
                : `${threadId}:${index}`,
            body: message.body,
            author: message.author,
            origin: message.origin,
            intent: message.intent,
            createdAt: message.createdAt || thread.createdAt || now,
            updatedAt: message.updatedAt || message.createdAt || thread.updatedAt || now,
          }))
        : [
            {
              id: threadId,
              body: '',
              createdAt: thread.createdAt || now,
              updatedAt: thread.updatedAt || thread.createdAt || now,
            },
          ];
    const firstMessage = messages[0];
    const lastMessage = messages[messages.length - 1];

    return {
      id: threadId,
      capture: thread.capture,
      resolution: thread.resolution,
      isQuestion: thread.isQuestion,
      filePath:
        typeof thread.file === 'string' && thread.file.length > 0 ? thread.file : '<unknown file>',
      createdAt: thread.createdAt || firstMessage?.createdAt || now,
      updatedAt: thread.updatedAt || lastMessage?.updatedAt || thread.createdAt || now,
      position: {
        side: thread.side ?? 'new',
        line: normalizeLineValue(thread.line),
      },
      codeSnapshot:
        typeof thread.codeContent === 'string'
          ? {
              content: thread.codeContent,
            }
          : undefined,
      messages,
    };
  }

  function parseCommentsPayload(body: unknown): DiffCommentThread[] {
    const payload = body as {
      comments?: Comment[];
      threads?: Array<CommentThread | DiffCommentThread>;
    };

    if (Array.isArray(payload.threads)) {
      return payload.threads.map(normalizeThreadPayload);
    }

    if (Array.isArray(payload.comments)) {
      return payload.comments.map(normalizeComment);
    }

    throw new Error('Expected threads or comments');
  }

  // A saved thread keeps its server anchor; a new thread must name a retained capture.
  function resolveThreadCapture(
    selection: DiffSelection,
    thread: DiffCommentThread,
    anchorCapture?: DiffCommentThread['capture'],
  ): DiffCommentThread['capture'] {
    if (!selection.reviewName) return undefined;
    const saved = getOrCreateCommentSession(selection).threads.find(
      (existing) => existing.id === thread.id,
    )?.capture;
    if (saved) return saved;
    // Each lookup deep-copies the whole capture, so saved threads must not reach it.
    const capture = namedReviews.get(selection.reviewName)?.metadata;
    if (!capture) return undefined;
    const requested = thread.capture ??
      anchorCapture ?? {
        version: capture.version,
        patchDigest: capture.patchDigest,
      };
    const original = namedReviews.get(selection.reviewName, requested.version);
    if (!original || original.metadata.patchDigest !== requested.patchDigest) {
      throw new Error('Comment capture is unavailable');
    }
    return {
      version: original.metadata.version,
      patchDigest: original.metadata.patchDigest,
    };
  }

  // Orders a review's comment snapshots as `<server instance>:<sequence>`. The conversation
  // cursor advances with every comment and progress event; without conversations only comment
  // changes reach a snapshot, so the comment version counts them.
  const snapshotCursor = (session: CommentSessionState) =>
    conversation?.cursor ?? `${liveServerId}:${session.version}`;

  function broadcastCommentsChanged(selection: DiffSelection): void {
    fileWatcher.broadcast({
      type: 'commentsChanged',
      version: getOrCreateCommentSession(selection).version,
      timestamp: new Date().toISOString(),
    });
  }

  function updateCommentSession(
    selection: DiffSelection,
    nextThreads: DiffCommentThread[],
    origin: 'user' | 'agent' = 'user',
    anchorCapture?: DiffCommentThread['capture'],
    announce = true,
  ): boolean {
    const session = getOrCreateCommentSession(selection);
    // Progress is agent state: the conversation store saves and restores it, and browser payloads
    // never set or overwrite it.
    nextThreads = nextThreads.map((thread) => {
      return {
        ...thread,
        capture: resolveThreadCapture(selection, thread, anchorCapture),
        messages: thread.messages.map((message) => ({ ...message, progress: undefined })),
      };
    });
    const previous = JSON.stringify(session.threads);
    const next = JSON.stringify(nextThreads);
    const previousThreads = session.threads;
    session.threads = nextThreads;

    if (previous === next) {
      return false;
    }

    session.version += 1;
    conversation?.update(selection, previousThreads, nextThreads, origin);
    if (announce) broadcastCommentsChanged(selection);
    return true;
  }

  if (conversation) {
    registerConversationRoutes(
      app,
      conversation,
      (selection, threads) => {
        updateCommentSession(selection, threads, 'agent');
      },
      broadcastCommentsChanged,
      presence,
      storeStatus,
      options.agent,
    );
  }

  function storeStatus(): ReviewStoreStatus | undefined {
    if (!reviewStore) return undefined;
    // Only reviews whose current key another server holds: a recapture can free one.
    const memoryOnly = (conversation?.snapshot().reviews ?? [])
      .filter((review) => {
        const key = reviewKey(review.selection);
        return key !== undefined && ownedElsewhere.has(key);
      })
      .map((review) => reviewLabel(review.selection));
    const error = [
      saveError,
      reviewStore.heartbeatError,
      cleanupError,
      memoryOnly.length
        ? `kept in memory only because another running gavel server saves them: ${memoryOnly.join(', ')}`
        : undefined,
    ]
      .filter(Boolean)
      .join('; ');
    return { directory: reviewStore.directory, ...(error ? { error } : {}) };
  }

  function getReviewSummary(selection: DiffSelection): ReviewSummary {
    return (
      conversation?.getSummary(selection) ??
      summaries.get(getDiffSelectionKey(selection)) ??
      emptyReviewSummary()
    );
  }

  function seedSummary(
    selection: DiffSelection,
    commitMessage: string,
    rationale: string,
    fromCommit = false,
  ): void {
    const previous = getReviewSummary(selection);
    // Saved edits, including an intentional clear, always take precedence over a seeded summary.
    if (previous.version !== 0 || previous.commitMessage || previous.rationale) return;
    const summary: ReviewSummary = {
      commitMessage,
      rationale,
      version: 1,
      updatedAt: new Date().toISOString(),
      ...(fromCommit ? { fromCommit: true as const } : {}),
    };
    summaries.set(getDiffSelectionKey(selection), summary);
    conversation?.setSummary(selection, summary);
  }

  function seedCommittedSummary(selection: DiffSelection, diff: DiffResponse): void {
    if (selection.reviewName || diff.targetCommitMessage === undefined) return;
    seedSummary(selection, diff.targetCommitMessage, '', true);
  }

  function isLiveWorkingTreeSelection(selection: DiffSelection): boolean {
    return (
      !options.stdinDiff && !selection.reviewName && isWorkingTreeTarget(selection.targetCommitish)
    );
  }

  async function trackWorkingTreeReview(
    requested: DiffSelection,
    resolved: DiffSelection,
    diff: DiffResponse,
  ): Promise<void> {
    // A response without a digest saw the diff change mid-read, so it settles nothing.
    const { diffDigest } = diff;
    if (!isLiveWorkingTreeSelection(requested) || diffDigest === undefined) return;
    const key = getDiffSelectionKey(requested);
    // One move at a time, so a later move reads the summary an earlier one carried.
    const tracked = (workingTreeTracking.get(key) ?? Promise.resolve()).then(async () => {
      const previous = resolvedWorkingTreeSelections.get(key);
      resolvedWorkingTreeSelections.set(key, resolved);
      if (previous) await carrySummaryToNewBase(previous, resolved, diffDigest);
    });
    // This request receives a failure; the chain only orders the next move after it.
    workingTreeTracking.set(
      key,
      tracked.catch(() => {}),
    );
    await tracked;
  }

  // A commit that moves HEAD gives a staged or . diff a new base, and so a new review.
  // Its proposed message still describes the same pending work, so it follows, unless
  // the proposal is what landed.
  async function carrySummaryToNewBase(
    previous: DiffSelection,
    next: DiffSelection,
    diffDigest: string,
  ): Promise<void> {
    if (diffSelectionsEqual(previous, next) || diffDigest === EMPTY_DIFF_DIGEST) return;
    const summary = getReviewSummary(previous);
    if (summary.version === 0) return;
    const proposed = normalizeCommitMessage(summary.commitMessage);
    const landed = await parser.getCommitMessages(previous.baseCommitish, next.baseCommitish);
    // --signoff and commit-msg hooks append trailers after the proposed text.
    if (
      landed
        .map(normalizeCommitMessage)
        .some((message) => message === proposed || message.startsWith(`${proposed}\n`))
    )
      return;
    seedSummary(next, summary.commitMessage, summary.rationale);
  }

  async function getCurrentDiffDigest(selection: DiffSelection): Promise<string | undefined> {
    // A resolved selection already names its base commit, so skip the merge-base lookup.
    const diff = await parser.parseDiff(
      createDiffSelection(selection.baseCommitish, selection.targetCommitish),
      false,
      options.contextLines,
    );
    return diff.diffDigest;
  }

  app.get('/api/review-summary', (req, res) => {
    const selection = getCommentSelectionFromQuery(req.query as Record<string, unknown>);
    res.setHeader('Cache-Control', 'no-store');
    res.json(getReviewSummary(selection));
  });

  // Only agents write the proposal; the browser shows it read-only and asks for changes in a comment.
  if (conversation) {
    app.post('/api/conversation/summary', (req, res) => {
      if (!req.is('application/json')) {
        res.status(415).json({ error: 'Review summary requires application/json' });
        return;
      }
      const input = parseReviewSummaryInput(req.body);
      if (!input) {
        res.status(400).json({
          error:
            'Expected commitMessage (at most 16000 characters), rationale (at most 4000), and non-negative integer baseVersion',
        });
        return;
      }
      const reviewId = (req.body as Record<string, unknown>).reviewId;
      if (typeof reviewId !== 'string' || !reviewId) {
        res.status(400).json({ error: 'Expected reviewId from a conversation snapshot or event' });
        return;
      }
      const review = conversation.findReview(reviewId);
      if (!review) {
        res.status(404).json({ error: 'Review no longer exists' });
        return;
      }
      const selection = review.selection;
      const previous = getReviewSummary(selection);
      if (previous.version !== input.baseVersion) {
        res
          .status(409)
          .json({ error: 'Review summary changed; read its latest version', summary: previous });
        return;
      }
      // Saving a message copied from the commit adopts it as a proposal even when the
      // text is unchanged, so only a save of an existing proposal can be a no-op.
      if (
        !previous.fromCommit &&
        previous.commitMessage === input.commitMessage &&
        previous.rationale === input.rationale
      ) {
        res.json(previous);
        return;
      }
      const summary: ReviewSummary = {
        commitMessage: input.commitMessage,
        rationale: input.rationale,
        version: previous.version + 1,
        updatedAt: new Date().toISOString(),
      };
      summaries.set(getDiffSelectionKey(selection), summary);
      // setSummary moves an approval to this version.
      conversation.setSummary(selection, summary);
      fileWatcher.broadcast({ type: 'approvalChanged', timestamp: new Date().toISOString() });
      fileWatcher.broadcast({
        type: 'reviewSummaryChanged',
        timestamp: new Date().toISOString(),
      });
      res.json(summary);
    });
  }

  app.post('/api/comments', (req, res) => {
    // JSON requires a CORS preflight, so unrelated pages cannot post comments with a simple POST.
    if (!req.is('application/json')) {
      res.status(415).json({ error: 'Comments require application/json' });
      return;
    }
    try {
      const selection = getCommentSelectionFromQuery(req.query as Record<string, unknown>);
      const body: unknown = req.body;
      const nextThreads = parseCommentsPayload(body);
      // The version of the comments the caller read before this post, when it read them.
      const { baseVersion } = body as { baseVersion?: unknown };
      if (
        baseVersion !== undefined &&
        (typeof baseVersion !== 'number' || !Number.isSafeInteger(baseVersion) || baseVersion < 0)
      ) {
        res.status(400).json({ error: 'Expected non-negative integer baseVersion' });
        return;
      }
      let anchorCapture: DiffCommentThread['capture'];
      if (selection.reviewName && body && typeof body === 'object') {
        const input = body as { captureVersion?: unknown; patchDigest?: unknown };
        if (input.captureVersion !== undefined || input.patchDigest !== undefined) {
          if (typeof input.captureVersion !== 'number' || typeof input.patchDigest !== 'string') {
            throw new Error('Expected captureVersion and patchDigest');
          }
          const original = namedReviews.get(selection.reviewName, input.captureVersion);
          if (!original || original.metadata.patchDigest !== input.patchDigest) {
            throw new Error('Comment capture is unavailable');
          }
          anchorCapture = { version: input.captureVersion, patchDigest: input.patchDigest };
        }
      }
      const session = getOrCreateCommentSession(selection);

      // Merging folds matching threads together and drops the anchors of those it absorbs,
      // so every posted anchor is checked first.
      for (const thread of nextThreads) resolveThreadCapture(selection, thread, anchorCapture);

      // Only a post based on the current version replaces, which is how a caller deletes threads
      // through this endpoint. A stale or absent version may not have seen every thread, so merge.
      const isCurrent = baseVersion === session.version;
      const resolvedThreads = isCurrent
        ? nextThreads
        : mergeCommentThreads(session.threads, nextThreads).threads;

      updateCommentSession(selection, resolvedThreads, 'user', anchorCapture);

      res.json({
        success: true,
        merged: !isCurrent,
        version: session.version,
        threads: conversation?.withProgress(selection, session.threads) ?? session.threads,
      });
    } catch (error) {
      console.error('Error parsing comments:', error);
      res.status(400).json({ error: 'Invalid comment data' });
    }
  });

  // One batch at a time: a verdict waits on Git, and a second request carrying the same op id,
  // such as two tabs sending one shared queue, must find it in the ledger. Batches also apply
  // in the order they arrive.
  let reviewOpsTurn: Promise<unknown> = Promise.resolve();
  const applyReviewOps: express.RequestHandler = async (req, res) => {
    if (!req.is('application/json')) {
      res.status(415).json({ error: 'Review ops require application/json' });
      return;
    }
    const batch = parseReviewOpBatch(req.body);
    if (!batch) {
      res.status(400).json({
        error:
          'Expected repositoryId, ops each with an id, and agentSessionId as a string, null, or omitted',
      });
      return;
    }
    if (batch.repositoryId !== repositoryId) {
      res.status(409).json({ error: 'Review ops belong to a different repository' });
      return;
    }
    // Another session's server in this repository can run at the address a page's own server
    // stopped at; the page's waiting changes belong to its own session's review. A batch that
    // names no session matches only a server that has none.
    if ((batch.agentSessionId ?? undefined) !== options.agentSessionId) {
      // Says what this server accepts, so a caller with the right review can correct its request.
      res.status(409).json({
        error: options.agentSessionId
          ? `This server belongs to agent session ${options.agentSessionId} (reviewContext.agentSessionId in GET /api/diff). Send these ops to the server of the session whose review they belong to, with that session as agentSessionId.`
          : 'This server has no agent session; send agentSessionId as null or omit it.',
      });
      return;
    }
    const selection = getCommentSelectionFromQuery(req.query as Record<string, unknown>);
    const session = getOrCreateCommentSession(selection);
    const results: ReviewOpResult[] = [];
    let changed = false;
    const reviewId = conversation?.getReviewId(selection);
    // A later op can throw, such as a verdict whose Git read fails; the ops before it still save
    // and reach open pages.
    try {
      for (const input of batch.ops) {
        const { id } = input;
        if (session.appliedOps.includes(id)) {
          results.push({ id, status: 'duplicate' });
          continue;
        }
        const op = parseReviewOp(input);
        if (!op) {
          results.push({ id, status: 'rejected', error: 'Malformed or unsupported review op' });
          continue;
        }
        if (op.type === 'verdict.set') {
          const verdict = !options.shipIt
            ? ({ status: 400, body: { error: 'This server takes no verdicts' } } as const)
            : isSessionSelection(selection)
              ? ({
                  status: 400,
                  body: { error: 'The conversation for every tab takes no verdict' },
                } as const)
              : op.verdict === 'clear'
                ? () => clearVerdict(selection)
                : await checkVerdict(selection, op);
          if (typeof verdict !== 'function') {
            results.push({ id, status: 'rejected', error: verdict.body.error });
            continue;
          }
          verdict();
        } else {
          if (op.type === 'thread.add') {
            if (isSessionSelection(selection) && op.thread.scope !== 'review') {
              results.push({
                id,
                status: 'rejected',
                error: 'The conversation for every tab takes only review-scope threads',
              });
              continue;
            }
            try {
              resolveThreadCapture(selection, op.thread);
            } catch (error) {
              results.push({ id, status: 'rejected', error: (error as Error).message });
              continue;
            }
          }
          const outcome = applyReviewOp(session.threads, op, new Date().toISOString());
          if ('error' in outcome) {
            results.push({ id, status: 'rejected', error: outcome.error });
            continue;
          }
          changed =
            updateCommentSession(selection, outcome.threads, 'user', undefined, false) || changed;
        }
        // The id joins the saved ledger in the same task as the change, before any save can run,
        // so no saved record holds a change without its id.
        session.appliedOps.push(id);
        conversation?.setAppliedOps(selection, session.appliedOps);
        // An op that changed nothing emits no event, and events are what schedule other saves.
        if (reviewId) scheduleSave(reviewId);
        results.push({ id, status: 'applied' });
      }
    } finally {
      flushSaves();
      // Open pages show what this server holds, whether or not it reached the disk.
      if (changed) broadcastCommentsChanged(selection);
    }
    // A client drops an op on a 2xx, so nothing short of a saved record may answer one. A retry
    // finds its ops in the in-memory ledger as duplicates, so this covers every status.
    if (reviewId && unsavedReviews.has(reviewId)) {
      res.status(503).json({ error: saveError ?? 'The review is not saved yet' });
      return;
    }
    const response: ReviewOpsResponse = {
      version: session.version,
      cursor: snapshotCursor(session),
      results,
      threads: conversation?.withProgress(selection, session.threads) ?? session.threads,
    };
    res.json(response);
  };
  app.post('/api/review-ops', (req, res, next) => {
    const turn = reviewOpsTurn.then(() => applyReviewOps(req, res, next));
    reviewOpsTurn = turn.catch(() => undefined);
    return turn;
  });

  app.post('/api/comment-imports', (req, res) => {
    try {
      const selection = getCommentSelectionFromQuery(req.query as Record<string, unknown>);
      const session = getOrCreateCommentSession(selection);
      const commentImports = creditCommentImports(normalizeCommentImports(req.body), options.agent);
      const review = selection.reviewName && namedReviews.get(selection.reviewName);
      const refusal = review && commentsOutsideHunks(commentImports, review.capture.files);
      if (refusal) {
        res.status(400).json({ error: refusal });
        return;
      }
      const importId = createHash('sha256')
        .update(serializeCommentImports(commentImports))
        .digest('hex');
      const merged = mergeCommentImports(session.threads, commentImports);
      const changed = updateCommentSession(selection, merged.threads, 'agent');

      res.json({
        success: true,
        changed,
        count: commentImports.length,
        importId,
        warnings: merged.warnings,
      });
    } catch (error) {
      console.error('Error parsing comment imports:', error);
      res.status(400).json({ error: 'Invalid comment import data' });
    }
  });

  app.post('/api/comments/:threadId/resolution', (req, res) => {
    if (!req.is('application/json')) {
      res.status(415).json({ error: 'Resolution updates require application/json' });
      return;
    }
    const input = req.body as { resolved?: unknown; reviewId?: unknown } | null;
    if (
      !input ||
      typeof input.resolved !== 'boolean' ||
      (input.reviewId !== undefined && typeof input.reviewId !== 'string')
    ) {
      res.status(400).json({ error: 'Expected resolved boolean and optional reviewId' });
      return;
    }
    const review =
      typeof input.reviewId === 'string' ? conversation?.findReview(input.reviewId) : undefined;
    if (input.reviewId !== undefined && !review) {
      res.status(404).json({ error: 'Review not found' });
      return;
    }
    const selection =
      review?.selection ?? getCommentSelectionFromQuery(req.query as Record<string, unknown>);
    const session = getOrCreateCommentSession(selection);
    if (!session.threads.some((thread) => thread.id === req.params.threadId)) {
      res.status(404).json({ error: 'Thread not found' });
      return;
    }
    const resolution = { resolved: input.resolved, updatedAt: new Date().toISOString() };
    updateCommentSession(
      selection,
      session.threads.map((thread) =>
        thread.id === req.params.threadId
          ? { ...thread, updatedAt: resolution.updatedAt, resolution }
          : thread,
      ),
      'agent',
    );
    res.json({ success: true });
  });

  app.delete('/api/comments/:threadId', (req, res) => {
    const selection = getCommentSelectionFromQuery(req.query as Record<string, unknown>);
    const session = getOrCreateCommentSession(selection);
    const threadId = req.params.threadId;
    const nextThreads = session.threads.filter((thread) => thread.id !== threadId);

    if (nextThreads.length === session.threads.length) {
      res.status(404).json({ error: `Thread not found: ${threadId}` });
      return;
    }

    updateCommentSession(selection, nextThreads, 'agent');

    res.json({
      success: true,
      threadId,
      version: session.version,
    });
  });

  app.get('/api/comments-json', (req, res) => {
    const selection = getCommentSelectionFromQuery(req.query as Record<string, unknown>);
    const session = getOrCreateCommentSession(selection);
    res.json({
      version: session.version,
      cursor: snapshotCursor(session),
      threads: conversation?.withProgress(selection, session.threads) ?? session.threads,
    });
  });

  app.get('/api/comments-output', (req, res) => {
    const selection = getCommentSelectionFromQuery(req.query as Record<string, unknown>);
    const session = getOrCreateCommentSession(selection);
    res.type('text/plain');

    if (session.threads.length > 0) {
      const output = formatCommentsOutput(session.threads.map(toCommentThread));
      res.send(output);
    } else {
      res.send('');
    }
  });

  app.put('/api/auto-viewed-patterns', async (req, res) => {
    const patterns = parseAutoViewedPatternsBody(req.body);
    if (!patterns) {
      res.status(400).json({ error: 'Expected { patterns: string[] }' });
      return;
    }

    try {
      await writeAutoViewedPatterns(patterns);
      res.json({ patterns });
    } catch (error) {
      console.error('Error saving auto-viewed patterns:', error);
      res.status(500).json({ error: 'Failed to save auto-viewed patterns' });
    }
  });

  app.post('/api/open-in-editor', async (req, res) => {
    if (options.stdinDiff) {
      res.status(400).json({ error: 'Open in editor is not available for stdin diff' });
      return;
    }

    const { filePath, line, editor } = (req.body ?? {}) as {
      filePath?: unknown;
      line?: unknown;
      editor?: unknown;
    };

    // The HTTP client can select a file and line, but never a process or argv.
    if (typeof filePath !== 'string' || editor !== undefined) {
      res.status(400).json({ error: 'Invalid request payload' });
      return;
    }

    const filepathResult = parseRepositoryRelativePath(filePath);
    if (!filepathResult.ok) {
      res.status(400).json({ error: filepathResult.error });
      return;
    }
    const resolvedPath = resolve(repositoryPath, filepathResult.path);

    if (!editorAvailable) {
      res.status(400).json({
        error: customEditorArgsSafe
          ? 'Open in editor is disabled'
          : 'Custom editor arguments must pass %file or %file:%line as a separate argument',
      });
      return;
    }

    const lineNumber = (() => {
      const parsed = Number.parseInt(String(line ?? ''), 10);
      return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
    })();

    const spawnSpec = buildEditorSpawnSpec({
      command: editorCommand,
      argsTemplate: editorArgsTemplate,
      filePath: resolvedPath,
      lineNumber,
    });

    if (!spawnSpec) {
      res.status(500).json({ error: 'Invalid editor configuration' });
      return;
    }

    const launched = await new Promise<boolean>((resolvePromise) => {
      // No windowsHide here, unlike the git/gh calls elsewhere: a console editor
      // (vim, nano) needs its window on Windows.
      const child = spawn(spawnSpec.command, [...spawnSpec.args], {
        stdio: 'ignore',
        detached: true,
      });
      child.once('error', (error) => {
        const code = (error as NodeJS.ErrnoException).code;
        if (code && code !== 'ENOENT') {
          console.error('Failed to launch editor CLI:', error);
        }
        resolvePromise(false);
      });
      child.once('spawn', () => {
        child.unref();
        resolvePromise(true);
      });
    });

    if (!launched) {
      res.status(500).json({
        error: `Failed to launch editor: command "${spawnSpec.command}" is not available on PATH`,
      });
      return;
    }

    res.json({ success: true });
  });

  // Function to output comments when server shuts down
  function outputFinalComments(selection = currentCommentSelection) {
    const session = getOrCreateCommentSession(selection);
    if (!options.jsonl && session.threads.length > 0) {
      console.log(formatCommentsOutput(session.threads.map(toCommentThread)));
    }
  }

  type VerdictRefusal = { status: 400 | 409; body: { error: string } & Record<string, unknown> };

  function reportVerdict(
    selection: DiffSelection,
    previous: ReviewApproval | undefined,
    approval: ReviewApproval,
  ): void {
    approvals.set(getDiffSelectionKey(selection), approval);
    if (previous?.cursor === approval.cursor && previous?.verdict === approval.verdict) return;
    humanLog(
      `Verdict: ${approval.verdict ? VERDICT_LOG_NAMES[approval.verdict] : 'cleared'} (${selection.reviewName ?? selection.targetCommitish})`,
    );
    fileWatcher.broadcast({ type: 'approvalChanged', timestamp: new Date().toISOString() });
  }

  /**
   * Checks the verdict a PUT /api/approval body or a verdict.set op names, and returns the
   * function that sets it. A verdict is bound to the capture or diff the reviewer saw; approvals
   * also to the summary.
   */
  async function checkVerdict(
    selection: DiffSelection,
    input: {
      verdict?: unknown;
      summaryVersion?: unknown;
      captureVersion?: unknown;
      patchDigest?: unknown;
      diffDigest?: unknown;
    } | null,
  ): Promise<VerdictRefusal | (() => ReviewApproval)> {
    const verdict = input?.verdict;
    if (!input || (verdict !== 'approve' && verdict !== 'reject'))
      return { status: 400, body: { error: 'Expected verdict: approve or reject' } };
    if (conversation?.getWithdrawal(selection))
      return { status: 409, body: { error: 'The agent withdrew this review' } };
    if (
      input.summaryVersion !== undefined &&
      (typeof input.summaryVersion !== 'number' ||
        !Number.isSafeInteger(input.summaryVersion) ||
        input.summaryVersion < 0)
    )
      return { status: 400, body: { error: 'Expected a non-negative integer summaryVersion' } };
    // Reject does not endorse the proposed message, so it ignores the summary.
    const approving = verdict === 'approve';
    // Read Git first: a summary edit during the await must still fail the check below.
    const diffDigest = isLiveWorkingTreeSelection(selection)
      ? await getCurrentDiffDigest(selection)
      : undefined;
    if (diffDigest !== undefined && input.diffDigest !== diffDigest) {
      // Without a file watcher the cached diff is stale; drop it so a reload shows the change.
      invalidateCache();
      return {
        status: 409,
        body: { error: 'Diff changed; reload it before choosing a verdict', diffDigest },
      };
    }
    const summary = getReviewSummary(selection);
    const capture = selection.reviewName
      ? namedReviews.get(selection.reviewName)?.metadata
      : undefined;
    if (
      capture &&
      (input.captureVersion !== capture.version ||
        input.patchDigest !== capture.patchDigest ||
        (approving && input.summaryVersion !== summary.version))
    )
      return {
        status: 409,
        body: {
          error: 'Review capture or summary changed; reload before choosing a verdict',
          current: capture,
          summary,
        },
      };
    if (approving && (input.summaryVersion ?? 0) !== summary.version)
      return {
        status: 409,
        body: {
          error: 'Review summary changed; read its latest version before approving',
          summary,
        },
      };
    return () => {
      const previous =
        conversation?.getApproval(selection) ?? approvals.get(getDiffSelectionKey(selection));
      const approval =
        conversation?.setVerdict(selection, verdict) ??
        (previous?.verdict === verdict
          ? previous
          : { verdict, updatedAt: new Date().toISOString() });
      reportVerdict(selection, previous, approval);
      return approval;
    };
  }

  // Clearing needs no matching versions: the reviewer may clear a verdict on a stale view.
  function clearVerdict(selection: DiffSelection): ReviewApproval {
    const previous =
      conversation?.getApproval(selection) ?? approvals.get(getDiffSelectionKey(selection));
    const approval =
      conversation?.clearVerdict(selection) ??
      (previous?.verdict === undefined
        ? (previous ?? {})
        : { updatedAt: new Date().toISOString() });
    reportVerdict(selection, previous, approval);
    return approval;
  }

  if (options.shipIt) {
    app.get('/api/approval', (req, res) => {
      const selection = getCommentSelectionFromQuery(req.query as Record<string, unknown>);
      res.setHeader('Cache-Control', 'no-store');
      res.json(
        conversation?.getApproval(selection) ?? approvals.get(getDiffSelectionKey(selection)) ?? {},
      );
    });

    app.put('/api/approval', async (req, res) => {
      if (!req.is('application/json')) {
        res.status(415).json({ error: 'Approval requires application/json' });
        return;
      }
      const selection = getCommentSelectionFromQuery(req.query as Record<string, unknown>);
      const verdict = await checkVerdict(selection, req.body as Parameters<typeof checkVerdict>[1]);
      if (typeof verdict === 'function') res.json(verdict());
      else res.status(verdict.status).json(verdict.body);
    });

    app.delete('/api/approval', (req, res) => {
      res.json(clearVerdict(getCommentSelectionFromQuery(req.query as Record<string, unknown>)));
    });

    // Compatibility for older clients. The toggle UI never calls this route.
    app.post('/api/ship-it', (req, res) => {
      // JSON requires a CORS preflight, so unrelated pages cannot approve with a simple POST.
      if (!req.is('application/json')) {
        res.status(415).json({ error: 'Approval requires application/json' });
        return;
      }
      const selection = getCommentSelectionFromQuery(req.query as Record<string, unknown>);
      if (selection.reviewName) {
        res
          .status(409)
          .json({ error: 'Named reviews require capture-bound approval through /api/approval' });
        return;
      }
      if (isLiveWorkingTreeSelection(selection)) {
        res.status(409).json({
          error: 'Staged and worktree reviews require diff-bound approval through /api/approval',
        });
        return;
      }
      res.on('finish', async () => {
        conversation?.setVerdict(selection, 'approve');
        await fileWatcher.stop();
        outputFinalComments(selection);
        humanLog(`✅ Commit approved: ${selection.targetCommitish}`);
        outputShutdown('approved');
        // The parent reads piped stdout; immediate exit can truncate comments and approval.
        process.stdout.write('', (error) => process.exit(error ? 1 : 0));
      });
      res.json({ success: true });
    });
  }

  // gavel pending, run from the owning session's prompt hooks, re-points that session's reviews
  // at its current inbox and collects the activity no message carried.
  app.post('/api/inbox/attach', (req, res) => {
    if (!isLocalControl(req)) {
      res.status(403).json({ error: 'Inbox targets require the local control socket' });
      return;
    }
    const target = parseInboxTarget(req.body);
    if (!target) {
      res.status(400).json({ error: 'Expected sessionId, socket, and optional token' });
      return;
    }
    res.json({ pending: inbox?.attach(target) ?? null });
  });

  app.get('/api/local-control', (_req, res) => {
    if (!conversation) {
      res.status(400).json({ error: 'Named reviews require conversation mode' });
      return;
    }
    res.json({ id: liveServerId });
  });

  app.get('/api/inbox', (_req, res) => {
    res.json({
      reviews: (conversation?.snapshot().reviews ?? []).map((review) => ({
        id: review.id,
        selection: review.selection,
        delivery: inbox?.delivery(review.id) ?? { status: 'unavailable' },
      })),
    });
  });

  app.get('/api/presence', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json(presence.snapshot());
  });
  // Always runs in production mode when distributed as a CLI tool
  const isProduction =
    process.env.NODE_ENV === 'production' || process.env.NODE_ENV !== 'development';

  if (isProduction) {
    // Find client files relative to the CLI executable location
    const distPath = join(__dirname, '..', 'client');
    app.use(express.static(distPath));
  } else {
    app.get('/', (_req, res) => {
      res.send(`
        <!DOCTYPE html>
        <html>
          <head>
            <title>gavel - Dev Mode</title>
          </head>
          <body>
            <div id="root"></div>
            <script>
              console.log('gavel development mode');
              console.log('Diff data available at /api/diff');
            </script>
          </body>
        </html>
      `);
    });
  }

  const { port, url, server } = await startServerWithFallback(
    app,
    options.preferredPort ??
      firstPort(
        options.agentSessionId
          ? JSON.stringify([options.agentSessionId, repositoryPath])
          : repositoryPath,
      ),
    listenHost(options.host),
  );
  if (conversation) {
    const host = new URL(url).hostname.replace(/^\[(.*)\]$/, '$1');
    inbox = new SessionInbox({
      // The snapshot endpoint's fields, so the message reports unsaved reviews too.
      snapshot: () => {
        const store = storeStatus();
        return {
          ...conversation.snapshot(),
          presence: presence.snapshot(),
          ...(store ? { store } : {}),
        };
      },
      server: { host, port, pid: process.pid },
      runtimeDir: inboxRuntimeDir(process.env),
      onDeliveryChange: () =>
        fileWatcher.broadcast({
          type: 'inboxDeliveryChanged',
          timestamp: new Date().toISOString(),
        }),
      onDelivered: (reviewId, threadId, messageId, cursor) => {
        const selection = conversation.markDelivered(reviewId, threadId, messageId, cursor);
        if (selection) broadcastCommentsChanged(selection);
      },
    });
    if (options.inbox) inbox.setDefaultOwner(options.inbox);
  }
  // Live connections are WebSocket upgrades, which Express routes never see.
  const liveSockets = new WebSocketServer({ noServer: true });
  server.on('upgrade', (request, socket, head) => {
    // Express handles errors only for its own routes; an unhandled socket error crashes Node.
    socket.on('error', () => socket.destroy());
    const refuse = (status: string) =>
      socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
    let requestUrl: URL;
    try {
      requestUrl = new URL(request.url ?? '/', 'http://gavel.invalid');
    } catch {
      refuse('400 Bad Request');
      return;
    }
    // Browsers cannot set headers on a WebSocket, so the token comes in the query.
    if (!hasAccessToken(requestUrl.searchParams.get(ACCESS_TOKEN_PARAM))) {
      refuse('401 Unauthorized');
      return;
    }
    const tab = requestUrl.searchParams.get('tab');
    const visible = requestUrl.searchParams.get('visible');
    if (
      requestUrl.pathname !== LIVE_PATH ||
      !tab ||
      !/^[\w-]{1,100}$/.test(tab) ||
      (visible !== 'true' && visible !== 'false')
    ) {
      refuse('400 Bad Request');
      return;
    }
    liveSockets.handleUpgrade(request, socket, head, (live) => {
      // ws reports a malformed frame as an error event, even on a socket being refused.
      live.on('error', () => live.terminate());
      const expectedServer = requestUrl.searchParams.get('server');
      // A reconnecting tab can reach another review's server on a reused port. The tab names its
      // review's repository and agent session, and only a server for both is that review restarted.
      if (expectedServer && expectedServer !== liveServerId) {
        const restarted =
          requestUrl.searchParams.get('repository') === repositoryId &&
          (requestUrl.searchParams.get('session') ?? undefined) === options.agentSessionId;
        live.close(LIVE_OTHER_SERVER, restarted ? LIVE_RESTARTED : undefined);
        return;
      }
      connectLiveTab(live, tab, visible === 'true');
    });
  });

  const isVisibilityMessage = (message: unknown): message is LiveVisibilityMessage =>
    typeof message === 'object' &&
    message !== null &&
    (message as { type?: unknown }).type === 'visibility' &&
    typeof (message as { visible?: unknown }).visible === 'boolean';

  function connectLiveTab(live: WebSocket, tab: string, visible: boolean) {
    clearTimeout(reviewerDisconnectTimer);
    const send = (message: LiveServerMessage) => {
      if (live.readyState === WebSocket.OPEN) live.send(JSON.stringify(message));
    };
    send({ channel: 'hello', serverId: liveServerId });
    const watchClient = { send: (event: WatchEvent) => send({ channel: 'watch', event }) };
    fileWatcher.addClient(watchClient);
    const unsubscribe = presence.subscribe((snapshot) =>
      send({ channel: 'presence', presence: snapshot }),
    );
    const disconnectReviewer = presence.connectReviewer(tab, visible);
    // Pings keep proxies and tunnels from closing an idle connection.
    const pings = setInterval(() => live.ping(), 5000);
    live.on('message', (data) => {
      let message: unknown;
      try {
        message = JSON.parse(String(data));
      } catch {
        message = undefined;
      }
      if (!isVisibilityMessage(message)) {
        live.close(1003, 'expected a visibility message');
        return;
      }
      presence.updateReviewer(tab, message.visible);
    });
    live.on('close', () => {
      clearInterval(pings);
      fileWatcher.removeClient(watchClient);
      unsubscribe();
      disconnectReviewer();
      if (closing) return;
      if (options.keepAlive) {
        console.error('Client disconnected, but server is staying alive (--keep-alive)');
        console.error('Press Ctrl+C to stop the server');
      } else if (presence.snapshot().reviewers.connected === 0) {
        // Give a reloading tab a moment to reconnect before shutting down.
        reviewerDisconnectTimer = setTimeout(async () => {
          if (presence.snapshot().reviewers.connected > 0) return;
          console.error('Client disconnected, shutting down server...');
          outputFinalComments();
          await shutdown('client-disconnected');
          process.stdout.write('', () => process.exit(0));
        }, 100);
      }
    });
  }

  const launchUrl = `${url}${initialNamedReview ? `?review=${encodeURIComponent(initialNamedReview.metadata.name)}` : ''}#${ACCESS_TOKEN_PARAM}=${options.accessToken}`;

  let shutdownEmitted = false;
  function outputShutdown(reason: ServerShutdownEvent['reason']) {
    if (shutdownEmitted) return;
    shutdownEmitted = true;
    emit({
      type: 'server.shutdown',
      reason,
      pid: process.pid,
      timestamp: new Date().toISOString(),
    });
  }
  let shutdownPromise: Promise<void> | undefined;
  function shutdown(reason: ServerShutdownEvent['reason']): Promise<void> {
    shutdownPromise ??= (async () => {
      closing = true;
      clearTimeout(reviewerDisconnectTimer);
      presence.dispose();
      languageServer?.close();
      await inbox?.drain();
      inbox?.dispose();
      await fileWatcher.stop();
      outputShutdown(reason);
      for (const live of liveSockets.clients) live.terminate();
      const control = localControl;
      if (control) {
        await new Promise<void>((resolveShutdown) => {
          control.close(() => resolveShutdown());
          control.closeAllConnections();
        });
      }
      await new Promise<void>((resolveShutdown) => {
        server.close(() => resolveShutdown());
        server.closeAllConnections();
      });
    })();
    return shutdownPromise;
  }
  // Done means every review tab has a verdict or was withdrawn, or the server shows none. A server without
  // tabs is not done: it may be a detached launch whose agent has yet to add its review.
  function whyNotDone(): string[] {
    const tabs = verdictTabReviews(conversation?.snapshot().reviews ?? []);
    if (tabs.length === 0) return ['no review tabs'];
    if (!options.shipIt) return [];
    return tabs
      .filter(({ approval, withdrawal }) => approval.verdict === undefined && !withdrawal)
      .map(({ selection }) => `review "${reviewLabel(selection)}" has no verdict`);
  }
  server.once('close', () => {
    localControl?.close();
    localControl?.closeAllConnections();
    flushSaves();
    storeReleased = true;
    storeServer?.release();
    closing = true;
    clearTimeout(reviewerDisconnectTimer);
    presence.dispose();
    languageServer?.close();
    inbox?.dispose();
    outputShutdown('closed');
    void fileWatcher.stop();
  });
  if (conversation) {
    try {
      localControl = await startLocalControl(app, liveServerId, localConnections);
    } catch (error) {
      await shutdown('closed');
      throw error;
    }
  }
  // Security warning for non-localhost binding
  if (options.host && options.host !== '127.0.0.1' && options.host !== 'localhost') {
    console.warn('\n⚠️  WARNING: Server is accessible from external network!');
    console.warn(`   Binding to: ${options.host}:${port}`);
    console.warn('   Make sure this is intended and your network is secure.\n');
  }

  // Start file watcher
  if (options.diffMode && !initialNamedReview) {
    try {
      await fileWatcher.start(options.diffMode, repositoryPath, 300, invalidateCache);
    } catch (error) {
      console.warn('⚠️  File watcher failed to start:', error);
      console.warn('   Continuing without file watching...');
    }
  }

  // Check if diff is empty and skip browser opening
  if (initialDiffData.isEmpty) {
    // Don't open browser if no differences found
  } else if (options.openBrowser) {
    try {
      await open(launchUrl);
    } catch {
      console.warn('Failed to open browser automatically');
    }
  }

  const readyReviewContext = await currentReviewContext();
  // Install caller-owned lifecycle handling only after slow startup, before readiness
  // becomes observable. The CLI retains default signal cancellation during startup.
  options.onReady?.({ shutdown, port, whyNotDone });
  if (launchReview) {
    emit({
      type: 'server.ready',
      port,
      url,
      launchUrl,
      pid: process.pid,
      reviewContext: readyReviewContext,
      selection: { ...launchReview.selection },
      reviewId: launchReview.id,
      ...(launchReview.capture ? { capture: launchReview.capture } : {}),
      timestamp: new Date().toISOString(),
    });
  }
  ready = true;
  for (const event of pendingEvents) emit(event);
  pendingEvents.length = 0;

  return { port, url, launchUrl, isEmpty: initialDiffData.isEmpty || false, server, shutdown };
}

/**
 * The address a server listens on. `localhost` becomes 127.0.0.1: Chrome tries ::1 first for
 * localhost, where another local process could listen and read the launch link's token.
 */
export function listenHost(host: string | undefined): string {
  return !host || host === 'localhost' ? '127.0.0.1' : host;
}

async function startServerWithFallback(
  app: Express,
  preferredPort: number,
  host: string,
): Promise<{ port: number; url: string; server: Server }> {
  return new Promise((resolve, reject) => {
    // express's listen() method uses listen() method in node:net Server instance internally
    // https://expressjs.com/en/5x/api.html#app.listen
    // so, an error will be an instance of NodeJS.ErrnoException
    const server = app.listen(preferredPort, host, (err: NodeJS.ErrnoException | undefined) => {
      const displayHost = host === '0.0.0.0' ? '127.0.0.1' : host;
      if (!err) {
        const { port } = server.address() as AddressInfo;
        const url = `http://${displayHost.includes(':') ? `[${displayHost}]` : displayHost}:${port}`;
        resolve({ port, url, server });
        return;
      }

      // Handling errors when failed to launch a server
      switch (err.code) {
        // Try another port until it succeeds
        case 'EADDRINUSE': {
          console.error(`Port ${preferredPort} is busy, trying ${nextPort(preferredPort)}...`);
          return startServerWithFallback(app, nextPort(preferredPort), host)
            .then(({ port, url, server }) => {
              resolve({ port, url, server });
            })
            .catch(reject);
        }
        // Unexpected error
        default: {
          reject(new Error(`Failed to launch a server: ${err.message}`));
        }
      }
    });
  });
}
