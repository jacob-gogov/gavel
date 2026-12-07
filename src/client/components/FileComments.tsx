import type { ReactNode } from 'react';

import type { CommentThread } from '../../types/diff';
import {
  useCommentDraft,
  useFileDraftAnchors,
  type FileDraftAnchor,
} from '../hooks/useCommentDrafts';
import { renderBidiText } from '../utils/bidiControls';

import { CommentForm } from './CommentForm';
import { CommentThreadCard } from './CommentThreadCard';
import type { AppearanceSettings } from './SettingsModal';

interface FileCommentComposerProps {
  anchor: FileDraftAnchor;
  title?: ReactNode;
  // Only the form the reviewer just opened takes focus; a restored draft does not.
  autoFocus: boolean;
  onSubmit: (body: string) => Promise<void>;
  onClose: () => void;
  // Escape in a form with text keeps the draft and the form; when given (the
  // Conversation panel), this is called too, to close the panel.
  onEscape?: () => void;
}

/** The comment form for a whole file, saved as a draft as a line's form is. */
export function FileCommentComposer({
  anchor,
  title,
  autoFocus,
  onSubmit,
  onClose,
  onEscape,
}: FileCommentComposerProps) {
  const draft = useCommentDraft(anchor);
  return (
    <CommentForm
      value={draft.body}
      onChange={draft.setBody}
      onSubmit={async (body) => {
        await onSubmit(body);
        draft.clear();
        onClose();
      }}
      onCancel={(text) => {
        // Cancel passes '', so only Escape in a form with text is kept.
        if (text.trim()) {
          onEscape?.();
          return;
        }
        draft.clear();
        onClose();
      }}
      filename={anchor.filePath}
      title={title ?? <>Comment on {renderBidiText(anchor.filePath)}</>}
      placeholder="Comment or ask about this whole file…"
      autoFocus={autoFocus}
      draftKey={draft.key}
    />
  );
}

interface FileCommentsProps {
  filePath: string;
  /** The file's threads; FileComments shows only the file-scope ones. */
  threads: CommentThread[];
  composerOpen: boolean;
  onCloseComposer: () => void;
  onAddFileComment: (filePath: string, body: string) => Promise<void>;
  onGenerateThreadPrompt: (thread: CommentThread) => string;
  onToggleThreadResolved: (threadId: string) => void;
  onRemoveThread?: (threadId: string) => void;
  onRestoreComment?: (threadId: string, messageId?: string) => void;
  onReplyToThread: (threadId: string, body: string) => Promise<void>;
  onRemoveMessage: (threadId: string, messageId: string) => void;
  onUpdateMessage: (threadId: string, messageId: string, newBody: string) => void;
  syntaxTheme?: AppearanceSettings['syntaxTheme'];
}

/**
 * The threads on a whole file, and its comment form, between the file header and the first
 * hunk. A saved draft keeps the form open, as a line draft keeps its form.
 */
export function FileComments({
  filePath,
  threads,
  composerOpen,
  onCloseComposer,
  onAddFileComment,
  syntaxTheme,
  ...cardActions
}: FileCommentsProps) {
  const fileThreads = threads
    .filter((thread) => thread.scope === 'file')
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const hasDraft = useFileDraftAnchors(filePath).length > 0;
  if (fileThreads.length === 0 && !composerOpen && !hasDraft) return null;
  return (
    <div
      className="space-y-2 border-b border-github-border bg-[var(--bg-secondary)] px-4 py-2"
      data-file-comments={filePath}
    >
      {fileThreads.map((thread) => (
        <CommentThreadCard
          key={thread.id}
          thread={thread}
          onGeneratePrompt={cardActions.onGenerateThreadPrompt}
          onToggleThreadResolved={cardActions.onToggleThreadResolved}
          onRemoveThread={cardActions.onRemoveThread}
          onRestoreComment={cardActions.onRestoreComment}
          onReplyToThread={cardActions.onReplyToThread}
          onRemoveMessage={cardActions.onRemoveMessage}
          onUpdateMessage={cardActions.onUpdateMessage}
          syntaxTheme={syntaxTheme}
        />
      ))}
      {(composerOpen || hasDraft) && (
        <FileCommentComposer
          anchor={{ kind: 'file', filePath }}
          autoFocus={composerOpen}
          onSubmit={(body) => onAddFileComment(filePath, body)}
          onClose={onCloseComposer}
        />
      )}
    </div>
  );
}
