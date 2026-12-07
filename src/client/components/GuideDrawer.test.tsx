import { fireEvent, render, screen } from '@testing-library/react';
import { HotkeysProvider } from 'react-hotkeys-hook';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { CommentThread } from '../../types/diff';
import { readClientSettings } from '../services/userSettings';

import { GuideDrawer } from './GuideDrawer';

const step = (id: string, body: string, line: number): CommentThread => ({
  id,
  file: 'src/rates.ts',
  line,
  side: 'new',
  createdAt: '2026-12-07T00:00:00Z',
  updatedAt: '2026-12-07T00:00:00Z',
  messages: [
    {
      id: `${id}-1`,
      body,
      origin: 'agent',
      createdAt: '2026-12-07T00:00:00Z',
      updatedAt: '2026-12-07T00:00:00Z',
    },
  ],
});

const STEPS = [
  step('a', 'The tiers replace the flat rate. Keep them sorted.', 7),
  step('b', 'A parcel over the heaviest tier throws.', 15),
];

const cardProps = {
  onGeneratePrompt: () => '',
  onToggleThreadResolved: vi.fn(),
  onReplyToThread: vi.fn(() => Promise.resolve()),
  onRemoveMessage: vi.fn(),
  onUpdateMessage: vi.fn(),
};

function renderDrawer(activeId: string | null, overview: boolean = true) {
  const onSelect = vi.fn();
  render(
    <HotkeysProvider initiallyActiveScopes={['navigation']}>
      <GuideDrawer
        steps={STEPS}
        activeId={activeId}
        onSelect={onSelect}
        overview={overview ? <p>Why this change</p> : null}
        cardProps={cardProps}
      />
    </HotkeysProvider>,
  );
  return onSelect;
}

afterEach(() => {
  document.cookie = 'gavel-settings=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT';
});

describe('GuideDrawer', () => {
  it('lists the overview, then each step by the first sentence of its note', () => {
    renderDrawer(null);
    const items = screen.getAllByRole('listitem').map((item) => item.textContent);
    expect(items).toEqual([
      'Overview',
      '1The tiers replace the flat rate.',
      '2A parcel over the heaviest tier throws.',
    ]);
    // The overview shows until a step is picked.
    expect(screen.getByText('Why this change')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Previous step' })).toBeDisabled();
  });

  it('shows the selected step’s thread, and moves between steps by button and key', () => {
    const onSelect = renderDrawer('a');
    expect(screen.getByText('Step 1 of 2')).toBeInTheDocument();
    expect(
      screen.getByText('The tiers replace the flat rate. Keep them sorted.'),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Next step' }));
    expect(onSelect).toHaveBeenLastCalledWith('b');
    fireEvent.keyDown(document.body, { key: 'J', code: 'KeyJ', shiftKey: true });
    expect(onSelect).toHaveBeenLastCalledWith(null);
    fireEvent.keyDown(document.body, { key: 'L', code: 'KeyL', shiftKey: true });
    expect(onSelect).toHaveBeenLastCalledWith('b');

    fireEvent.click(screen.getByRole('button', { name: /A parcel over the heaviest tier/ }));
    expect(onSelect).toHaveBeenLastCalledWith('b');
  });

  it('stops at the last step', () => {
    renderDrawer('b');
    expect(screen.getByRole('button', { name: 'Next step' })).toBeDisabled();
  });

  it('starts at the first step when the review has no overview', () => {
    renderDrawer('a', false);
    expect(screen.queryByText('Overview')).toBeNull();
    expect(screen.getByRole('button', { name: 'Previous step' })).toBeDisabled();
  });

  it('closes to its title bar and remembers that', () => {
    renderDrawer(null);
    fireEvent.click(screen.getByRole('button', { name: 'Close the guide' }));
    expect(screen.queryByRole('list')).toBeNull();
    expect(readClientSettings().guideDrawerOpen).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Open the guide' }));
    expect(screen.getByRole('list')).toBeInTheDocument();
  });
});
