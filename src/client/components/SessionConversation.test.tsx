import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import type { CommentThread } from '../../types/diff';

import { SessionConversation } from './SessionConversation';

const thread: CommentThread = {
  id: 'all-1',
  scope: 'review',
  createdAt: '2026-12-07T00:00:00.000Z',
  updatedAt: '2026-12-07T00:00:00.000Z',
  messages: [
    {
      id: 'all-1',
      body: 'Name every flag the same way',
      author: 'User',
      createdAt: '2026-12-07T00:00:00.000Z',
      updatedAt: '2026-12-07T00:00:00.000Z',
    },
  ],
};

const actions = {
  onGenerateThreadPrompt: () => '',
  onToggleThreadResolved: vi.fn(),
  onReplyToThread: vi.fn(async () => {}),
  onRemoveMessage: vi.fn(),
  onUpdateMessage: vi.fn(),
};

describe('SessionConversation', () => {
  it('labels its threads as being about every tab', () => {
    render(<SessionConversation threads={[thread]} onAddComment={vi.fn()} {...actions} />);
    expect(screen.getByRole('region', { name: 'All tabs' })).toBeInTheDocument();
    expect(screen.getByText('Name every flag the same way')).toBeInTheDocument();
    // The section heading and the thread's place both name every tab.
    expect(screen.getAllByText('All tabs')).toHaveLength(2);
  });

  it('sends a comment for every tab and clears the form', async () => {
    const onAddComment = vi.fn(async () => {});
    render(<SessionConversation threads={[]} onAddComment={onAddComment} {...actions} />);
    const field = screen.getByPlaceholderText('Comment or ask about every review on this server…');
    fireEvent.change(field, { target: { value: 'Keep commit subjects short' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await vi.waitFor(() => expect(onAddComment).toHaveBeenCalledWith('Keep commit subjects short'));
    await vi.waitFor(() => expect(field).toHaveValue(''));
  });
});
