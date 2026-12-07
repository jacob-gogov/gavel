import { fireEvent, render, screen, within } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { describe, expect, it, vi } from 'vitest';

import type { ReviewApproval } from '../../types/conversation';
import { createDiffSelection, getDiffSelectionKey } from '../../utils/diffSelection';

import { headerButtonClasses } from './HeaderMenu';
import { ReviewMenu, type ApprovalRequest } from './ReviewMenu';

const request = (name: string, approval: ReviewApproval = {}): ApprovalRequest => ({
  selection: createDiffSelection('base', '.', undefined, name),
  name,
  title: `fix: ${name}`,
  approval,
});
const approved: ReviewApproval = { verdict: 'approve' };
const reviews = [request('parser'), request('tests'), request('docs')];

type Props = ComponentProps<typeof ReviewMenu>;
const renderMenu = (props: Partial<Props> = {}) => {
  const all: Props = {
    reviews,
    current: reviews[0]!.selection,
    fallbackName: 'abc123',
    approvals: true,
    onSelect: vi.fn(),
    ...props,
  };
  const result = render(<ReviewMenu {...all} />);
  return {
    ...result,
    rerender: (next: Partial<Props>) => result.rerender(<ReviewMenu {...all} {...next} />),
  };
};

// The menu's own button, the only one before it opens.
const trigger = () => screen.getByRole('button', { expanded: false });
const openMenu = () => {
  fireEvent.click(screen.getAllByRole('button')[0]!);
  return screen.getByRole('navigation', { name: 'Reviews on this server' });
};
const item = (name: string | RegExp) => within(openMenu()).getByRole('button', { name });

