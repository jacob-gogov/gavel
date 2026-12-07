import {
  Ellipsis,
  Info,
  GitBranch,
  MessageSquare,
  PanelLeftClose,
  PanelLeft,
  Settings,
} from 'lucide-react';
import { useState, useEffect, useCallback, useRef, useMemo, type SyntheticEvent } from 'react';

import type {
  ConversationSnapshot,
  ConversationSnapshotReview,
  ReviewVerdict,
} from '../types/conversation';
import {
  type DiffFile,
  type DiffResponse,
  type DiffSelection,
  type DiffViewMode,
  type DiffSide,
  type LineNumber,
  type CommentThread,
  type RevisionsResponse,
} from '../types/diff';
import { DEFAULT_DIFF_VIEW_MODE, normalizeDiffViewMode } from '../utils/diffMode';
import { toCommentThread } from '../utils/commentThreads';
import {
  createDiffSelection,
  diffSelectionsEqual,
  getDiffSelectionKey,
  normalizeBaseMode,
  SESSION_SELECTION,
} from '../utils/diffSelection';
import { verdictTabReviews } from '../utils/reviewTabs';

import { includeDeletedComments } from './utils/commentDeletion';
import { CommentsDropdown } from './components/CommentsDropdown';
import { CommentsListModal, type OtherReviewConversation } from './components/CommentsListModal';
import {
  DiffQuickMenu,
  formatReviewSelection,
  type RecentReview,
} from './components/DiffQuickMenu';
import { ReviewMenu, type ApprovalRequest } from './components/ReviewMenu';
import { SESSION_CONVERSATION_ID, SessionConversation } from './components/SessionConversation';
import { DiffViewer } from './components/DiffViewer';
import { FileList } from './components/FileList';
import { ChangesSinceSwitch, RemovedPathsNotice } from './components/ChangesSince';
import type { LspLocation } from '../types/lsp';

import { CodeModal } from './components/CodeModal';
import { CodeNavigation } from './components/CodeNavigation';
import { EditModal } from './components/EditModal';
import type { LspSource } from './utils/lsp';
import { HelpModal } from './components/HelpModal';
import { codeInFiles } from './components/LineCommentComposer';
import { Logo } from './components/Logo';
import { ReloadButton } from './components/ReloadButton';
import { ReviewSummaryPanel } from './components/ReviewSummaryPanel';
import { GuideDrawer } from './components/GuideDrawer';
import {
  AgentDeliveryAlert,
  AgentDeliveryStatus,
  type ServerState,
} from './components/AgentDeliveryStatus';
import { ReviewPresenceIndicator } from './components/ReviewPresenceIndicator';
import { DraftBadge } from './components/DraftBadge';
import { UnreadBadge } from './components/UnreadBadge';
import { useAgentUpdates } from './hooks/useAgentUpdates';
import { useNewReplyPulse } from './hooks/useNewReplyPulse';
import { RevisionDetailModal } from './components/RevisionDetailModal';
import { DEFAULT_IGNORE_WHITESPACE, SettingsModal } from './components/SettingsModal';
import { CaptureDetails } from './components/CaptureDetails';
import { AboutPanel } from './components/AboutPanel';
import { HeaderMenu } from './components/HeaderMenu';
import { VerdictControl } from './components/VerdictControl';
import { ToastStack } from './components/ToastStack';
import { UnsavedChangesToast } from './components/UnsavedChangesToast';
import { VerdictFollowUpNotice } from './components/VerdictFollowUpNotice';
import { CommentLinkNotice } from './components/CommentLinkNotice';
import { CopyFailedNotice } from './components/CopyFailedNotice';
import { ReviewProviders } from './contexts/ReviewProviders';
import { GuideStepsContext, isGuideThread, type GuideSteps } from './contexts/GuideStepsContext';
import { useAppearanceSettings } from './hooks/useAppearanceSettings';
import { filesWithDrafts, useDraftCount, type LineDraftAnchor } from './hooks/useCommentDrafts';
import { onCopyFailure, useCopy } from './hooks/useCopy';
import { threadLineAnchor, useCommentLinks } from './hooks/useCommentLinks';
import { useDiffComments } from './hooks/useDiffComments';
import { blobUrl, useExpandedLines, type MergedChunk } from './hooks/useExpandedLines';
import { useFileWatch } from './hooks/useFileWatch';
import { useInboxDelivery } from './hooks/useInboxDelivery';
import { useKeyboardNavigation } from './hooks/useKeyboardNavigation';
import { useLazyDiffRendering } from './hooks/useLazyDiffRendering';
import { useReviewApproval } from './hooks/useReviewApproval';
import { type ReviewOpAnswer, useReviewOps } from './hooks/useReviewOps';
import { useReviewSummary } from './hooks/useReviewSummary';
import { useSlideOver } from './hooks/useSlideOver';
import { useVerdictFollowUp } from './hooks/useVerdictFollowUp';
import { useReviewPresence } from './hooks/useReviewPresence';
import { useViewedFiles } from './hooks/useViewedFiles';
import { useViewport } from './hooks/useViewport';
import { useHeaderFit } from './hooks/useHeaderFit';
import { useHideHeaderOnScroll } from './hooks/useHideHeaderOnScroll';
import { useCursorFile } from './hooks/useCursorFile';
import { useTopVisibleFile } from './hooks/useTopVisibleFile';
import {
  onSettingsSaveError,
  readClientSettings,
  saveClientSettings,
} from './services/userSettings';
import { saveAutoViewedPatterns } from './services/autoViewedPatterns';
import { celebrateApproval } from './utils/approvalCelebration';
import { needsVerdict } from './utils/verdict';
import { renderBidiText } from './utils/bidiControls';
import { getFileElementId, resetEmptyCommentFormsOutside } from './utils/domUtils';
import { findCommentPosition, findSidePosition } from './utils/navigation/positionHelpers';
import { createScrollToElement, linkScrollBehavior } from './hooks/keyboardNavigation/scrollUtils';
import type { CursorScroll } from './hooks/keyboardNavigation/types';
import { glowLinkTarget } from './utils/linkTargetGlow';
import { isLargeDiffFile } from './utils/diffUtils';
import { fileCanExpandHiddenLines } from './viewers/registry';
import {
  readReviewLocation,
  writeReviewLocation,
  type ReviewSelection,
} from './utils/reviewNavigation';
import { buildFileLineIndex, isThreadOutdated } from './utils/outdatedComments';
import {
  hideWhitespaceChanges,
  remapWhitespaceCursor,
  type PresentationChunk,
} from './utils/ignoreWhitespace';
import { hideUnchangedChunks } from './utils/changesSince';
import { useCaptureDelta } from './hooks/useCaptureDelta';
import { apiFetch } from './utils/accessToken';

const EMPTY_COMMENT_THREADS: CommentThread[] = [];
const EMPTY_FILES: DiffFile[] = [];

// A line draft's row on its own side; see findSidePosition.
const findDraftPosition = (anchor: LineDraftAnchor, files: DiffFile[]) =>
  findSidePosition({ file: anchor.filePath, line: anchor.lineNumber, side: anchor.side }, files);
const EMPTY_MERGED_CHUNKS: MergedChunk[] = [];
const SESSION_QUERY = new URLSearchParams({
  base: SESSION_SELECTION.baseCommitish,
  target: SESSION_SELECTION.targetCommitish,
}).toString();
const SIDEBAR_MIN_WIDTH = 200;
const SIDEBAR_MAX_WIDTH = 600;
const SIDEBAR_DEFAULT_WIDTH = 280;

const parseDiffViewMode = (value: unknown): DiffViewMode | null => {
  switch (value) {
    case 'split':
    case 'side-by-side':
    case 'unified':
    case 'inline':
      return normalizeDiffViewMode(value);
    default:
      return null;
  }
};

const getInitialDiffViewMode = () =>
  parseDiffViewMode(readClientSettings().diffViewMode) ?? DEFAULT_DIFF_VIEW_MODE;

const getInitialIgnoreWhitespace = () => {
  const saved = readClientSettings().ignoreWhitespace;
  return typeof saved === 'boolean' ? saved : DEFAULT_IGNORE_WHITESPACE;
};

const clampSidebarWidth = (width: number) =>
  Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, width));

const parseSidebarWidth = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? clampSidebarWidth(value) : null;

const getInitialSidebarWidth = () =>
  parseSidebarWidth(readClientSettings().sidebarWidth) ?? SIDEBAR_DEFAULT_WIDTH;

const parseSidebarOpen = (value: unknown): boolean | null =>
  typeof value === 'boolean' ? value : null;

// On a phone the file tree is a drawer over the diff, so it starts closed there.
const getInitialFileTreeOpen = (isMobile: boolean) =>
  !isMobile && (parseSidebarOpen(readClientSettings().sidebarOpen) ?? true);

// The legacy punctuation escape conflates dots with literal _2e_. Preserve safe caches.
function getNamedReviewStorageRef(name: string): string {
  if (!name.includes('.') && !name.includes('_2e_')) return `review:${name}`;
  const encoded = Array.from(name, (character) =>
    character.charCodeAt(0).toString(16).padStart(2, '0'),
  ).join('');
  return `named-review:${encoded}`;
}

// Where a selected guide step's first line lands, as a share of the diff's height from its top.
const GUIDE_STEP_TOP_RATIO = 0.25;

