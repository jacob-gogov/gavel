import { useState } from 'react';

import type { CommentThread } from '../../types/diff';

import { CommentForm } from './CommentForm';
import { CommentThreadCard } from './CommentThreadCard';
import type { AppearanceSettings } from './SettingsModal';

export const SESSION_CONVERSATION_ID = 'session-conversation';

interface SessionConversationProps {
  threads: CommentThread[];
  onAddComment: (body: string) => Promise<void>;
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
 * The comments about every tab on the server, at the top of Conversation in each tab. They live
 * in a review of their own, so each tab shows the same threads.
 */
export function SessionConversation({
  threads,
  onAddComment,
  syntaxTheme,
  ...cardActions
}: SessionConversationProps) {
  const [draft, setDraft] = useState('');
  const sorted = [...threads].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  return (
    <section
      id={SESSION_CONVERSATION_ID}
      aria-label="All tabs"
      className="mb-6 space-y-3 border-b border-github-border pb-5"
    >
      <h3 className="text-sm ui-heading">All tabs</h3>
      {sorted.map((thread) => (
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
          reviewLabel="All tabs"
        />
      ))}
      <CommentForm
        embedded
        submitLabel="Send"
        value={draft}
        onChange={setDraft}
        dismissOnOutsideClick={false}
        autoFocus={false}
        title="Comment on every tab"
        placeholder="Comment or ask about every review on this server…"
        onSubmit={async (body) => {
          const submitted = draft;
          await onAddComment(body);
          setDraft((current) => (current === submitted ? '' : current));
        }}
        onCancel={(text) => {
          if (!text.trim()) setDraft('');
        }}
      />
    </section>
  );
}