describe('review menu', () => {
  it('names the open review and its place among the reviews', () => {
    renderMenu({ current: reviews[1]!.selection });
    expect(trigger()).toHaveTextContent('tests2 of 3');
    expect(trigger()).toHaveClass(...headerButtonClasses.split(' '));
  });

  it('names the open diff when it is none of the reviews, and marks no review as open', () => {
    renderMenu({ current: createDiffSelection('HEAD^', 'HEAD') });
    expect(trigger()).toHaveTextContent('abc123');
    expect(trigger()).not.toHaveTextContent('of 3');
    for (const button of within(openMenu()).getAllByRole('button')) {
      expect(button).not.toHaveAttribute('aria-current');
    }
  });

  it('opens the conversation for every tab, and counts its threads', () => {
    const onOpen = vi.fn();
    renderMenu({ sessionThreadCount: 2, onOpenSessionConversation: onOpen });
    fireEvent.click(item('All tabs (2)'));
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it('lists every review in creation order, marks the open one, and opens the one clicked', () => {
    const onSelect = vi.fn();
    renderMenu({ current: reviews[1]!.selection, approvals: false, onSelect });
    const items = within(openMenu()).getAllByRole('listitem');
    expect(items.map((listItem) => listItem.textContent)).toEqual([
      'parserfix: parser',
      'testsfix: tests',
      'docsfix: docs',
    ]);
    expect(within(items[1]!).getByRole('button')).toHaveAttribute('aria-current', 'page');

    fireEvent.click(within(items[2]!).getByRole('button'));
    expect(onSelect).toHaveBeenCalledWith(reviews[2]!.selection);
    // The menu closes on a pick.
    expect(screen.queryByRole('navigation')).toBeNull();
  });

  it('shows each review’s verdict, colored and tinted like its verdict button', () => {
    const queue = [
      request('parser', approved),
      request('tests', { verdict: 'reject' }),
      request('docs'),
    ];
    renderMenu({ reviews: queue, current: queue[2]!.selection });
    const parser = item('parser, Approved');
    expect(parser.querySelector('svg')).toHaveClass('text-github-accent', 'lucide-check');
    expect(parser).toHaveClass('bg-github-accent/15');
    const tests = within(screen.getByRole('navigation')).getByRole('button', {
      name: 'tests, Rejected',
    });
    expect(tests.querySelector('[data-verdict="reject"]')).toHaveClass('text-verdict-reject');
    expect(tests).toHaveClass('bg-verdict-reject/15');
    // No verdict yet: neutral, since green would read as approval.
    const docs = within(screen.getByRole('navigation')).getByRole('button', {
      name: 'docs, Needs a verdict',
    });
    expect(docs.querySelector('svg')).toHaveClass('text-github-text-muted');
    expect(docs.className).not.toMatch(/\/15/);
    expect(docs).toHaveClass('border-l-github-accent');
  });

  it('pulses the menu and the reviews without a verdict, replaying on each new pulse', () => {
    const queue = [request('parser', approved), request('docs')];
    const { rerender } = renderMenu({ reviews: queue, pulse: 0 });
    expect(trigger().className).not.toMatch(/verdict-pulse/);

    rerender({ reviews: queue, pulse: 1 });
    expect(trigger()).toHaveClass('verdict-pulse-1');
    expect(item('docs, Needs a verdict')).toHaveClass('verdict-pulse-1');
    expect(
      within(screen.getByRole('navigation')).getByRole('button', { name: 'parser, Approved' })
        .className,
    ).not.toMatch(/verdict-pulse/);
  });

  it('marks unread replies on their review, and on the menu for a review not open', () => {
    const { rerender } = renderMenu({
      unreadReviews: new Set([getDiffSelectionKey(reviews[2]!.selection)]),
    });
    expect(trigger()).toHaveTextContent('unread replies');
    expect(item('docs, Needs a verdict, unread replies')).toBeVisible();
    fireEvent.click(screen.getAllByRole('button')[0]!);

    rerender({
      current: reviews[2]!.selection,
      unreadReviews: new Set([getDiffSelectionKey(reviews[2]!.selection)]),
    });
    expect(trigger()).not.toHaveTextContent('unread replies');
  });

  it('strikes through a withdrawn review, marks it with a red X and tint, and never pulses it', () => {
    const withdrawal = { at: '2026-11-21T12:00:00.000Z', reason: 'Superseded by tests.' };
    const queue = [request('parser', approved), { ...request('tests'), withdrawal }];
    const { rerender } = renderMenu({ reviews: queue, pulse: 1 });
    const tests = item('tests, Withdrawn');
    expect(tests).toHaveAttribute('title', 'Superseded by tests.');
    expect(tests).toHaveClass('bg-github-danger/15');
    expect(tests.className).not.toMatch(/verdict-pulse/);
    expect(within(tests).getByText('tests')).toHaveClass('line-through');
    expect(tests.querySelector('[data-withdrawn]')).toHaveClass('text-github-danger', 'lucide-x');
    fireEvent.click(screen.getAllByRole('button')[0]!);

    // With --no-lgtm a withdrawal still shows.
    rerender({ reviews: queue, approvals: false });
    expect(item('tests, Withdrawn')).toHaveClass('bg-github-danger/15');
  });

  it('draws a bar segment for each verdict some review has, sized by its count', () => {
    const queue = [
      request('parser', approved),
      request('tests', { verdict: 'reject' }),
      request('docs'),
    ];
    const segments = () =>
      Array.from(trigger().querySelectorAll<HTMLElement>('[data-verdict-segment]'));
    const { rerender } = renderMenu({ reviews: queue });
    expect(trigger()).toHaveTextContent('1 approved, 1 rejected, 1 needs a verdict');
    expect(trigger()).toHaveAttribute(
      'title',
      'fix: parser\n1 approved, 1 rejected, 1 needs a verdict',
    );
    expect(segments().map((segment) => segment.style.flexGrow)).toEqual(['1', '1', '1']);
    expect(segments()[1]).toHaveClass('bg-verdict-reject');

    // With --no-lgtm nothing has a verdict to show.
    rerender({ reviews: queue, approvals: false });
    expect(segments()).toEqual([]);
    expect(trigger()).toHaveAttribute('title', 'fix: parser');
  });

  it('shows the open review’s details under the list', () => {
    render(
      <ReviewMenu
        reviews={reviews}
        current={reviews[0]!.selection}
        fallbackName="abc123"
        approvals
        onSelect={vi.fn()}
      >
        <p>Capture v2</p>
      </ReviewMenu>,
    );
    openMenu();
    expect(screen.getByText('Capture v2')).toBeVisible();
  });
});