function App() {
  const [diffData, setDiffData] = useState<DiffResponse | null>(null);
  const [diffDataVersion, setDiffDataVersion] = useState(0);
  // Bumped only by an explicit reload, not by display toggles that refetch the diff
  const [reloadVersion, setReloadVersion] = useState(0);
  const [diffMode, setDiffMode] = useState<DiffViewMode>(getInitialDiffViewMode);
  const [ignoreWhitespace, setIgnoreWhitespace] = useState(getInitialIgnoreWhitespace);
  const [loading, setLoading] = useState(true);
  const [captureReloading, setCaptureReloading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [settingsSaveError, setSettingsSaveError] = useState<string | null>(null);
  useEffect(() => onSettingsSaveError(setSettingsSaveError), []);
  const { status: copyAllStatus, copy: copyAll } = useCopy();
  const [copyFailure, setCopyFailure] = useState<number | null>(null);
  useEffect(() => onCopyFailure(() => setCopyFailure((count) => (count ?? 0) + 1)), []);
  const [isShipping, setIsShipping] = useState(false);
  // From a verdict click until the server has answered it and the page has read the review list
  // and the delivery report that follow; the toast's Switch and Close page wait for it.
  const [verdictSaving, setVerdictSaving] = useState(false);
  const approvalControlRef = useRef<HTMLDivElement>(null);
  // The same element, as state, so the header's toast stack re-renders once it can anchor to it.
  const [verdictAnchor, setVerdictAnchor] = useState<HTMLDivElement | null>(null);
  const setVerdictControl = useCallback((element: HTMLDivElement | null) => {
    approvalControlRef.current = element;
    setVerdictAnchor(element);
  }, []);
  const [sidebarWidth, setSidebarWidth] = useState(getInitialSidebarWidth);
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const { isMobile } = useViewport();
  const [isFileTreeOpen, setIsFileTreeOpen] = useState(() => getInitialFileTreeOpen(isMobile));
  // Crossing the phone breakpoint applies the same default as a fresh load. This runs during
  // render, not in an effect, so the save effect below never sees the drawer's state on a wide screen.
  const [fileTreeLayoutIsMobile, setFileTreeLayoutIsMobile] = useState(isMobile);
  if (fileTreeLayoutIsMobile !== isMobile) {
    setFileTreeLayoutIsMobile(isMobile);
    setIsFileTreeOpen(getInitialFileTreeOpen(isMobile));
  }
  const [isDragging, setIsDragging] = useState(false);
  const [isCommentsListOpen, setIsCommentsListOpen] = useState(false);
  // Conversation unmounts while a review loads, so the thread to open afterwards waits here.
  const [threadToFocus, setThreadToFocus] = useState<string | null>(null);
  const [isAboutOpen, setIsAboutOpen] = useState(false);
  const closeAbout = useCallback(() => setIsAboutOpen(false), []);
  const openAbout = () => {
    setIsCommentsListOpen(false);
    setIsAboutOpen(true);
  };
  const aboutSlide = useSlideOver(isAboutOpen);
  const [isRevisionModalOpen, setIsRevisionModalOpen] = useState(false);
  const [collapsedFiles, setCollapsedFiles] = useState<Set<string>>(new Set());
  // A "Go to line" or comment link jump waiting for its line to appear; see
  // handleNavigateToDraftLine.
  const [pendingLineJump, setPendingLineJump] = useState<LineDraftAnchor | null>(null);
  // How that jump scrolls once its line appears: links animate it.
  const pendingJumpBehavior = useRef<CursorScroll>('auto');
  // A linked comment whose card scrolls into view once its line is shown.
  const [threadToReveal, setThreadToReveal] = useState<string | null>(null);
  const collapsedInitializedRef = useRef(false);
  const openedDraftFilesRef = useRef(false);
  const pendingSidebarSelectionsRef = useRef(new Set<string>());
  const diffScrollContainerRef = useRef<HTMLElement | null>(null);

  // Revision selector state
  const [revisionOptions, setRevisionOptions] = useState<RevisionsResponse | null>(null);
  const [recentReviews, setRecentReviews] = useState<RecentReview[]>([]);
  const [approvalRequests, setApprovalRequests] = useState<ApprovalRequest[]>([]);
  const [reviewConversations, setReviewConversations] = useState<OtherReviewConversation[]>([]);
  const [hasLoadedReviews, setHasLoadedReviews] = useState(false);
  const recentReviewsRequestRef = useRef(0);
  const loadRecentReviewsRef = useRef<(() => Promise<void>) | null>(null);
  // Each named review's ID in the latest snapshot. A rename keeps the ID; a delete moves it to
  // deletedReviews.
  const reviewIdsRef = useRef(new Map<string, string>());
  // Follows a rename or delete of the open review; set once handleRevisionChange exists.
  const switchReviewRef = useRef<((selection: ReviewSelection) => void) | null>(null);
  // Ends the latest approval celebration early.
  const stopCelebrationRef = useRef<(() => void) | null>(null);
  const [selectedRevision, setSelectedRevision] = useState<ReviewSelection>(
    () => readReviewLocation() ?? createDiffSelection('', ''),
  );
  const [resolvedBaseRevision, setResolvedBaseRevision] = useState<string>('');
  const [resolvedTargetRevision, setResolvedTargetRevision] = useState<string>('');
  const hasRequestedSelectionRef = useRef(
    Boolean(selectedRevision.reviewName !== undefined || selectedRevision.targetCommitish),
  );
  const currentRequestedBaseModeRef = useRef(selectedRevision.baseMode);
  currentRequestedBaseModeRef.current = diffData?.requestedBaseMode ?? selectedRevision.baseMode;
  const selectedRevisionRef = useRef(selectedRevision);
  selectedRevisionRef.current = selectedRevision;
  const diffRequestIdRef = useRef(0);
  const activeDiffAbortControllerRef = useRef<AbortController | null>(null);
  const resolvedSelection = useMemo<DiffSelection | null>(() => {
    if (!diffData?.baseCommitish || !diffData?.targetCommitish) {
      return null;
    }

    return createDiffSelection(
      diffData.baseCommitish,
      diffData.targetCommitish,
      diffData.requestedBaseMode,
      diffData.capture?.name,
    );
  }, [diffData]);
  const resolvedSelectionKey = useMemo(() => {
    if (!resolvedSelection) {
      return null;
    }

    return getDiffSelectionKey(resolvedSelection);
  }, [resolvedSelection]);

  const storageSelection = useMemo(() => {
    if (!resolvedSelection?.reviewName) return resolvedSelection;
    const ref = getNamedReviewStorageRef(resolvedSelection.reviewName);
    return createDiffSelection(ref, ref);
  }, [resolvedSelection]);
  const storageCommit = resolvedSelection?.reviewName
    ? storageSelection?.baseCommitish
    : diffData?.commit;

  const { settings, updateSettings } = useAppearanceSettings();
  const { syntaxTheme, fontFamily, fontSize } = settings;
  const editorAppearance = useMemo(
    () => ({ syntaxTheme, fontFamily, fontSize }),
    [syntaxTheme, fontFamily, fontSize],
  );
  const reviewChrome = useHideHeaderOnScroll();
  const headerFitRef = useHeaderFit();
  // The header, as state, so the toast stack can anchor to it on pages without verdict buttons.
  const [headerElement, setHeaderElement] = useState<HTMLElement | null>(null);
  const headerRef = useCallback(
    (header: HTMLElement | null) => {
      setHeaderElement(header);
      return headerFitRef(header);
    },
    [headerFitRef],
  );
  const topVisibleFile = useTopVisibleFile(diffScrollContainerRef, diffData?.files ?? EMPTY_FILES);

  const commentsContextKey = useMemo(() => {
    if (!resolvedSelectionKey) {
      return null;
    }

    return JSON.stringify([
      diffData?.repositoryId ?? 'default',
      resolvedSelectionKey,
      storageCommit,
    ]);
  }, [diffData?.repositoryId, storageCommit, resolvedSelectionKey]);
  // Unsent comment drafts are kept per review. commentsContextKey is null only for a
  // diff response without a base and target; those share one draft scope. Unnamed
  // stdin patches all have the same selection, so the patch's digest tells them apart.
  const reviewDraftScope = commentsContextKey ?? 'default';
  const draftScope =
    diffData?.stdinDiffDigest === undefined
      ? reviewDraftScope
      : `${reviewDraftScope}:${diffData.stdinDiffDigest}`;
  const draftCount = useDraftCount(draftScope);
  const commentSessionQueryString = useMemo(() => {
    if (!resolvedSelection) {
      return null;
    }

    if (resolvedSelection.reviewName) {
      return new URLSearchParams({ review: resolvedSelection.reviewName }).toString();
    }
    const params = new URLSearchParams({
      base: resolvedSelection.baseCommitish,
      target: resolvedSelection.targetCommitish,
    });
    if (resolvedSelection.baseMode === 'merge-base') {
      params.set('baseMode', resolvedSelection.baseMode);
    }

    return params.toString();
  }, [resolvedSelection]);
  const getCommentApiUrl = useCallback(
    (path: string) => {
      if (!commentSessionQueryString) {
        return path;
      }
      return `${path}?${commentSessionQueryString}`;
    },
    [commentSessionQueryString],
  );
  // The server finds a review's comments by its selection, so a moved commit keeps the queue. The
  // agent session is part of it: after a reload, another session's server in this repository can
  // answer at this address, and this session's waiting changes must wait for its own server.
  const agentSessionId = diffData?.reviewContext?.agentSessionId ?? null;
  // The conversation for every tab: a review of its own, which every tab shows in Conversation.
  // It loads once the server has one or the reviewer opens it, so a page that never uses it
  // reads nothing more on each comment change.
  const [sessionActive, setSessionActive] = useState(false);
  const sessionScope = useMemo(
    () =>
      sessionActive && diffData
        ? JSON.stringify([
            diffData.repositoryId ?? 'default',
            getDiffSelectionKey(SESSION_SELECTION),
            agentSessionId,
          ])
        : null,
    [sessionActive, diffData, agentSessionId],
  );
  const sessionOps = useReviewOps(
    sessionScope,
    SESSION_QUERY,
    diffData?.repositoryId,
    diffData?.reviewContext?.agentSessionId,
  );
  const sessionComments = useDiffComments(sessionScope, sessionOps.threads, sessionOps.enqueue);
  const sessionThreads = useMemo<CommentThread[]>(
    () =>
      includeDeletedComments(sessionComments.threads, sessionComments.deletedComments).map(
        (thread) => ({
          ...toCommentThread(thread),
          deleted: thread.deleted,
          deletedMessageIds: thread.deletedMessageIds,
        }),
      ),
    [sessionComments.threads, sessionComments.deletedComments],
  );
  const reviewScope = useMemo(
    () =>
      resolvedSelectionKey &&
      JSON.stringify([diffData?.repositoryId ?? 'default', resolvedSelectionKey, agentSessionId]),
    [diffData?.repositoryId, resolvedSelectionKey, agentSessionId],
  );
  const reviewOps = useReviewOps(
    reviewScope,
    commentSessionQueryString,
    diffData?.repositoryId,
    diffData?.reviewContext?.agentSessionId,
  );
  // Moves a renamed review's waiting changes to its new name; scoped as reviewScope is.
  const retargetOpsRef = useRef<(from: string, to: string) => void>(() => {});
  const namedScope = (name: string) =>
    JSON.stringify([
      diffData?.repositoryId ?? 'default',
      getDiffSelectionKey(createDiffSelection('', '', undefined, name)),
      agentSessionId,
    ]);
  retargetOpsRef.current = (from, to) => reviewOps.retarget(namedScope(from), namedScope(to));
  const { enqueue, loaded: hasLoadedComments } = reviewOps;
  const {
    threads,
    addThread,
    addReviewThread,
    addFileThread,
    replyToThread,
    toggleThreadResolved,
    removeThread,
    deletedComments,
    restoreComment,
    removeMessage,
    updateMessage,
    clearAllComments,
    generateThreadPrompt,
    generateAllCommentsPrompt,
  } = useDiffComments(reviewScope, reviewOps.threads, enqueue, diffData?.capture);
  const fileOfThread = useCallback(
    (threadId: string) => threads.find((thread) => thread.id === threadId)?.filePath,
    [threads],
  );
  const summary = useReviewSummary(
    commentSessionQueryString ? getCommentApiUrl('/api/review-summary') : null,
  );
  const refreshSummary = summary.refresh;
  const approval = useReviewApproval(
    diffData?.shipIt && commentSessionQueryString ? getCommentApiUrl('/api/approval') : null,
  );
  const refreshApproval = approval.refresh;
  // The server's verdict with this page's waiting verdict change applied on top.
  const shownVerdict =
    reviewOps.verdict === undefined
      ? approval.verdict
      : reviewOps.verdict === 'clear'
        ? undefined
        : reviewOps.verdict;
  // Approve stands on an earlier capture than the one shown, and this page is not re-approving.
  const olderApproval =
    shownVerdict === 'approve' &&
    reviewOps.verdict === undefined &&
    approval.approvedVersion !== undefined &&
    diffData?.capture !== undefined &&
    approval.approvedVersion < diffData.capture.version
      ? { approvedVersion: approval.approvedVersion, captureVersion: diffData.capture.version }
      : undefined;
  const commentsCaptureKey = diffData?.capture
    ? `${diffData.capture.version}:${diffData.capture.patchDigest}`
    : null;
  const activeCommentsContextRef = useRef({
    key: commentsContextKey,
    captureKey: commentsCaptureKey,
    generation: 0,
  });
  // Counts changes of review, commit or capture, so work that finishes later, such as a verdict
  // answer or the viewed-file updates below, can tell that the page moved on.
  if (
    activeCommentsContextRef.current.key !== commentsContextKey ||
    activeCommentsContextRef.current.captureKey !== commentsCaptureKey
  ) {
    activeCommentsContextRef.current = {
      key: commentsContextKey,
      captureKey: commentsCaptureKey,
      generation: activeCommentsContextRef.current.generation + 1,
    };
  }
  const commentsGeneration = activeCommentsContextRef.current.generation;
  const fetchDiffDataRef = useRef<((selection?: ReviewSelection) => Promise<void>) | null>(null);
  // Counts verdict clicks, so only the latest one's answer moves the page on.
  const verdictClickRef = useRef(0);
  // Runs once the server answers a verdict, which can be long after the click when the first
  // send fails. The ref holds the latest render's version, so it reads the current page state.
  const finishVerdict = async (
    verdict: ReviewVerdict | 'clear',
    answer: ReviewOpAnswer,
    click: number,
    generation: number,
    // The verdict the buttons showed when the reviewer clicked.
    shownAtClick: ReviewVerdict | undefined,
  ) => {
    // The reviewer moved to another review, so its reload and next step no longer apply.
    const sameReview = () => activeCommentsContextRef.current.generation === generation;
    const latest = () => sameReview() && verdictClickRef.current === click;
    // The review tabs show every review's verdict. A page whose live connection is gone gets no
    // approvalChanged event to reload them, so every way out of here reads them again.
    let listed = false;
    try {
      if (!sameReview()) return;
      // Another tab sent it, so only the server knows how it went.
      if (answer === 'elsewhere') {
        await refreshApproval();
        return;
      }
      if (answer.status === 'rejected') {
        // The next step opened at the click is for a verdict the server did not take; the server
        // may still hold the same verdict on an older capture, as an Approve vN does.
        if (latest()) verdictFollowUp.cancel();
        // The capture, summary or diff changed. Without a file watcher no Reload prompt appears,
        // so reload here, re-checking viewed files so a collapsed file whose diff changed is flagged.
        await Promise.all([refreshSummary(), refreshApproval(), fetchDiffDataRef.current?.()]);
        if (sameReview()) setReloadVersion((prev) => prev + 1);
        return;
      }
      // Applied now or, for a duplicate, by a send whose answer was lost.
      approval.applied(verdict);
      await refreshApproval();
      // A later click replaced this verdict, so its burst and next step would be wrong.
      if (!latest()) return;
      if (verdict === 'clear') {
        verdictFollowUp.cancel();
        return;
      }
      // Another tab or reviewer may have changed or cleared the verdict before this read.
      const stillGiven = () => latest() && approval.servedVerdict() === verdict;
      if (!stillGiven()) return;
      if (verdict === 'approve' && shownAtClick !== 'approve' && approvalControlRef.current) {
        // An approval after Undo starts a second burst; the first ends rather than outlive it.
        stopCelebrationRef.current?.();
        stopCelebrationRef.current = celebrateApproval(
          approvalControlRef.current,
          settings.approvalAnimations,
        );
      }
      // The next step, which opened at the click, depends on the other reviews' verdicts; the
      // hook corrects it from the refreshed list. The server marked the verdict pending before it
      // answered, so reading the delivery now keeps an earlier receipt from showing as the
      // verdict's.
      listed = true;
      await Promise.all([loadRecentReviewsRef.current?.(), inboxDelivery.refresh()]);
    } finally {
      if (!listed) await loadRecentReviewsRef.current?.();
      if (verdictClickRef.current === click) {
        // The next step opened at the click. A verdict another tab settled or replaced takes it
        // along, in the same render that lets Switch and Close page act, so neither acts on a
        // verdict the server does not hold.
        if (verdict !== 'clear' && approval.servedVerdict() !== verdict) verdictFollowUp.cancel();
        setVerdictSaving(false);
      }
    }
  };
  const finishVerdictRef = useRef(finishVerdict);
  finishVerdictRef.current = finishVerdict;

  const handleVerdict = async (verdict: ReviewVerdict | 'clear') => {
    const approving = verdict === 'approve';
    if (
      !approval.ready ||
      isShipping ||
      captureReloading ||
      // A verdict answers the comments, so it waits until they load.
      (verdict === 'reject' && !hasLoadedComments) ||
      (approving && (!hasLoadedComments || !summary.ready))
    ) {
      return;
    }

    // The shown next step answers the earlier verdict; this one opens its own once it is queued.
    verdictFollowUp.cancel();
    setIsShipping(true);
    try {
      // Reject does not endorse the proposed message, so it sends no summaryVersion.
      const capture = diffData?.capture;
      const { sent, answer } = enqueue({
        type: 'verdict.set',
        verdict,
        ...(approving ? { summaryVersion: summary.version } : {}),
        ...(capture ? { captureVersion: capture.version, patchDigest: capture.patchDigest } : {}),
        ...(diffData?.diffDigest !== undefined ? { diffDigest: diffData.diffDigest } : {}),
      });
      const click = ++verdictClickRef.current;
      // The reviewer can press the next step at once; it acts once the server has answered.
      if (verdict !== 'clear') {
        setVerdictSaving(true);
        verdictFollowUp.start();
      }
      const finished = answer.then((result) =>
        finishVerdictRef.current(verdict, result, click, commentsGeneration, shownVerdict),
      );
      // After a failed send the verdict waits in the queue, and the header says so; the controls
      // free up, and the answer to a later retry finishes it.
      if (await sent) await finished;
    } finally {
      setIsShipping(false);
    }
  };

  // The server sends its saved patterns with each diff. After an edit in
  // Settings, this page uses its own value until a page reload; a change made
  // in another browser meanwhile is overwritten by the next edit here.
  const [editedAutoViewedPatterns, setEditedAutoViewedPatterns] = useState<string[] | null>(null);
  const autoViewedPatterns = editedAutoViewedPatterns ?? diffData?.autoViewedPatterns ?? [];
  const handleAutoViewedPatternsChange = useCallback((patterns: string[]) => {
    setEditedAutoViewedPatterns(patterns);
    saveAutoViewedPatterns(patterns);
  }, []);

  // Viewed files management
  const {
    viewedFiles,
    changedSinceViewedFiles,
    hasLoadedInitialViewedFiles,
    toggleFileViewed,
    setFilesViewed,
    clearViewedFiles,
  } = useViewedFiles(
    storageSelection?.baseCommitish,
    storageSelection?.targetCommitish,
    storageCommit,
    undefined,
    diffData?.files,
    diffData?.repositoryId, // Repository identifier for storage isolation
    autoViewedPatterns,
    storageSelection?.baseMode,
    commentsCaptureKey ?? undefined,
    reloadVersion,
  );

  const viewedStateReady = !diffData?.capture || hasLoadedInitialViewedFiles;
  // Storage keeps a viewed record for a path even after it leaves the diff
  // (renamed away, or the change reverted), so review progress counts only the
  // files the current diff still has.
  const viewedFilesInDiffCount = useMemo(
    () => (diffData?.files ?? []).filter((file) => viewedFiles.has(file.path)).length,
    [diffData, viewedFiles],
  );

  // Expand files un-viewed on reload because their diff changed since they were viewed
  const previousViewedFilesRef = useRef(viewedFiles);
  useEffect(() => {
    const previousViewedFiles = previousViewedFilesRef.current;
    previousViewedFilesRef.current = viewedFiles;
    const unviewedChangedFiles = [...changedSinceViewedFiles].filter(
      (filePath) => previousViewedFiles.has(filePath) && !viewedFiles.has(filePath),
    );
    if (unviewedChangedFiles.length === 0) return;
    setCollapsedFiles((prev) => {
      const newSet = new Set(prev);
      unviewedChangedFiles.forEach((filePath) => newSet.delete(filePath));
      return newSet;
    });
  }, [viewedFiles, changedSinceViewedFiles]);

  // Reset initialization flag when diff context changes
  useEffect(() => {
    collapsedInitializedRef.current = false;
    openedDraftFilesRef.current = false;
    pendingSidebarSelectionsRef.current.clear();
  }, [diffData?.repositoryId, resolvedSelectionKey, diffData?.commit, commentsCaptureKey]);

  // Large files start collapsed. This runs while rendering, not in an effect, so the first render
  // of a new diff already has them collapsed; viewed files load later, after hashing every file,
  // and a large file drawn open until then took seconds. Each path collapses once per diff, so
  // a file a reload adds or grows past the limit collapses too, and one the reviewer loaded stays
  // open. The key names the repository, the requested diff and the capture version, so a new
  // capture of a named review starts its large files collapsed again.
  const largeFilesKey = diffData
    ? JSON.stringify([
        diffData.repositoryId,
        diffData.requestedBaseCommitish,
        diffData.requestedTargetCommitish,
        diffData.requestedBaseMode ?? 'direct',
        diffData.capture?.name,
        diffData.capture?.version,
        diffData.capture?.patchDigest,
      ])
    : null;
  const [largeFilesCollapsed, setLargeFilesCollapsed] = useState<{
    key: string | null;
    paths: ReadonlySet<string>;
  }>({ key: null, paths: new Set() });
  if (diffData) {
    const collapsedBefore =
      largeFilesCollapsed.key === largeFilesKey ? largeFilesCollapsed.paths : null;
    const newLargePaths = diffData.files
      .filter((file) => isLargeDiffFile(file) && !collapsedBefore?.has(file.path))
      .map((file) => file.path);
    if (!collapsedBefore || newLargePaths.length > 0) {
      setLargeFilesCollapsed({
        key: largeFilesKey,
        paths: new Set([...(collapsedBefore ?? []), ...newLargePaths]),
      });
      if (newLargePaths.length > 0)
        setCollapsedFiles((prev) => new Set([...prev, ...newLargePaths]));
    }
  }

  // Initialize collapsed files from viewed files (only once per diff)
  useEffect(() => {
    if (!collapsedInitializedRef.current && hasLoadedInitialViewedFiles) {
      const pendingSelections = new Set(pendingSidebarSelectionsRef.current);
      pendingSidebarSelectionsRef.current.clear();
      setCollapsedFiles((current) => {
        const nextCollapsedFiles = new Set(viewedFiles);
        // A large file keeps its state: collapsed while rendering, or loaded by the reviewer.
        for (const file of diffData?.files ?? []) {
          if (!isLargeDiffFile(file)) continue;
          if (current.has(file.path)) nextCollapsedFiles.add(file.path);
          else nextCollapsedFiles.delete(file.path);
        }
        // A file holding an unsent draft opens, so the restored draft shows.
        for (const filePath of filesWithDrafts(draftScope, fileOfThread)) {
          nextCollapsedFiles.delete(filePath);
        }
        // Preserve sidebar selections and any later manual collapse while loading.
        for (const filePath of pendingSelections) {
          if (current.has(filePath)) nextCollapsedFiles.add(filePath);
          else nextCollapsedFiles.delete(filePath);
        }
        return nextCollapsedFiles;
      });
      collapsedInitializedRef.current = true;
    }
  }, [viewedFiles, hasLoadedInitialViewedFiles, draftScope, fileOfThread, diffData?.files]);

  // Reply and edit drafts find their file through their thread, so once the threads
  // load, open the files whose threads hold a draft.
  useEffect(() => {
    if (!hasLoadedComments || openedDraftFilesRef.current) return;
    openedDraftFilesRef.current = true;
    const draftFiles = filesWithDrafts(draftScope, fileOfThread);
    if (draftFiles.length === 0) return;
    setCollapsedFiles((prev) => {
      const next = new Set(prev);
      draftFiles.forEach((filePath) => next.delete(filePath));
      return next;
    });
  }, [hasLoadedComments, draftScope, fileOfThread]);
  const isScrollContextCurrent = useCallback(
    () =>
      (commentsCaptureKey === null && activeCommentsContextRef.current.captureKey === null) ||
      activeCommentsContextRef.current.generation === commentsGeneration,
    [commentsCaptureKey, commentsGeneration],
  );
  const {
    renderedFilePaths,
    ensureFileRendered,
    ensureFilesRenderedUpTo,
    registerLazyFileContainer,
    scrollFileIntoDiffContainer,
    isFileScrolledPastContainerTop,
    cancelFileScroll,
  } = useLazyDiffRendering({
    diffData,
    diffScrollContainerRef,
    setDiffData,
    isScrollContextCurrent,
  });

  const handleSidebarFileSelected = useCallback(
    (filePath: string, target?: 'first-comment') => {
      if (!collapsedInitializedRef.current) pendingSidebarSelectionsRef.current.add(filePath);
      setCollapsedFiles((previous) => {
        if (!previous.has(filePath)) return previous;
        const nextCollapsedFiles = new Set(previous);
        nextCollapsedFiles.delete(filePath);
        return nextCollapsedFiles;
      });
      scrollFileIntoDiffContainer(filePath, target);
    },
    [scrollFileIntoDiffContainer],
  );

  const toggleFileReviewed = useCallback(
    async (filePath: string) => {
      if (!diffData || !viewedStateReady) return;
      const file = diffData.files.find((f) => f.path === filePath);
      if (!file) return;

      const wasViewed = viewedFiles.has(filePath);
      // Measure before the collapse re-renders: only re-anchor the header when
      // the user is scrolled past it (deep inside a long file), so the viewport
      // doesn't land in unrelated content after collapsing (#164). If the header
      // is already visible, stay stationary and let files below fill up (#402).
      const shouldScrollToHeader = !wasViewed && isFileScrolledPastContainerTop(filePath);
      await toggleFileViewed(filePath, file);
      if (
        (diffData.capture || activeCommentsContextRef.current.captureKey !== null) &&
        activeCommentsContextRef.current.generation !== commentsGeneration
      )
        return;

      // Update collapsed state based on viewed state
      setCollapsedFiles((prev) => {
        const newSet = new Set(prev);
        if (!wasViewed) {
          // Marking as viewed -> collapse the file
          newSet.add(filePath);
        } else {
          // Marking as not viewed -> expand the file
          newSet.delete(filePath);
        }
        return newSet;
      });

      if (shouldScrollToHeader) {
        setTimeout(() => {
          if (!isScrollContextCurrent()) return;
          scrollFileIntoDiffContainer(filePath);
        }, 100);
      }
    },
    [
      diffData,
      viewedStateReady,
      commentsGeneration,
      isFileScrolledPastContainerTop,
      isScrollContextCurrent,
      scrollFileIntoDiffContainer,
      toggleFileViewed,
      viewedFiles,
    ],
  );

  const toggleFolderReviewed = useCallback(
    async (folderPath: string, reviewed: boolean) => {
      if (!diffData || !viewedStateReady) return;
      const folderFiles = diffData.files.filter((file) => file.path.startsWith(`${folderPath}/`));
      if (folderFiles.length === 0) return;

      await setFilesViewed(folderFiles, reviewed);
      if (
        (diffData.capture || activeCommentsContextRef.current.captureKey !== null) &&
        activeCommentsContextRef.current.generation !== commentsGeneration
      )
        return;

      // Keep the collapse state of every file in the folder in sync with its viewed state
      setCollapsedFiles((prev) => {
        const newSet = new Set(prev);
        folderFiles.forEach((file) => {
          if (reviewed) {
            newSet.add(file.path);
          } else {
            newSet.delete(file.path);
          }
        });
        return newSet;
      });
    },
    [diffData, setFilesViewed, viewedStateReady, commentsGeneration],
  );

  const toggleFileCollapsed = useCallback((filePath: string) => {
    setCollapsedFiles((prev) => {
      const newSet = new Set(prev);
      if (newSet.has(filePath)) {
        newSet.delete(filePath);
      } else {
        newSet.add(filePath);
      }
      return newSet;
    });
  }, []);

  const toggleAllFilesCollapsed = useCallback(
    (shouldCollapse: boolean) => {
      if (!diffData) return;

      if (shouldCollapse) {
        // Collapse all files
        setCollapsedFiles(new Set(diffData.files.map((f) => f.path)));
      } else {
        // Expand all files
        setCollapsedFiles(new Set());
      }
    },
    [diffData],
  );

  const handleMobileFileSelected = useCallback(() => {
    setIsFileTreeOpen(false);
  }, []);

  const handleDiffModeChange = useCallback((mode: DiffViewMode) => {
    setDiffMode(mode);
    saveClientSettings({ diffViewMode: mode });
  }, []);

  const handleIgnoreWhitespaceChange = useCallback((ignore: boolean) => {
    setIgnoreWhitespace(ignore);
    saveClientSettings({ ignoreWhitespace: ignore });
  }, []);

  // Lift expand state to App level so navigation and rendering share the same merged chunks
  const {
    isLoading: isExpandLoading,
    expandLines,
    expandAllBetweenChunks,
    expandAllLines,
    collapseExpandedLines,
    prefetchFileContent,
    getMergedChunks,
    hasContextLoadFailed,
  } = useExpandedLines({
    baseCommitish: diffData?.baseCommitish,
    targetCommitish: diffData?.targetCommitish,
    diffIdentity: diffDataVersion,
    capture: diffData?.capture,
  });

  // Where the language server reads the new side of the diff: a named review's capture, or the
  // Git ref the diff shows. A piped diff has neither.
  const codeReviewName = diffData?.capture?.name;
  const codeReviewVersion = diffData?.capture?.version;
  const targetCommitish = diffData?.targetCommitish;
  const codeSource = useMemo<LspSource | null>(() => {
    if (codeReviewName !== undefined && codeReviewVersion !== undefined)
      return { review: codeReviewName, version: codeReviewVersion };
    if (!targetCommitish || targetCommitish === 'stdin') return null;
    return { ref: targetCommitish };
  }, [codeReviewName, codeReviewVersion, targetCommitish]);
  // The code modal: read-only, or the editor for a working-tree tab.
  const [codeView, setCodeView] = useState<{ location: LspLocation; edit: boolean } | null>(null);
  const openCode = useCallback(
    (location: LspLocation) => setCodeView({ location, edit: false }),
    [],
  );
  const editFile = useCallback(
    (path: string, line: number) =>
      setCodeView({ location: { path, line, column: 0, endLine: line, endColumn: 0 }, edit: true }),
    [],
  );
  const closeCode = useCallback(() => setCodeView(null), []);
  const editable = diffData?.editable === true;

  const filesByPath = useMemo(() => {
    const map = new Map<string, DiffResponse['files'][number]>();
    diffData?.files.forEach((file) => {
      map.set(file.path, file);
    });
    return map;
  }, [diffData]);

  // Built while rendering, so the render that receives a refetched diff already draws its lines.
  // A commit with the files drawn empty would collapse the page, and the browser would clamp the
  // reviewer's scroll position to the top.
  const mergedChunksByFile = useMemo(() => {
    const map = new Map<string, MergedChunk[]>();
    renderedFilePaths.forEach((path) => {
      const file = filesByPath.get(path);
      if (file) map.set(path, getMergedChunks(file));
    });
    return map;
  }, [filesByPath, renderedFilePaths, getMergedChunks]);

  // Create files with merged chunks for keyboard navigation
  const canonicalFiles = useMemo(() => {
    if (!diffData) return [];
    return diffData.files.map((file) => ({
      ...file,
      chunks: mergedChunksByFile.get(file.path) ?? file.chunks,
    }));
  }, [diffData, mergedChunksByFile]);

  const fileLineIndexByPath = useMemo(() => {
    const map = new Map<string, ReturnType<typeof buildFileLineIndex>>();
    canonicalFiles.forEach((file) => {
      map.set(file.path, buildFileLineIndex(file));
    });
    return map;
  }, [canonicalFiles]);

  const normalizedThreads = useMemo<CommentThread[]>(
    () =>
      threads.map((thread) => ({
        ...toCommentThread(thread),
        isOutdated:
          thread.scope !== 'review' &&
          isThreadOutdated(thread, fileLineIndexByPath.get(thread.filePath), diffData?.capture),
      })),
    [threads, fileLineIndexByPath, diffData?.capture],
  );
  const displayThreads = useMemo<CommentThread[]>(
    () =>
      includeDeletedComments(threads, deletedComments).map((thread) => ({
        ...toCommentThread(thread),
        deleted: thread.deleted,
        deletedMessageIds: thread.deletedMessageIds,
        isOutdated:
          thread.scope !== 'review' &&
          isThreadOutdated(thread, fileLineIndexByPath.get(thread.filePath), diffData?.capture),
      })),
    [threads, deletedComments, fileLineIndexByPath, diffData?.capture],
  );
  // Comment links name a review; a deleted one has nothing left to show.
  const liveReviewConversations = useMemo(
    () => reviewConversations.filter((review) => !review.deleted),
    [reviewConversations],
  );
  const otherReviews = useMemo(
    () =>
      reviewConversations.filter(
        // A deleted review may share its name with the open one.
        (review) => review.deleted || !diffSelectionsEqual(review.selection, resolvedSelection),
      ),
    [reviewConversations, resolvedSelection],
  );
  const unreadCandidateThreads = useMemo(
    () => [
      ...(hasLoadedComments ? normalizedThreads : []),
      ...otherReviews.flatMap((review) => review.threads),
    ],
    [hasLoadedComments, normalizedThreads, otherReviews],
  );
  // Scoped to the repository because thread IDs are unique, and any review's threads can be
  // marked read from Conversation while another review is open.
  const readMarkScope = diffData ? (diffData.repositoryId ?? 'default') : null;
  const {
    updates: agentUpdates,
    allUpdates: allAgentUpdates,
    setRead: setAgentMessageRead,
  } = useAgentUpdates(unreadCandidateThreads, readMarkScope);
  const replyPulse = useNewReplyPulse(
    allAgentUpdates,
    agentUpdates,
    hasLoadedComments && hasLoadedReviews,
  );
  const unreadReviews = new Set(
    agentUpdates.flatMap(
      (update) =>
        otherReviews.find((review) => review.threads.includes(update.thread))?.key ??
        resolvedSelectionKey ??
        [],
    ),
  );
  const threadsByFile = useMemo(() => {
    const map = new Map<string, CommentThread[]>();
    displayThreads.forEach((thread) => {
      if (thread.scope === 'review') return;
      const entry = map.get(thread.file);
      if (entry) {
        entry.push(thread);
      } else {
        map.set(thread.file, [thread]);
      }
    });
    return map;
  }, [displayThreads]);

  // Keep imported patches canonical for viewed hashes and comment snapshots;
  // rendering and keyboard navigation share only this presentation projection.
  const isImportedPatch = Boolean(diffData?.capture) || diffData?.targetCommitish === 'stdin';

  // The changes-since view of a named review. When the capture is newer than the version of the
  // reviewer's last action, it shows only the changes since that version; the switch at the top of
  // the file list, or the u key, switches to all changes. The switch, and what the reviewer revealed,
  // last until the review or its capture changes.
  const captureVersion = diffData?.capture?.version;
  const reviewedVersion = diffData?.reviewedVersion;
  const deltaContextKey = `${commentsContextKey}|${commentsCaptureKey}`;
  const newSince =
    reviewedVersion !== undefined &&
    captureVersion !== undefined &&
    reviewedVersion < captureVersion
      ? reviewedVersion
      : undefined;
  const [showAllState, setShowAllState] = useState<{ key: string; showAll: boolean }>();
  const showAll = showAllState?.key === deltaContextKey && showAllState.showAll;
  const since = showAll ? undefined : newSince;
  const captureDelta = useCaptureDelta(diffData?.capture?.name, since, commentsCaptureKey);
  const revealKey = `${deltaContextKey}|${since}`;
  const [revealedState, setRevealedState] = useState<{
    key: string;
    files: Set<string>;
    hunks: Map<string, number[]>;
  }>();
  const revealed = revealedState?.key === revealKey ? revealedState : undefined;
  // Switching starts with nothing revealed, also on switching back.
  const toggleShowAll = useCallback(() => {
    setShowAllState((previous) => ({
      key: deltaContextKey,
      showAll: !(previous?.key === deltaContextKey && previous.showAll),
    }));
    setRevealedState(undefined);
  }, [deltaContextKey]);
  const revealFile = useCallback(
    (path: string) =>
      setRevealedState((previous) => {
        const current = previous?.key === revealKey ? previous : undefined;
        return {
          key: revealKey,
          files: new Set([...(current?.files ?? []), path]),
          hunks: current?.hunks ?? new Map<string, number[]>(),
        };
      }),
    [revealKey],
  );
  const revealHunk = useCallback(
    (path: string, hunkIndex: number) =>
      setRevealedState((previous) => {
        const current = previous?.key === revealKey ? previous : undefined;
        const hunks = new Map(current?.hunks);
        hunks.set(path, [...(hunks.get(path) ?? []), hunkIndex]);
        return { key: revealKey, files: current?.files ?? new Set(), hunks };
      }),
    [revealKey],
  );

  const deltaByPath = useMemo(
    () => new Map(captureDelta.delta?.files.map((file) => [file.path, file])),
    [captureDelta.delta],
  );
  const { navigableFiles, unchangedFiles } = useMemo(() => {
    const delta = captureDelta.delta;
    const unchanged = new Set<string>();
    const files = canonicalFiles.map((file) => {
      const threads = threadsByFile.get(file.path) ?? EMPTY_COMMENT_THREADS;
      const chunks =
        isImportedPatch && ignoreWhitespace
          ? hideWhitespaceChanges(file.chunks, threads)
          : file.chunks;
      const fileDelta = deltaByPath.get(file.path);
      if (!delta || !fileDelta) return { ...file, chunks };
      // A file revealed whole shows every hunk, its unchanged ones labeled.
      const shown = hideUnchangedChunks(
        chunks,
        fileDelta,
        delta.since,
        threads,
        revealed?.files.has(file.path) ? 'all' : (revealed?.hunks.get(file.path) ?? []),
      );
      if (shown.unchanged) unchanged.add(file.path);
      return { ...file, chunks: shown.chunks };
    });
    return { navigableFiles: files, unchangedFiles: unchanged };
  }, [
    canonicalFiles,
    isImportedPatch,
    ignoreWhitespace,
    threadsByFile,
    captureDelta.delta,
    deltaByPath,
    revealed,
  ]);
  // Navigation passes over files the changes-since view hides, as it passes over collapsed ones.
  const navigationSkippedFiles = useMemo(
    () =>
      unchangedFiles.size === 0 ? collapsedFiles : new Set([...collapsedFiles, ...unchangedFiles]),
    [collapsedFiles, unchangedFiles],
  );
  const diffFilePaths = useMemo(
    () => new Set(navigableFiles.map((file) => file.path)),
    [navigableFiles],
  );
  const presentationChunksByPath = useMemo(() => {
    const map = new Map<string, MergedChunk[]>();
    navigableFiles.forEach((file) => {
      const canonicalChunks = mergedChunksByFile.get(file.path);
      if (canonicalChunks) {
        map.set(
          file.path,
          canonicalChunks.map((chunk, index) => ({ ...chunk, ...file.chunks[index] })),
        );
      }
    });
    return map;
  }, [navigableFiles, mergedChunksByFile]);
  // The code the diff shows now under a line draft, for drafts sent from Conversation.
  const codeForDraft = useCallback(
    (anchor: LineDraftAnchor) => codeInFiles(navigableFiles, anchor),
    [navigableFiles],
  );

  // State to trigger comment creation from keyboard
  const [commentTrigger, setCommentTrigger] = useState<{
    fileIndex: number;
    chunkIndex: number;
    lineIndex: number;
  } | null>(null);
  const handleWatchReload = useCallback(async () => {
    await fetchDiffDataRef.current?.();
    setReloadVersion((prev) => prev + 1);
    await refreshApproval();
    await refreshSummary();
    // A commit that moves HEAD creates a review on the server without any other event.
    await loadRecentReviewsRef.current?.();
  }, [refreshApproval, refreshSummary]);
  const refreshComments = reviewOps.refresh;
  const refreshSessionComments = sessionOps.refresh;
  const handleCommentsChanged = useCallback(async () => {
    // The event doesn't say which review changed, so re-read them all. Without this, a new
    // reply on another review wouldn't reach the badge until some other event refreshed the list.
    void loadRecentReviewsRef.current?.();
    refreshSessionComments().catch((sessionError: unknown) =>
      console.error('Failed to refresh the comments for every tab:', sessionError),
    );
    try {
      await refreshComments();
    } catch (commentsError) {
      console.error('Failed to refresh comments from server:', commentsError);
    }
  }, [refreshComments, refreshSessionComments]);

  const captureReloadRequestRef = useRef(0);
  const handleCaptureChanged = useCallback(async (reviewName?: string) => {
    const recent = loadRecentReviewsRef.current?.();
    const currentName = selectedRevisionRef.current.reviewName;
    if (!currentName || (reviewName && reviewName !== currentName)) {
      await recent;
      return;
    }
    const request = ++captureReloadRequestRef.current;
    setCaptureReloading(true);
    try {
      await Promise.all([fetchDiffDataRef.current?.(), recent]);
    } finally {
      if (request === captureReloadRequestRef.current) setCaptureReloading(false);
    }
  }, []);

  // Another review's approval or proposal can change what the review bar shows.
  const handleApprovalChanged = useCallback(async () => {
    await Promise.all([refreshApproval(), loadRecentReviewsRef.current?.()]);
  }, [refreshApproval]);
  const handleSummaryChanged = useCallback(async () => {
    await Promise.all([refreshSummary(), loadRecentReviewsRef.current?.()]);
  }, [refreshSummary]);

  const inboxDelivery = useInboxDelivery(resolvedSelection);

  // An agent renamed or deleted a named review; loadRecentReviews moves the open one. The inbox
  // list names reviews, and the server sends no inbox event for an agent's rename.
  const refreshInboxDelivery = inboxDelivery.refresh;
  const handleReviewsChanged = useCallback(async () => {
    await Promise.all([loadRecentReviewsRef.current?.(), refreshInboxDelivery()]);
  }, [refreshInboxDelivery]);

  // File watch for reload functionality - initialize with callback
  const { shouldReload, reload, watchState, isConnected, reconnecting, otherReview, reconnect } =
    useFileWatch(
      handleWatchReload,
      handleCommentsChanged,
      handleApprovalChanged,
      handleSummaryChanged,
      handleCaptureChanged,
      refreshInboxDelivery,
      handleReviewsChanged,
    );
  // Changes that failed to reach the server go again once the live connection opens, after a
  // drop or while changes wait. A first connect with nothing waiting follows the load, which
  // already read the review.
  const retryReviewOps = reviewOps.retry;
  const connectionRef = useRef<'never' | 'open' | 'dropped'>('never');
  const opsWaitingRef = useRef(reviewOps.waiting);
  opsWaitingRef.current = reviewOps.waiting;
  useEffect(() => {
    if (!isConnected) {
      if (connectionRef.current === 'open') connectionRef.current = 'dropped';
      return;
    }
    if (
      connectionRef.current === 'dropped' ||
      (connectionRef.current === 'never' && opsWaitingRef.current)
    )
      retryReviewOps().catch((commentsError: unknown) =>
        console.error('Failed to refresh comments from server:', commentsError),
      );
    connectionRef.current = 'open';
  }, [isConnected, retryReviewOps]);
  // The header robot shows the server's last delivery report, which says nothing once the server
  // is gone: a live connection lost after it opened, or a change that failed to send. The
  // connection starts closed while the page loads, which is not a lost server. connectionRef
  // above tracks the same opening for retries; this copy is state because it changes the page.
  const [connectedOnce, setConnectedOnce] = useState(false);
  if (isConnected && !connectedOnce) setConnectedOnce(true);
  const server: ServerState =
    !isConnected && connectedOnce && reconnecting
      ? 'reconnecting'
      : !isConnected && otherReview
        ? 'replaced'
        : (isConnected || !connectedOnce) && reviewOps.unsaved === null
          ? 'reachable'
          : 'unreachable';
  // The reviewer clicked the robot: try the live connection again, and send the changes that
  // failed without waiting for the next change.
  // The repository keys this page's waiting changes, as it does for useReviewOps above.
  const repositoryId = diffData?.repositoryId ?? 'default';
  const reconnectServer = useCallback(() => {
    reconnect({ repositoryId, agentSessionId: diffData?.reviewContext?.agentSessionId });
    retryReviewOps().catch((commentsError: unknown) =>
      console.error('Failed to refresh comments from server:', commentsError),
    );
  }, [reconnect, repositoryId, diffData?.reviewContext?.agentSessionId, retryReviewOps]);
  // The live connection stops retrying after a few seconds; the network coming back, after a
  // laptop slept or changed networks, does what a click on the robot does.
  useEffect(() => {
    window.addEventListener('online', reconnectServer);
    return () => window.removeEventListener('online', reconnectServer);
  }, [reconnectServer]);

  // Track which file the mouse is over so `v` works without a cursor
  const hoveredFileIndexRef = useRef<number | null>(null);
  const getHoveredFileIndex = useCallback(() => hoveredFileIndexRef.current, []);

  const { cursor, isHelpOpen, setIsHelpOpen, setCursorPosition, rememberFilePosition } =
    useKeyboardNavigation({
      files: navigableFiles,
      comments: normalizedThreads.filter(
        (thread) => thread.scope !== 'review' && thread.scope !== 'file',
      ),
      viewMode: diffMode,
      reviewedFiles: viewedFiles,
      collapsedFiles: navigationSkippedFiles,
      viewedStateReady,
      onToggleReviewed: toggleFileReviewed,
      getHoveredFileIndex,
      onEditLine: editable ? editFile : undefined,
      onCreateComment: () => {
        if (cursor) {
          setCommentTrigger({
            fileIndex: cursor.fileIndex,
            chunkIndex: cursor.chunkIndex,
            lineIndex: cursor.lineIndex,
          });
        }
      },
      onDeleteAllComments: () => {
        if (threads.length > 0 && confirm('Delete all comments?')) {
          clearAllComments();
        }
      },
      onShowCommentsList: () => {
        setPendingLineJump(null);
        setThreadToReveal(null);
        setIsCommentsListOpen(true);
      },
      onToggleFileTree: () => setIsFileTreeOpen((open) => !open),
      onShowAbout: openAbout,
      onToggleChangesSince: newSince === undefined ? undefined : toggleShowAll,
      onRefresh: () => {
        reload();
      },
      // Only a review with the verdict buttons takes a verdict. Unlike its pressed button, the
      // key for the verdict the review already has does nothing: clearing a verdict takes a click.
      onVerdict: (verdict) => {
        // Approve also re-approves an approval that stands on an earlier capture.
        if (
          diffData?.shipIt &&
          (shownVerdict !== verdict || (verdict === 'approve' && olderApproval))
        )
          void handleVerdict(verdict);
      },
    });

  // The line cursor is the one record of where you are. The sidebar highlights its file while
  // that file is on screen, or else the file at the top of the screen.
  const cursorFile = useCursorFile(
    diffScrollContainerRef,
    cursor ? (diffData?.files[cursor.fileIndex]?.path ?? null) : null,
    !loading,
  );
  // The file list has a Change summary row only while the summary says something. That row,
  // rather than the first file, is highlighted while the summary is at the top and no file
  // holds the cursor.

  // Clicking a comment puts the cursor on the comment's line, as following a link to it does.
  // It runs on <main>'s capture phase: every click first clears the cursor (handleGlobalClick,
  // the root's capture handler), and comment controls such as the heading and Resolve stop
  // propagation. It does not run on focus, which also returns to a comment without the reviewer
  // going there (a closing panel restores it, or the window regains it).
  const placeCursorAtComment = (event: SyntheticEvent<HTMLElement>) => {
    if (!(event.target instanceof Element)) return;
    // A link moves the cursor to its own target; placing it here first would be a wasted move.
    if (event.target.closest('a[href]')) return;
    const card = event.target.closest<HTMLElement>('[data-comment-thread-id]');
    if (!card || !event.currentTarget.contains(card)) return;
    const thread = displayThreads.find(
      (candidate) => candidate.id === card.dataset.commentThreadId,
    );
    if (!thread) throw new Error(`No thread ${card.dataset.commentThreadId} for a diff comment`);
    const position = findCommentPosition(thread, navigableFiles);
    if (position) setCursorPosition(position, 'none');
  };

  // While the changes-since view is on, a thread's hunk is revealed before anything acts on the
  // thread: the view collapses an unchanged hunk whose threads are all resolved.
  const revealThreadHunk = (thread: CommentThread) => {
    if (since === undefined || thread.scope === 'review' || thread.scope === 'file') return;
    const position = findCommentPosition(thread, canonicalFiles);
    if (!position) return;
    revealHunk(
      thread.file,
      mergedChunksByFile.get(thread.file)?.[position.chunkIndex]?.originalIndices[0] ??
        position.chunkIndex,
    );
  };

  // The file list's comment count jumps to the file's first comment, which gets the cursor;
  // "first" is by diff position, the order the jump's DOM query finds them in. The cursor moves
  // once the file and its threads' hunks show.
  const handleFirstCommentOpened = (filePath: string) => {
    handleSidebarFileSelected(filePath, 'first-comment');
    if (unchangedFiles.has(filePath)) revealFile(filePath);
    (threadsByFile.get(filePath) ?? EMPTY_COMMENT_THREADS).forEach(revealThreadHunk);
    setRevealedFileCursor({ path: filePath, target: 'first-comment' });
  };

  // Picking a file in the file list, or following a link to one, puts the cursor on its first
  // line; a file with no lines (an image, a binary) clears it, so the top file shows instead.
  const handleFileOpened = (filePath: string) => {
    handleSidebarFileSelected(filePath);
    // A file the changes-since view hides, or may hide once its delta arrives, is revealed; one
    // already hidden gets the cursor once it renders.
    if (unchangedFiles.has(filePath) || (since !== undefined && !captureDelta.delta))
      revealFile(filePath);
    if (unchangedFiles.has(filePath)) {
      setRevealedFileCursor({ path: filePath, target: 'first-line' });
      return;
    }
    const fileIndex = navigableFiles.findIndex((file) => file.path === filePath);
    // The changes-since view can leave the first chunks without lines.
    const chunkIndex =
      navigableFiles[fileIndex]?.chunks.findIndex((chunk) => chunk.lines.length > 0) ?? -1;
    setCursorPosition(
      chunkIndex >= 0
        ? { fileIndex, chunkIndex, lineIndex: 0, side: diffMode === 'split' ? 'left' : 'right' }
        : null,
      'none',
    );
  };

  // A file opened from the file list gets the cursor once anything revealing it has rendered.
  const [revealedFileCursor, setRevealedFileCursor] = useState<{
    path: string;
    target: 'first-line' | 'first-comment';
  } | null>(null);
  useEffect(() => {
    if (revealedFileCursor === null || unchangedFiles.has(revealedFileCursor.path)) return;
    const { path, target } = revealedFileCursor;
    setRevealedFileCursor(null);
    if (target === 'first-comment') {
      const [first] = (threadsByFile.get(path) ?? EMPTY_COMMENT_THREADS)
        .filter((thread) => !thread.deleted)
        .flatMap((thread) => findCommentPosition(thread, navigableFiles) ?? [])
        .sort((a, b) => a.chunkIndex - b.chunkIndex || a.lineIndex - b.lineIndex);
      setCursorPosition(first ?? null, 'none');
      return;
    }
    const fileIndex = navigableFiles.findIndex((file) => file.path === path);
    const chunkIndex =
      navigableFiles[fileIndex]?.chunks.findIndex((chunk) => chunk.lines.length > 0) ?? -1;
    // A file without lines, such as an image, clears the cursor as opening any such file does.
    setCursorPosition(
      chunkIndex >= 0
        ? { fileIndex, chunkIndex, lineIndex: 0, side: diffMode === 'split' ? 'left' : 'right' }
        : null,
      'none',
    );
  }, [
    revealedFileCursor,
    unchangedFiles,
    navigableFiles,
    threadsByFile,
    setCursorPosition,
    diffMode,
  ]);

  const previousPresentationRef = useRef({
    files: navigableFiles,
    ignoreWhitespace,
    captureKey: commentsCaptureKey,
  });
  useEffect(() => {
    const previous = previousPresentationRef.current;
    previousPresentationRef.current = {
      files: navigableFiles,
      ignoreWhitespace,
      captureKey: commentsCaptureKey,
    };
    if (
      cursor &&
      commentsCaptureKey &&
      previous.captureKey === commentsCaptureKey &&
      previous.ignoreWhitespace !== ignoreWhitespace
    ) {
      setCursorPosition(remapWhitespaceCursor(previous.files, navigableFiles, cursor));
    }
  }, [navigableFiles, ignoreWhitespace, commentsCaptureKey, cursor, setCursorPosition]);

  // Viewed button in the diff header: silently remember the toggled file as
  // the navigation position, so keyboard navigation resumes from it without
  // showing any keyboard UI for a mouse interaction
  const handleViewedButtonToggle = useCallback(
    (filePath: string) => {
      void toggleFileReviewed(filePath);
      if (diffData) {
        const fileIndex = diffData.files.findIndex((f) => f.path === filePath);
        if (fileIndex !== -1) {
          rememberFilePosition(fileIndex);
        }
      }
    },
    [toggleFileReviewed, diffData, rememberFilePosition],
  );

  useEffect(() => {
    if (!diffData || !cursor) return;

    const filePath = diffData.files[cursor.fileIndex]?.path;
    if (!filePath || renderedFilePaths.has(filePath)) return;

    ensureFilesRenderedUpTo(filePath);
    requestAnimationFrame(() => {
      setCursorPosition(cursor);
    });
  }, [cursor, diffData, ensureFilesRenderedUpTo, renderedFilePaths, setCursorPosition]);

  const handleLineClick = useCallback(
    (fileIndex: number, chunkIndex: number, lineIndex: number, side: 'left' | 'right') => {
      setCursorPosition({
        fileIndex,
        chunkIndex,
        lineIndex,
        side,
      });
    },
    [setCursorPosition],
  );

  const handleCommentTriggerHandled = useCallback(() => {
    setCommentTrigger(null);
  }, [setCommentTrigger]);

  const shownRequest = approvalRequests.find((review) =>
    diffSelectionsEqual(review.selection, resolvedSelection),
  );
  // Only several reviews need telling apart in a copied prompt.
  const promptReviewTabName = approvalRequests.length > 1 ? shownRequest?.name : undefined;
  // A piped diff has no repository path; gavel's launch directory is the closest match.
  const promptOrigin = useMemo(
    () => ({
      repo: diffData?.reviewContext?.repositoryPath ?? diffData?.reviewContext?.workingDirectory,
      session: diffData?.reviewContext?.agentSessionId,
      sessionName: diffData?.reviewContext?.agentSessionName,
    }),
    [diffData?.reviewContext],
  );
  const handleGenerateThreadPrompt = useCallback(
    (thread: CommentThread) =>
      generateThreadPrompt(thread.id, { ...promptOrigin, reviewTabName: promptReviewTabName }),
    [generateThreadPrompt, promptOrigin, promptReviewTabName],
  );

  const handleMouseDown = (e: React.MouseEvent) => {
    e.preventDefault();
    setIsDragging(true);
    const startX = e.clientX;
    const startWidth = sidebarWidth;

    const handleMouseMove = (e: MouseEvent) => {
      const newWidth = Math.max(
        SIDEBAR_MIN_WIDTH,
        Math.min(SIDEBAR_MAX_WIDTH, startWidth + (e.clientX - startX)),
      );
      setSidebarWidth(newWidth);
    };

    const handleMouseUp = () => {
      setIsDragging(false);
      document.removeEventListener('mousemove', handleMouseMove);
      document.removeEventListener('mouseup', handleMouseUp);
    };

    document.addEventListener('mousemove', handleMouseMove);
    document.addEventListener('mouseup', handleMouseUp);
  };

  const fetchDiffData = useCallback(
    async (selection?: ReviewSelection) => {
      const requestId = diffRequestIdRef.current + 1;
      diffRequestIdRef.current = requestId;
      activeDiffAbortControllerRef.current?.abort();
      const controller = new AbortController();
      activeDiffAbortControllerRef.current = controller;
      try {
        const requestedSelection =
          selection ?? (hasRequestedSelectionRef.current ? selectedRevisionRef.current : undefined);
        const params = new URLSearchParams({
          ignoreWhitespace: String(ignoreWhitespace),
        });
        if (requestedSelection?.reviewName !== undefined) {
          params.set('review', requestedSelection.reviewName);
        } else {
          if (requestedSelection?.baseCommitish)
            params.set('base', requestedSelection.baseCommitish);
          if (requestedSelection?.targetCommitish)
            params.set('target', requestedSelection.targetCommitish);
          if (requestedSelection?.baseMode === 'merge-base')
            params.set('baseMode', requestedSelection.baseMode);
          if (requestedSelection?.retained) params.set('retainedReview', '1');
        }

        const response = await apiFetch(`/api/diff?${params}`, {
          signal: controller.signal,
        });
        if (!response.ok) {
          // The server explains some failures (e.g. a broken ~/.gavel/config.json)
          // in a JSON body; Express's own error pages are HTML.
          const body = (await response.json().catch(() => null)) as { error?: string } | null;
          throw new Error(body?.error ?? 'Failed to fetch diff data');
        }
        const data = (await response.json()) as DiffResponse;
        if (diffRequestIdRef.current !== requestId) {
          return;
        }
        setDiffData(data);
        setDiffDataVersion((prev) => prev + 1);
        const requestedBase = data.requestedBaseCommitish ?? data.baseCommitish;
        const requestedTarget = data.requestedTargetCommitish ?? data.targetCommitish;
        if (requestedBase && requestedTarget) {
          writeReviewLocation({
            ...createDiffSelection(
              requestedBase,
              requestedTarget,
              data.requestedBaseMode,
              data.capture?.name,
            ),
            ...(requestedSelection?.retained ? { retained: true as const } : {}),
          });
        }

        // Update resolved revision state from server response
        setResolvedBaseRevision(
          data.baseCommitish && data.requestedBaseMode !== 'merge-base' ? data.baseCommitish : '',
        );
        if (data.targetCommitish) setResolvedTargetRevision(data.targetCommitish);

        if (!hasRequestedSelectionRef.current) {
          if (requestedBase && requestedTarget) {
            const launchSelection = createDiffSelection(
              requestedBase,
              requestedTarget,
              data.requestedBaseMode,
              data.capture?.name,
            );
            hasRequestedSelectionRef.current = true;
            selectedRevisionRef.current = launchSelection;
            setSelectedRevision(launchSelection);
          }
        }

        if (data.capture && requestedBase && requestedTarget) {
          const namedSelection = createDiffSelection(
            requestedBase,
            requestedTarget,
            data.requestedBaseMode,
            data.capture.name,
          );
          hasRequestedSelectionRef.current = true;
          selectedRevisionRef.current = namedSelection;
          setSelectedRevision(namedSelection);
        }
      } catch (err) {
        if ((err as { name?: string } | null)?.name === 'AbortError') {
          return;
        }
        if (diffRequestIdRef.current !== requestId) {
          return;
        }
        setError(err instanceof Error ? err.message : 'Unknown error');
      } finally {
        if (activeDiffAbortControllerRef.current === controller) {
          activeDiffAbortControllerRef.current = null;
        }
        if (diffRequestIdRef.current === requestId) {
          setLoading(false);
        }
      }
    },
    [ignoreWhitespace],
  );
  fetchDiffDataRef.current = fetchDiffData;

  const previousIgnoreWhitespaceRef = useRef(ignoreWhitespace);
  useEffect(() => {
    const whitespaceChanged = previousIgnoreWhitespaceRef.current !== ignoreWhitespace;
    previousIgnoreWhitespaceRef.current = ignoreWhitespace;
    // Imported patches use a local projection; refetching would only rebuild the same
    // immutable patch and temporarily discard the merged display chunks.
    if (
      whitespaceChanged &&
      (selectedRevisionRef.current.reviewName !== undefined ||
        selectedRevisionRef.current.targetCommitish === 'stdin')
    )
      return;
    void fetchDiffData();
  }, [fetchDiffData, ignoreWhitespace]);

  useEffect(() => {
    return () => {
      activeDiffAbortControllerRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    if (isMobile && diffMode !== 'unified') {
      setDiffMode('unified');
    }
  }, [diffMode, isMobile]);

  // Save only values that changed, so opening gavel writes no settings cookie,
  // including when development mode runs mount effects twice.
  const savedSidebarWidthRef = useRef(sidebarWidth);
  useEffect(() => {
    if (sidebarWidth === savedSidebarWidthRef.current) {
      return;
    }
    savedSidebarWidthRef.current = sidebarWidth;
    saveClientSettings({ sidebarWidth });
  }, [sidebarWidth]);

  // The cookie holds the wide-screen choice; opening and closing the phone drawer leaves it alone.
  const savedSidebarOpenRef = useRef(isFileTreeOpen);
  useEffect(() => {
    if (isMobile || isFileTreeOpen === savedSidebarOpenRef.current) {
      return;
    }
    savedSidebarOpenRef.current = isFileTreeOpen;
    saveClientSettings({ sidebarOpen: isFileTreeOpen });
  }, [isFileTreeOpen, isMobile]);

  // Fetch revision options on mount
  useEffect(() => {
    apiFetch('/api/revisions')
      .then((res) => (res.ok ? res.json() : null))
      .then((data: RevisionsResponse | null) => {
        setRevisionOptions(data);
        if (
          data?.resolvedBase &&
          normalizeBaseMode(currentRequestedBaseModeRef.current) !== 'merge-base'
        ) {
          setResolvedBaseRevision((prev) => prev || data.resolvedBase || '');
        }
        if (data?.resolvedTarget) {
          setResolvedTargetRevision((prev) => prev || data.resolvedTarget || '');
        }
      })
      .catch(() => setRevisionOptions(null));
  }, []);

  const loadRecentReviews = useCallback(async () => {
    const requestId = ++recentReviewsRequestRef.current;
    try {
      const response = await apiFetch('/api/conversation/snapshot');
      if (!response.ok) return;
      const snapshot = (await response.json()) as ConversationSnapshot;
      if (requestId !== recentReviewsRequestRef.current) return;
      if (snapshot.session) setSessionActive(true);
      // Follow the open named review by its ID, which also covers a rename or delete this page
      // missed while disconnected, even when a new review has since taken the name. After a
      // delete the page shows the uncommitted changes, as the server's default view then does.
      const shown = selectedRevisionRef.current;
      const id =
        shown.reviewName === undefined ? undefined : reviewIdsRef.current.get(shown.reviewName);
      const known = snapshot.reviews.find((review) => review.id === id);
      // Every renamed review's waiting changes follow it, whichever review the page shows.
      const previousNames = new Map([...reviewIdsRef.current].map(([name, key]) => [key, name]));
      for (const review of snapshot.reviews) {
        const before = previousNames.get(review.id);
        if (review.capture && before !== undefined && before !== review.capture.name)
          retargetOpsRef.current(before, review.capture.name);
      }
      reviewIdsRef.current = new Map(
        snapshot.reviews.flatMap((review) =>
          review.capture ? [[review.capture.name, review.id]] : [],
        ),
      );
      if (known?.capture && known.capture.name !== shown.reviewName)
        switchReviewRef.current?.({ ...shown, reviewName: known.capture.name, retained: true });
      else if (snapshot.deletedReviews?.some((review) => review.id === id))
        switchReviewRef.current?.(createDiffSelection('HEAD', '.'));
      const reviews = snapshot.reviews.map((review) => ({
        review,
        selection: review.capture
          ? { ...review.selection, reviewName: review.capture.name }
          : review.selection,
        title:
          (review.summary.commitMessage.trim() || review.summary.rationale.trim()).split('\n')[0] ??
          '',
      }));
      setRecentReviews(
        reviews
          .filter(
            ({ review }) =>
              Boolean(review.capture) ||
              review.threads.length > 0 ||
              Boolean(review.summary.commitMessage.trim() || review.summary.rationale.trim()),
          )
          .map(({ review, selection, title }) => ({
            selection,
            capture: review.capture,
            title,
            threadCount: review.threads.length,
          }))
          .reverse(),
      );
      const tabs = verdictTabReviews(snapshot.reviews);
      const tabbedReviews = reviews.filter(({ review }) => tabs.includes(review));
      const requests = tabbedReviews.map(({ review, selection, title }) => ({
        selection,
        name: formatReviewSelection(selection),
        title,
        approval: review.approval,
        withdrawal: review.withdrawal,
      }));
      setApprovalRequests(requests);
      const toConversation = (
        review: ConversationSnapshotReview,
        selection: DiffSelection,
      ): OtherReviewConversation => {
        const conversationThreads = review.threads.map(toCommentThread);
        return {
          key: getDiffSelectionKey(selection),
          name: formatReviewSelection(selection),
          selection,
          threads: conversationThreads,
        };
      };
      setReviewConversations([
        ...reviews
          .filter((entry) => entry.review.threads.length > 0 || tabbedReviews.includes(entry))
          .map(({ review, selection }) => toConversation(review, selection)),
        // A new review may reuse a deleted one's name, so a deleted review is keyed by its ID.
        ...(snapshot.deletedReviews ?? [])
          .filter((review) => review.threads.length > 0)
          .map((review) => ({
            ...toConversation(review, review.selection),
            key: `deleted:${review.id}`,
            deleted: true as const,
          })),
      ]);
      setHasLoadedReviews(true);
      // The picker is gone while an agent asks for approval; so is a dialog it opened.
      if (requests.length > 0) setIsRevisionModalOpen(false);
    } catch (historyError) {
      console.error('Could not load recent reviews:', historyError);
    }
  }, []);

  loadRecentReviewsRef.current = loadRecentReviews;
  useEffect(() => {
    void loadRecentReviews();
  }, [loadRecentReviews]);

  const handleRevisionChange = useCallback(
    async (nextSelection: ReviewSelection) => {
      // Skip if no actual change. A named review's URL and diff ignore retained, so its tab
      // opens nothing new on the review the page launched with.
      if (
        diffSelectionsEqual(nextSelection, selectedRevisionRef.current) &&
        (nextSelection.reviewName !== undefined ||
          nextSelection.retained === selectedRevisionRef.current.retained)
      )
        return;

      // A burst over the review the reviewer has left would celebrate the wrong review.
      stopCelebrationRef.current?.();
      writeReviewLocation(nextSelection);

      hasRequestedSelectionRef.current = true;
      selectedRevisionRef.current = nextSelection;
      setSelectedRevision(nextSelection);
      setLoading(true);
      setError(null);
      await fetchDiffData(nextSelection);
    },
    [fetchDiffData],
  );

  switchReviewRef.current = (selection) => void handleRevisionChange(selection);
  const openReviewFromTab = useCallback(
    (selection: DiffSelection) => void handleRevisionChange({ ...selection, retained: true }),
    [handleRevisionChange],
  );
  const openOtherReviewThread = useCallback(
    (review: OtherReviewConversation, threadId: string) => {
      setThreadToFocus(threadId);
      openReviewFromTab(review.selection);
    },
    [openReviewFromTab],
  );
  const clearThreadToFocus = useCallback(() => setThreadToFocus(null), []);
  // Only the queue starts a turn in the owning Codex chat; a listener subscription cannot.
  const codexReview = /^codex\b/i.test(diffData?.reviewContext?.agent ?? '');
  const deliveryStatus = inboxDelivery.delivery?.status;
  const verdictFollowUp = useVerdictFollowUp({
    reviews: approvalRequests,
    current: resolvedSelection,
    // A verdict the server accepts leaves the review-ops queue before finishVerdict records it,
    // so a verdict still being saved counts; one the server rejects ends with verdictSaving.
    currentHasVerdict: shownVerdict !== undefined || verdictSaving,
    // The reviewer hands the review back with the resume prompt when the verdict did not reach
    // the owning session: the send failed or went unconfirmed, or nothing reaches a Codex chat
    // (a server without an inbox, or no queue). The send settles after the verdict, so the
    // follow-up also reads this while it says the page can be closed. Until the server answers
    // the verdict, the delivery report is an earlier one's.
    requiresResume:
      !verdictSaving &&
      (deliveryStatus === 'failed' ||
        deliveryStatus === 'uncertain' ||
        (codexReview && (deliveryStatus === undefined || deliveryStatus === 'unavailable'))),
    saving: verdictSaving,
    sending: deliveryStatus === 'pending',
    review: diffData?.reviewContext,
    onSwitch: openReviewFromTab,
  });

  // Leaving with a review that has no verdict asks first. Browsers show their own wording and
  // paint the pulse only if the reviewer stays. A page that has lost its server cannot record a
  // verdict, so it does not ask.
  const reviewsNeedVerdict =
    isConnected && Boolean(diffData?.shipIt) && approvalRequests.some(needsVerdict);
  const { pulseNow } = verdictFollowUp;
  useEffect(() => {
    if (!reviewsNeedVerdict) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      pulseNow();
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [reviewsNeedVerdict, pulseNow]);

  // Clear viewed files on initial load if requested via CLI flag; the server clears comments.
  const hasCleanedRef = useRef(false);
  useEffect(() => {
    if (diffData?.clearComments && !hasCleanedRef.current) {
      hasCleanedRef.current = true;
      clearViewedFiles();
    }
  }, [diffData?.clearComments, clearViewedFiles]);

  const reviewPresence = useReviewPresence();
  const reviewContext = diffData?.reviewContext;
  const pageTitle =
    diffData?.title ??
    (reviewContext
      ? `${reviewContext.repositoryName || 'Imported diff'} — gavel (${window.location.host})`
      : undefined);
  const unreadCount = agentUpdates.length;
  useEffect(() => {
    if (!pageTitle) return;
    const previous = document.title;
    document.title = unreadCount > 0 ? `(${unreadCount}) ${pageTitle}` : pageTitle;
    return () => {
      document.title = previous;
    };
  }, [pageTitle, unreadCount]);
  const agentReadContext = useMemo(
    () => ({
      enabled: hasLoadedComments && !captureReloading,
      unreadKeys: new Set(agentUpdates.map((update) => update.key)),
      setRead: setAgentMessageRead,
    }),
    [hasLoadedComments, captureReloading, agentUpdates, setAgentMessageRead],
  );
  const markAllReviewsRepliesRead = useCallback(() => {
    for (const update of agentUpdates) {
      setAgentMessageRead(update.thread.id, update.message.id, update.revision, true);
    }
  }, [agentUpdates, setAgentMessageRead]);
  // Resolving says the reviewer is done with a thread, so its agent replies count as read;
  // reopening leaves them read.
  const toggleThreadResolvedRef = useRef((_threadId: string) => {});
  toggleThreadResolvedRef.current = (threadId: string) => {
    if (!threads.find((thread) => thread.id === threadId)?.resolution?.resolved) {
      for (const update of agentUpdates) {
        if (update.thread.id === threadId) {
          setAgentMessageRead(update.thread.id, update.message.id, update.revision, true);
        }
      }
    }
    const thread = normalizedThreads.find((candidate) => candidate.id === threadId);
    // Resolving would collapse an unchanged hunk under the reviewer's pointer.
    if (thread) revealThreadHunk(thread);
    toggleThreadResolved(threadId);
  };
  // Every file in the diff receives this, so it keeps one identity and reads the latest
  // threads and unread replies through the ref; a new one re-renders the whole diff.
  const handleToggleThreadResolved = useCallback(
    (threadId: string) => toggleThreadResolvedRef.current(threadId),
    [],
  );
  const markThisReviewRepliesRead = useCallback(() => {
    for (const update of agentUpdates) {
      if (normalizedThreads.includes(update.thread)) {
        setAgentMessageRead(update.thread.id, update.message.id, update.revision, true);
      }
    }
  }, [agentUpdates, normalizedThreads, setAgentMessageRead]);

  const handleAddComment = useCallback(
    (
      file: string,
      line: LineNumber,
      body: string,
      codeContent?: string,
      side?: DiffSide,
    ): Promise<void> => {
      addThread({
        filePath: file,
        body,
        side: side || 'new',
        line: typeof line === 'number' ? line : { start: line[0], end: line[1] },
        codeSnapshot:
          codeContent !== undefined
            ? {
                content: codeContent,
                language: undefined,
              }
            : undefined,
      });
      return Promise.resolve();
    },
    [addThread],
  );
  const handleAddFileComment = useCallback(
    (filePath: string, body: string): Promise<void> => {
      addFileThread(filePath, body);
      return Promise.resolve();
    },
    [addFileThread],
  );

  const handleCopyAllComments = () =>
    copyAll(
      generateAllCommentsPrompt({
        ...promptOrigin,
        requestedBaseCommitish: diffData?.requestedBaseCommitish,
        requestedTargetCommitish: diffData?.requestedTargetCommitish,
        baseMode: normalizeBaseMode(diffData?.requestedBaseMode),
        resolvedBaseCommitish: diffData?.baseCommitish,
        resolvedTargetCommitish: diffData?.targetCommitish,
      }),
    );

  const handleReplyToThread = useCallback(
    (threadId: string, body: string): Promise<void> => {
      replyToThread({ threadId, body });
      return Promise.resolve();
    },
    [replyToThread],
  );

  // A thread opened from Conversation lands as a link to it does (jumpToThread below): its
  // file opens if Viewed collapsed it, the cursor moves to its line without scrolling, and the
  // thread reveal scrolls its card in and rings it.
  const handleNavigateToComment = (thread: CommentThread) => {
    if (thread.scope === 'review') return;
    if (isGuideThread(thread)) {
      selectGuideStep(thread.id);
      return;
    }
    if (thread.scope === 'file') {
      if (!navigableFiles.some((file) => file.path === thread.file)) return;
      handleFileOpened(thread.file);
      setThreadToReveal(thread.id);
      return;
    }
    const anchor = threadLineAnchor(thread);
    if (!canShowLinkedLine(anchor)) return;
    handleNavigateToDraftLine(anchor, 'none');
    setThreadToReveal(thread.id);
  };

  // A draft's or comment link's line may sit in hidden context that DiffViewer has not
  // expanded yet (after a reload, or while the file is not rendered); it appears in
  // navigableFiles once DiffViewer does, and the jump waits for it. Until then the view sits
  // at the top of its file. The next click anywhere, or opening Conversation, cancels the wait.
  useEffect(() => {
    if (!pendingLineJump) return;
    const position = findDraftPosition(pendingLineJump, navigableFiles);
    if (!position) return;
    // The scroll to the file would otherwise correct itself back to the header.
    cancelFileScroll();
    setPendingLineJump(null);
    const behavior = pendingJumpBehavior.current;
    requestAnimationFrame(() => setCursorPosition(position, behavior));
  }, [pendingLineJump, navigableFiles, setCursorPosition, cancelFileScroll]);

  // The draft's file may be collapsed (marked viewed after the draft was written), so
  // it opens either way. A line the hunks show gets the cursor once its rows render;
  // scrolling to the file as well would end at its header, because that scroll
  // corrects itself 180 ms later. Otherwise the jump scrolls to the file, which renders
  // it so DiffViewer can expand the draft's context, and waits for the line.
  const handleNavigateToDraftLine = (anchor: LineDraftAnchor, behavior: CursorScroll = 'auto') => {
    // While the changes-since view is on, the target's hunk stays revealed, also when the delta
    // arrives after the jump, as it can for a link the page opened on. A hidden target makes the
    // jump wait for the revealed hunk to render.
    const target = since === undefined ? null : findDraftPosition(anchor, canonicalFiles);
    if (target)
      revealHunk(
        anchor.filePath,
        mergedChunksByFile.get(anchor.filePath)?.[target.chunkIndex]?.originalIndices[0] ??
          target.chunkIndex,
      );
    const position = findDraftPosition(anchor, navigableFiles);
    if (!position) {
      if (unchangedFiles.has(anchor.filePath)) revealFile(anchor.filePath);
      pendingJumpBehavior.current = behavior;
      setPendingLineJump(anchor);
      handleSidebarFileSelected(anchor.filePath);
      return;
    }
    setCollapsedFiles((previous) => {
      if (!previous.has(anchor.filePath)) return previous;
      const next = new Set(previous);
      next.delete(anchor.filePath);
      return next;
    });
    requestAnimationFrame(() => setCursorPosition(position, behavior));
  };

  // A line in a hunk the changes-since view hid, which a jump reveals. Lines the whitespace
  // filter hid do not count.
  const hiddenBySince = (anchor: LineDraftAnchor) => {
    const position = findDraftPosition(anchor, canonicalFiles);
    return (
      position !== null &&
      (
        navigableFiles[position.fileIndex]?.chunks[position.chunkIndex] as
          | PresentationChunk
          | undefined
      )?.unchangedSince !== undefined
    );
  };

  // A comment link's line can show unless the hunks leave it out and the diff cannot load the
  // context around them (a named review's plain unified patch, piped input, an image).
  const canShowLinkedLine = (anchor: LineDraftAnchor) => {
    const file = navigableFiles.find((candidate) => candidate.path === anchor.filePath);
    if (!file || !diffData) return false;
    return (
      findDraftPosition(anchor, navigableFiles) !== null ||
      hiddenBySince(anchor) ||
      (!hasContextLoadFailed(file) &&
        fileCanExpandHiddenLines(file, {
          baseCommitish: diffData.baseCommitish,
          targetCommitish: diffData.targetCommitish,
        }))
    );
  };
  // The guide's steps; see GuideStepsContext. A step no longer in the review shows the overview.
  const guideSteps = useMemo(() => normalizedThreads.filter(isGuideThread), [normalizedThreads]);
  const [selectedGuideStepId, setSelectedGuideStepId] = useState<string | null>(null);
  const activeGuideStepId = guideSteps.some((step) => step.id === selectedGuideStepId)
    ? selectedGuideStepId
    : null;
  const [guideStepToReveal, setGuideStepToReveal] = useState<string | null>(null);
  // Selecting a step moves the cursor to its line, or opens its file, as a link to it does. A
  // step picked in the drawer, by key, or by link also scrolls its lines to a fixed place near
  // the top of the diff (the effect below); one picked by its gutter mark is already in view.
  const selectGuideStep = (threadId: string | null, reveal = true) => {
    setSelectedGuideStepId(threadId);
    const step = guideSteps.find((candidate) => candidate.id === threadId);
    if (!step || step.scope === 'review') return;
    setIsCommentsListOpen(false);
    if (step.scope === 'file') {
      handleFileOpened(step.file);
      return;
    }
    const anchor = threadLineAnchor(step);
    if (!canShowLinkedLine(anchor)) return;
    handleNavigateToDraftLine(anchor, 'none');
    if (reveal) setGuideStepToReveal(step.id);
  };
  // The diff's gutter marks read the steps through context; a stable select keeps every hunk
  // from re-rendering on each App render.
  const selectGuideStepRef = useRef(selectGuideStep);
  selectGuideStepRef.current = selectGuideStep;
  const guideContext = useMemo<GuideSteps>(
    () => ({
      steps: guideSteps,
      activeId: activeGuideStepId,
      select: (threadId) => selectGuideStepRef.current(threadId, false),
    }),
    [guideSteps, activeGuideStepId],
  );
  // The step's lines render with the cursor's jump, which may wait for a file or its context.
  useEffect(() => {
    if (!guideStepToReveal || pendingLineJump) return;
    const frame = requestAnimationFrame(() => {
      const container = diffScrollContainerRef.current;
      // The first mark of the selected step is its first line.
      const mark = container?.querySelector<HTMLElement>('.guide-mark[data-active]');
      if (!container || !mark) return;
      setGuideStepToReveal(null);
      const offset = mark.getBoundingClientRect().top - container.getBoundingClientRect().top;
      container.scrollTo({
        top: container.scrollTop + offset - container.clientHeight * GUIDE_STEP_TOP_RATIO,
        behavior: linkScrollBehavior(),
      });
    });
    return () => cancelAnimationFrame(frame);
  }, [guideStepToReveal, pendingLineJump, cursor]);

  const linkedFilePaths = useMemo(() => navigableFiles.map((file) => file.path), [navigableFiles]);
  const commentLinks = useCommentLinks({
    ready: !loading && hasLoadedComments,
    currentSelection: resolvedSelection,
    reviews: liveReviewConversations,
    threads: normalizedThreads,
    filePaths: linkedFilePaths,
    switchReview: openReviewFromTab,
    canShowLine: canShowLinkedLine,
    jumpToLine: (anchor) => {
      setIsCommentsListOpen(false);
      handleNavigateToDraftLine(anchor, linkScrollBehavior());
    },
    openFile: (filePath) => {
      setIsCommentsListOpen(false);
      handleFileOpened(filePath);
    },
    jumpToFileThread: (filePath, threadId) => {
      if (guideSteps.some((step) => step.id === threadId)) {
        selectGuideStep(threadId);
        return;
      }
      setIsCommentsListOpen(false);
      handleFileOpened(filePath);
      setThreadToReveal(threadId);
    },
    // The line's own scroll would still be animating when the card is measured, so the card
    // reveal below is this jump's only scroll.
    jumpToThread: (anchor, threadId) => {
      if (guideSteps.some((step) => step.id === threadId)) {
        selectGuideStep(threadId);
        return;
      }
      setIsCommentsListOpen(false);
      handleNavigateToDraftLine(anchor, 'none');
      setThreadToReveal(threadId);
    },
    focusInConversation: (threadId) => {
      setThreadToFocus(threadId);
      setIsCommentsListOpen(true);
    },
  });
  // The link notice sits in the header's toast stack, which hides with the header on touch
  // screens; shown there, it would close itself unseen.
  const { revealHeader } = reviewChrome;
  useEffect(() => {
    if (commentLinks.notice !== null) revealHeader();
  }, [commentLinks.notice, revealHeader]);

  // A thread jump moves the cursor to the thread's line without scrolling; this scrolls the
  // comment card below it to the top third of the screen when the card is not fully visible.
  // The card renders with its line, so this waits until any pending line jump has landed and
  // the card exists in the diff: Conversation, still sliding closed, holds a copy of the card
  // under the same id.
  const scrollToElement = useMemo(() => createScrollToElement(), []);
  useEffect(() => {
    if (!threadToReveal || pendingLineJump) return;
    const frame = requestAnimationFrame(() => {
      const card = diffScrollContainerRef.current?.querySelector<HTMLElement>(
        `#${CSS.escape(`comment-thread-${threadToReveal}`)}`,
      );
      if (!card) return;
      setThreadToReveal(null);
      // Focus opens a card the diff shows closed (CommentThreadCard's startCollapsed). Opening
      // rewrites the card's classes, so the scroll and the ring wait a frame for it. Clearing
      // threadToReveal above runs this effect's cleanup, so that frame is not cancelled there.
      card.focus({ preventScroll: true });
      requestAnimationFrame(() => {
        // A review switch in that frame takes the card away.
        if (!card.isConnected) return;
        // The glow holds while a smooth scroll brings the card in, so it is still there on arrival.
        const behavior = linkScrollBehavior();
        const scrolling = scrollToElement(card, behavior) && behavior === 'smooth';
        glowLinkTarget(card, scrolling ? diffScrollContainerRef.current : null);
      });
    });
    return () => cancelAnimationFrame(frame);
  }, [threadToReveal, pendingLineJump, cursor, scrollToElement]);

  const handleOpenInEditor = useCallback(async (filePath: string, lineNumber: number) => {
    try {
      const response = await apiFetch('/api/open-in-editor', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          filePath,
          line: lineNumber,
        }),
      });

      if (!response.ok) {
        const payload: unknown = await response.json().catch(() => null);
        let message = response.statusText;
        if (
          payload &&
          typeof payload === 'object' &&
          'error' in payload &&
          typeof (payload as { error?: unknown }).error === 'string'
        ) {
          message = (payload as { error: string }).error;
        }
        console.error('Failed to open file in editor:', message);
      }
    } catch (error) {
      console.error('Failed to open file in editor:', error);
    }
  }, []);

  const handleGlobalClick = (e: React.MouseEvent) => {
    // Clear cursor position
    setCursorPosition(null);
    setPendingLineJump(null);
    setThreadToReveal(null);

    // Check if clicking on a comment button
    const target = e.target as HTMLElement;
    const isCommentButton = target.closest('[data-comment-button="true"]');
    const isOpenInEditorButton = target.closest('[data-open-in-editor-button="true"]');
    const isShiftRangeClick = e.shiftKey && target.closest('[data-diff-line-row="true"]');

    // Close empty comment forms (unless clicking on a comment button)
    if (!isCommentButton && !isOpenInEditorButton && !isShiftRangeClick) {
      resetEmptyCommentFormsOutside(target);
    }
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center h-dvh bg-github-bg-primary">
        <div className="text-github-text-secondary text-base">Loading diff...</div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="flex flex-col items-center justify-center h-dvh bg-github-bg-primary text-center gap-2">
        <h2 className="text-github-danger text-2xl mb-2">Error</h2>
        <p className="text-github-text-secondary text-base">{error}</p>
      </div>
    );
  }

  if (!diffData) {
    return (
      <div className="flex flex-col items-center justify-center h-dvh bg-github-bg-primary text-center gap-2">
        <h2 className="text-github-danger text-2xl mb-2">No data</h2>
        <p className="text-github-text-secondary text-base">No diff data available</p>
      </div>
    );
  }

  const allFilesViewed =
    diffData.files.length > 0 && viewedFilesInDiffCount === diffData.files.length;
  const canOpenInEditor = diffData.openInEditorAvailable !== false;
  /** The diff's old side of `path` for the editor, when the diff shows the file. */
  const originalUrl = (path: string) => {
    const file = diffData.files.find((candidate) => candidate.path === path);
    if (!file) return undefined;
    const { capture } = diffData;
    return blobUrl(
      file.oldPath ?? file.path,
      capture ? { capture, side: 'old' } : { ref: diffData.baseCommitish ?? 'HEAD' },
    );
  };

  return (
    <ReviewProviders
      agentUpdates={agentReadContext}
      deliveryStatus={deliveryStatus}
      server={server}
      unsent={reviewOps.unsent}
      draftScope={draftScope}
      followCommentLink={commentLinks.follow}
    >
      <div className="h-dvh flex flex-col" onClickCapture={handleGlobalClick}>
        {/* The 0fr row collapses the header group to nothing without measuring it, and the
            diff below grows into the space. */}
        <div
          data-testid="review-chrome"
          data-hidden={reviewChrome.headerHidden ? 'true' : 'false'}
          className="grid min-h-0 transition-[grid-template-rows] duration-200 ease-out motion-reduce:transition-none"
          style={{ gridTemplateRows: reviewChrome.headerHidden ? '0fr' : '1fr' }}
          onFocusCapture={reviewChrome.revealHeader}
        >
          <div ref={reviewChrome.headerRef} className="flex min-h-0 flex-col overflow-hidden">
            <header
              ref={headerRef}
              className="review-toolbar group/header flex shrink-0 flex-wrap items-stretch justify-end gap-1 border-b border-github-border bg-github-bg-secondary px-3 py-2 text-sm text-github-text-primary md:gap-2"
              data-testid="compact-review-header"
            >
              {diffData.capture && (
                <div role="status" aria-label="Named review capture" className="sr-only">
                  <span>{diffData.capture.name}</span>
                  <span>capture v{diffData.capture.version}</span>
                  <span>{diffData.capture.patchDigest.slice(0, 12)}</span>
                </div>
              )}
              <button
                type="button"
                onClick={() => setIsFileTreeOpen(!isFileTreeOpen)}
                className="inline-flex shrink-0 items-center justify-center rounded p-2 hover:bg-github-bg-tertiary"
                title={isFileTreeOpen ? 'Collapse file tree (f)' : 'Expand file tree (f)'}
                aria-expanded={isFileTreeOpen}
                aria-controls="file-tree-panel"
                aria-label="Toggle file tree panel"
              >
                {isFileTreeOpen ? <PanelLeftClose size={18} /> : <PanelLeft size={18} />}
              </button>
              {/* Grows into the space the controls leave; useHeaderFit hides labels to keep the
                  logo, and the logo before the verdict buttons. */}
              <div
                data-header-logo-box
                className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden md:gap-2"
              >
                <h1 data-header-logo className="shrink-0 group-data-hide-logo/header:sr-only">
                  <Logo style={{ height: '18px', color: 'var(--color-github-text-primary)' }} />
                </h1>
                {captureReloading && (
                  <span
                    role="status"
                    className="min-w-0 truncate text-xs text-github-text-secondary"
                  >
                    Updating capture…
                  </span>
                )}
              </div>
              <AgentDeliveryStatus
                delivery={inboxDelivery.delivery}
                server={server}
                onReconnect={reconnectServer}
                review={diffData.reviewContext}
              />
              {/* While an agent asks for approval, this menu is the way between reviews. Picking
                  another comparison would create a review it can't place. */}
              {approvalRequests.length > 0 ? (
                <ReviewMenu
                  reviews={approvalRequests}
                  current={resolvedSelection}
                  fallbackName={diffData.capture?.name ?? diffData.commit}
                  approvals={Boolean(diffData.shipIt)}
                  pulse={verdictFollowUp.pulse}
                  unreadReviews={unreadReviews}
                  onSelect={openReviewFromTab}
                  sessionThreadCount={sessionThreads.filter((thread) => !thread.deleted).length}
                  onOpenSessionConversation={() => {
                    setSessionActive(true);
                    setIsCommentsListOpen(true);
                    requestAnimationFrame(() =>
                      document
                        .getElementById(SESSION_CONVERSATION_ID)
                        ?.scrollIntoView({ block: 'start' }),
                    );
                  }}
                >
                  {diffData.capture && <CaptureDetails capture={diffData.capture} />}
                </ReviewMenu>
              ) : revisionOptions ? (
                <DiffQuickMenu
                  options={revisionOptions}
                  selection={selectedRevision}
                  resolvedBaseRevision={resolvedBaseRevision}
                  resolvedTargetRevision={resolvedTargetRevision}
                  resolvedSelection={resolvedSelection}
                  capture={diffData.capture}
                  onSelectDiff={(selection) => void handleRevisionChange(selection)}
                  onSelectReview={(selection) =>
                    void handleRevisionChange({ ...selection, retained: true })
                  }
                  onOpen={loadRecentReviews}
                  recentReviews={recentReviews.filter(
                    (review) => !diffSelectionsEqual(review.selection, resolvedSelection),
                  )}
                  onOpenAdvanced={() => setIsRevisionModalOpen(true)}
                />
              ) : (
                <HeaderMenu
                  title={diffData.capture?.name ?? diffData.commit}
                  label={
                    <>
                      <GitBranch size={14} aria-hidden="true" />
                      <span className="max-w-[24ch] truncate group-data-hide-review-name/header:sr-only">
                        {diffData.capture?.name ?? diffData.commit}
                      </span>
                    </>
                  }
                >
                  {diffData.capture ? (
                    <CaptureDetails capture={diffData.capture} />
                  ) : (
                    <code className="break-all">{diffData.commit}</code>
                  )}
                </HeaderMenu>
              )}
              <HeaderMenu
                title="More"
                panelWidth="w-44"
                label={
                  <>
                    <Ellipsis size={14} aria-hidden="true" />
                    <span className="sr-only">More</span>
                  </>
                }
              >
                <div className="-m-3 py-1">
                  <button
                    type="button"
                    data-close-menu
                    aria-haspopup="dialog"
                    className="flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-github-bg-tertiary"
                    onClick={() => setIsSettingsOpen(true)}
                  >
                    <Settings size={14} aria-hidden="true" />
                    Settings
                  </button>
                  <button
                    type="button"
                    data-close-menu
                    aria-expanded={isAboutOpen}
                    aria-controls="about-panel"
                    aria-haspopup="dialog"
                    className="flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-github-bg-tertiary"
                    onClick={openAbout}
                  >
                    <Info size={14} aria-hidden="true" />
                    About
                  </button>
                </div>
              </HeaderMenu>
              <ReloadButton
                shouldReload={shouldReload}
                isReloading={watchState.isReloading}
                onReload={reload}
                changeType={watchState.lastChangeType}
                compact
              />
              <button
                type="button"
                aria-label="Conversation"
                aria-expanded={isCommentsListOpen}
                aria-controls="conversation-panel"
                aria-haspopup="dialog"
                aria-describedby="conversation-unread-status"
                title={
                  reviewPresence?.listeners
                    ? 'Conversation — agent listener attached'
                    : 'Conversation — no agent listener attached'
                }
                onClick={() => {
                  setIsAboutOpen(false);
                  setPendingLineJump(null);
                  setIsCommentsListOpen(true);
                }}
                className="relative inline-flex items-center justify-center gap-1.5 rounded-md border border-github-border px-3 py-1.5 font-medium hover:bg-github-bg-tertiary"
              >
                <MessageSquare size={14} aria-hidden="true" />
                <span className="group-data-hide-labels/header:sr-only">Conversation</span>
                {/* On mobile the badge sits on the button's corner, so it doesn't widen the header. */}
                <span
                  id="conversation-unread-status"
                  aria-live="polite"
                  aria-atomic="true"
                  className="inline-flex gap-1 tabular-nums max-md:absolute max-md:-top-1.5 max-md:-right-1"
                >
                  <UnreadBadge count={agentUpdates.length} pulse={replyPulse} />
                  <DraftBadge count={draftCount} />
                  <span className="sr-only">
                    {agentUpdates.length
                      ? `${agentUpdates.length} unread agent message${agentUpdates.length === 1 ? '' : 's'}`
                      : 'No unread agent messages'}
                    {draftCount > 0 && `, ${draftCount} unsent draft${draftCount === 1 ? '' : 's'}`}
                  </span>
                </span>
              </button>
              {diffData.shipIt && (
                <VerdictControl
                  key={commentsContextKey}
                  containerRef={setVerdictControl}
                  verdict={shownVerdict}
                  busy={isShipping || captureReloading}
                  // A withdrawn review takes no new verdict; one it already has can still be cleared.
                  disabled={
                    !approval.ready || !hasLoadedComments || Boolean(shownRequest?.withdrawal)
                  }
                  approveDisabled={!summary.ready}
                  onVerdict={(verdict) => void handleVerdict(verdict)}
                  onClear={() => void handleVerdict('clear')}
                  olderApproval={olderApproval}
                />
              )}
              {/* The verdict toast first, under the verdict buttons it follows; the toasts below
                  it slide up when it closes. */}
              <ToastStack anchor={verdictAnchor ?? headerElement}>
                <VerdictFollowUpNotice
                  anchor={verdictAnchor}
                  step={verdictFollowUp.step}
                  verdict={shownVerdict}
                  delivery={inboxDelivery.delivery}
                  saving={verdictSaving}
                  busy={isShipping || captureReloading}
                  onDismiss={verdictFollowUp.cancel}
                  onProceed={verdictFollowUp.proceed}
                  onUndo={() => void handleVerdict('clear')}
                />
                <UnsavedChangesToast unsaved={reviewOps.unsaved} onSendNow={reviewOps.sendNow} />
                <CommentLinkNotice
                  message={commentLinks.notice}
                  onDismiss={commentLinks.dismissNotice}
                />
                <CopyFailedNotice failure={copyFailure} onDismiss={() => setCopyFailure(null)} />
              </ToastStack>
              {approval.error && (
                <span role="alert" className="w-full text-xs text-github-danger">
                  {approval.error}
                </span>
              )}
              {settingsSaveError && (
                <span role="alert" className="w-full text-xs text-github-danger">
                  {settingsSaveError}
                </span>
              )}
              <AgentDeliveryAlert
                delivery={inboxDelivery.delivery}
                server={server}
                onReconnect={reconnectServer}
                review={diffData.reviewContext}
              />
              {reviewOps.alert && (
                <span role="alert" className="w-full text-xs text-github-danger">
                  {reviewOps.alert}
                </span>
              )}
            </header>
          </div>
        </div>
        {revisionOptions && (
          <RevisionDetailModal
            key={isRevisionModalOpen ? getDiffSelectionKey(selectedRevision) : 'closed'}
            isOpen={isRevisionModalOpen}
            onClose={() => setIsRevisionModalOpen(false)}
            options={revisionOptions}
            selection={selectedRevision}
            resolvedBaseRevision={resolvedBaseRevision}
            resolvedTargetRevision={resolvedTargetRevision}
            onApply={(selection) => void handleRevisionChange(selection)}
          />
        )}

        {isMobile && isFileTreeOpen && (
          <button
            type="button"
            aria-label="Close file tree"
            className="fixed inset-0 bg-black/40 z-30"
            onClick={() => setIsFileTreeOpen(false)}
          />
        )}

        <div className="flex flex-1 overflow-hidden relative">
          <div
            className={`relative overflow-hidden ${!isDragging ? '!transition-all !duration-300 !ease-in-out' : ''}`}
            style={{
              width: isMobile ? '0px' : isFileTreeOpen ? `${sidebarWidth}px` : '0px',
            }}
          >
            <aside
              id="file-tree-panel"
              className={`bg-github-bg-secondary overflow-y-auto flex flex-col ${
                isMobile
                  ? 'fixed inset-y-0 right-0 z-40 w-[min(85vw,360px)] border-l border-github-border slide-over'
                  : 'relative border-r border-github-border'
              }`}
              style={{
                width: isMobile ? 'min(85vw, 360px)' : `${sidebarWidth}px`,
                minWidth: isMobile ? '0px' : '200px',
                maxWidth: isMobile ? 'none' : '600px',
                height: '100%',
                translate: isMobile ? (isFileTreeOpen ? '0' : '100%') : undefined,
              }}
            >
              <div className="flex-1 overflow-y-auto">
                <FileList
                  files={diffData.files}
                  headerStatus={
                    <>
                      {newSince !== undefined && captureVersion !== undefined && (
                        <ChangesSinceSwitch
                          since={newSince}
                          approved={approval.approvedVersion === newSince}
                          showingAll={showAll}
                          delta={captureDelta.delta}
                          error={captureDelta.error}
                          onToggle={toggleShowAll}
                        />
                      )}
                      <div className="mb-3 text-xs text-github-text-secondary">
                        <span className="ui-value">
                          {allFilesViewed
                            ? 'All files viewed'
                            : `${viewedFilesInDiffCount} / ${diffData.files.length} files viewed`}
                        </span>
                        <progress
                          className="mt-1 h-1 w-full accent-github-accent"
                          value={viewedFilesInDiffCount}
                          max={Math.max(1, diffData.files.length)}
                          aria-label="Files viewed"
                        />
                      </div>
                    </>
                  }
                  onScrollToFile={handleFileOpened}
                  onScrollToFirstComment={handleFirstCommentOpened}
                  onFileSelected={isMobile ? handleMobileFileSelected : undefined}
                  comments={normalizedThreads}
                  unreadUpdates={agentUpdates}
                  reviewedFiles={viewedFiles}
                  viewedStateReady={viewedStateReady}
                  onToggleReviewed={toggleFileReviewed}
                  onToggleFolderReviewed={toggleFolderReviewed}
                  selectedFilePath={cursorFile.path ?? topVisibleFile.topFilePath}
                  unchangedFiles={unchangedFiles}
                  unchangedSince={captureDelta.delta?.since}
                />
              </div>
            </aside>
          </div>

          {!isMobile && (
            <div
              className={`bg-github-border hover:bg-github-text-muted cursor-col-resize ${!isDragging ? '!transition-all !duration-300 !ease-in-out' : ''}`}
              style={{
                width: isFileTreeOpen ? '4px' : '0px',
              }}
              onMouseDown={handleMouseDown}
              title="Drag to resize file list"
            />
          )}

          <GuideStepsContext.Provider value={guideContext}>
            <div className="flex min-w-0 flex-1 flex-col">
              <main
                ref={diffScrollContainerRef}
                className="min-h-0 flex-1 overflow-y-auto"
                onClickCapture={placeCursorAtComment}
                onScroll={(event) => {
                  reviewChrome.onScroll(event);
                  topVisibleFile.onScroll(event);
                  cursorFile.onScroll(event);
                }}
              >
                {captureDelta.delta && captureDelta.delta.removedPaths.length > 0 && (
                  <RemovedPathsNotice
                    paths={captureDelta.delta.removedPaths}
                    since={captureDelta.delta.since}
                  />
                )}
                {diffData.files.map((file, fileIndex) => {
                  const fileThreads = threadsByFile.get(file.path) ?? EMPTY_COMMENT_THREADS;
                  const removedHunks = deltaByPath.get(file.path)?.removedHunks ?? 0;
                  const droppedLines = deltaByPath.get(file.path)?.droppedLines ?? 0;
                  const mergedChunks =
                    presentationChunksByPath.get(file.path) ?? EMPTY_MERGED_CHUNKS;
                  const isRendered = renderedFilePaths.has(file.path);
                  return (
                    <div
                      key={file.path}
                      id={getFileElementId(file.path)}
                      data-file-path={file.path}
                      data-rendered={isRendered ? 'true' : 'false'}
                      ref={(node) => registerLazyFileContainer(file.path, node)}
                      className="mb-6"
                      // The changes-since view leaves a file with nothing new out of the diff.
                      hidden={unchangedFiles.has(file.path)}
                      onMouseEnter={() => {
                        hoveredFileIndexRef.current = fileIndex;
                      }}
                      onMouseLeave={() => {
                        if (hoveredFileIndexRef.current === fileIndex) {
                          hoveredFileIndexRef.current = null;
                        }
                      }}
                    >
                      {isRendered ? (
                        <DiffViewer
                          file={file}
                          threads={fileThreads}
                          diffMode={diffMode}
                          reviewedFiles={viewedFiles}
                          viewedStateReady={viewedStateReady}
                          isChangedSinceViewed={changedSinceViewedFiles.has(file.path)}
                          removedHunks={removedHunks}
                          droppedLines={droppedLines}
                          removedSince={captureDelta.delta?.since}
                          onToggleReviewed={handleViewedButtonToggle}
                          collapsedFiles={collapsedFiles}
                          onToggleCollapsed={toggleFileCollapsed}
                          onToggleAllCollapsed={toggleAllFilesCollapsed}
                          onAddComment={handleAddComment}
                          onAddFileComment={handleAddFileComment}
                          onGenerateThreadPrompt={handleGenerateThreadPrompt}
                          onToggleThreadResolved={handleToggleThreadResolved}
                          onRemoveThread={removeThread}
                          onRestoreComment={restoreComment}
                          onReplyToThread={handleReplyToThread}
                          onRemoveMessage={removeMessage}
                          onUpdateMessage={updateMessage}
                          onOpenInEditor={canOpenInEditor ? handleOpenInEditor : undefined}
                          onEditFile={editable ? editFile : undefined}
                          syntaxTheme={settings.syntaxTheme}
                          baseCommitish={diffData.baseCommitish}
                          targetCommitish={diffData.targetCommitish}
                          capture={diffData.capture}
                          cursor={cursor?.fileIndex === fileIndex ? cursor : null}
                          isFocused={cursor?.fileIndex === fileIndex}
                          fileIndex={fileIndex}
                          onLineClick={handleLineClick}
                          commentTrigger={
                            commentTrigger?.fileIndex === fileIndex ? commentTrigger : null
                          }
                          onCommentTriggerHandled={handleCommentTriggerHandled}
                          onRevealHunk={revealHunk}
                          mergedChunks={mergedChunks}
                          expandLines={expandLines}
                          expandAllBetweenChunks={expandAllBetweenChunks}
                          expandAllLines={expandAllLines}
                          collapseExpandedLines={collapseExpandedLines}
                          prefetchFileContent={prefetchFileContent}
                          isExpandLoading={isExpandLoading}
                          diffVersion={diffDataVersion}
                          pendingJump={
                            pendingLineJump?.filePath === file.path ? pendingLineJump : null
                          }
                          contextLoadFailed={hasContextLoadFailed(file)}
                          repositoryPath={diffData.reviewContext?.repositoryPath}
                        />
                      ) : (
                        <div className="bg-github-bg-secondary border border-github-border rounded-md px-4 py-3">
                          <div className="flex items-center justify-between gap-3">
                            <div className="min-w-0">
                              <div className="text-xs ui-heading">Deferred Rendering</div>
                              <div className="text-sm font-mono text-github-text-primary truncate">
                                {renderBidiText(file.path)}
                              </div>
                            </div>
                            <button
                              type="button"
                              onClick={() => ensureFileRendered(file.path)}
                              className="px-3 py-1.5 text-xs rounded border border-github-border text-github-text-secondary hover:text-github-text-primary hover:bg-github-bg-tertiary"
                            >
                              Load now
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </main>
              {/* A review with nothing to read in the guide keeps the whole height for the diff. */}
              {(guideSteps.length > 0 ||
                summary.commitMessage.trim() ||
                summary.rationale.trim() ||
                shownRequest?.withdrawal) && (
                <GuideDrawer
                  steps={guideSteps}
                  activeId={activeGuideStepId}
                  onSelect={selectGuideStep}
                  overview={
                    <ReviewSummaryPanel
                      summary={summary}
                      committed={!diffData.capture && diffData.targetCommitMessage !== undefined}
                      withdrawal={shownRequest?.withdrawal}
                    />
                  }
                  cardProps={{
                    onGeneratePrompt: handleGenerateThreadPrompt,
                    onToggleThreadResolved: handleToggleThreadResolved,
                    onRemoveThread: removeThread,
                    onRestoreComment: restoreComment,
                    onReplyToThread: handleReplyToThread,
                    onRemoveMessage: removeMessage,
                    onUpdateMessage: updateMessage,
                    syntaxTheme: settings.syntaxTheme,
                  }}
                />
              )}
            </div>
          </GuideStepsContext.Provider>
        </div>

        {isSettingsOpen && (
          <SettingsModal
            isOpen={isSettingsOpen}
            onClose={() => setIsSettingsOpen(false)}
            settings={settings}
            onSettingsChange={updateSettings}
            autoViewedPatterns={autoViewedPatterns}
            onAutoViewedPatternsChange={handleAutoViewedPatternsChange}
            diffMode={diffMode}
            onDiffModeChange={handleDiffModeChange}
            splitAvailable={!isMobile}
            ignoreWhitespace={ignoreWhitespace}
            onIgnoreWhitespaceChange={handleIgnoreWhitespaceChange}
          />
        )}

        <HelpModal isOpen={isHelpOpen} onClose={() => setIsHelpOpen(false)} />
        <CodeNavigation source={codeSource} onOpen={openCode} paused={codeView !== null} />
        {codeView && !codeView.edit && (
          <CodeModal
            location={codeView.location}
            note={
              targetCommitish === '.' || targetCommitish === 'working'
                ? undefined
                : 'From the working tree, which can differ from the diff'
            }
            onEdit={editable ? (location) => setCodeView({ location, edit: true }) : undefined}
            appearance={editorAppearance}
            onClose={closeCode}
          />
        )}
        {codeView?.edit && commentSessionQueryString && (
          <EditModal
            location={codeView.location}
            originalUrl={originalUrl(codeView.location.path)}
            sessionQuery={commentSessionQueryString}
            onOpen={openCode}
            onSaved={reload}
            appearance={editorAppearance}
            onClose={closeCode}
          />
        )}
        {aboutSlide.rendered && (
          <AboutPanel
            key={aboutSlide.openings}
            closing={!isAboutOpen}
            context={diffData.reviewContext}
            updateCheckDisabledBy={diffData.updateCheckDisabledBy}
            onClose={closeAbout}
            onShowShortcuts={() => {
              setIsAboutOpen(false);
              setIsHelpOpen(true);
            }}
          />
        )}
        <CommentsListModal
          isOpen={isCommentsListOpen}
          unsentDrafts={{
            diffFilePaths,
            onAddComment: handleAddComment,
            onAddFileComment: handleAddFileComment,
            onNavigateToLine: handleNavigateToDraftLine,
            codeFor: codeForDraft,
          }}
          onClose={() => {
            setIsCommentsListOpen(false);
            setThreadToFocus(null);
          }}
          headerActions={
            <>
              {/* The header's agent status covers reviews an agent session owns. This listener
                  view, with its resume prompt, remains for servers without conversations and for
                  reviews no session owns, which phones' headers have no room to show. */}
              {(!inboxDelivery.delivery || inboxDelivery.delivery.status === 'unavailable') && (
                <ReviewPresenceIndicator
                  presence={reviewPresence}
                  requiresResume={codexReview}
                  replaced={server === 'replaced'}
                  review={diffData.reviewContext}
                />
              )}
              {threads.length > 0 && (
                <CommentsDropdown
                  commentsCount={threads.length}
                  copyStatus={copyAllStatus}
                  onCopyAll={handleCopyAllComments}
                  onDeleteAll={clearAllComments}
                />
              )}
            </>
          }
          unreadUpdates={agentUpdates}
          readScope={commentsContextKey}
          onMarkAllRead={markThisReviewRepliesRead}
          onMarkAllReviewsRead={markAllReviewsRepliesRead}
          otherReviews={otherReviews}
          currentReviewName={
            resolvedSelection ? formatReviewSelection(resolvedSelection) : undefined
          }
          onOpenOtherReviewThread={openOtherReviewThread}
          // Waiting for the server's threads lets it pick the first unread reply.
          focusThreadId={hasLoadedComments ? threadToFocus : null}
          onThreadFocused={clearThreadToFocus}
          onNavigate={handleNavigateToComment}
          comments={displayThreads}
          onAddGeneralComment={(body) => {
            addReviewThread(body);
            return Promise.resolve();
          }}
          sessionSection={
            sessionActive && (
              <SessionConversation
                threads={sessionThreads}
                onAddComment={(body) => {
                  sessionComments.addReviewThread(body);
                  return Promise.resolve();
                }}
                onGenerateThreadPrompt={(thread) =>
                  sessionComments.generateThreadPrompt(thread.id, {
                    ...promptOrigin,
                    reviewTabName: 'All tabs',
                  })
                }
                onToggleThreadResolved={sessionComments.toggleThreadResolved}
                onRemoveThread={sessionComments.removeThread}
                onRestoreComment={sessionComments.restoreComment}
                onReplyToThread={(threadId, body) => {
                  sessionComments.replyToThread({ threadId, body });
                  return Promise.resolve();
                }}
                onRemoveMessage={sessionComments.removeMessage}
                onUpdateMessage={sessionComments.updateMessage}
                syntaxTheme={settings.syntaxTheme}
              />
            )
          }
          onToggleThreadResolved={handleToggleThreadResolved}
          onRemoveThread={removeThread}
          onRestoreComment={restoreComment}
          onGenerateThreadPrompt={handleGenerateThreadPrompt}
          onReplyToThread={handleReplyToThread}
          onRemoveMessage={removeMessage}
          onUpdateMessage={updateMessage}
          syntaxTheme={settings.syntaxTheme}
        />
      </div>
    </ReviewProviders>
  );
}

export default App;
