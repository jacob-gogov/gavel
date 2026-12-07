import { act, render, screen } from '@testing-library/react';
import { HotkeysProvider } from 'react-hotkeys-hook';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { LspLocation } from '../../types/lsp';

import { HOVER_DELAY_MS } from '../hooks/useCodeNavigation';

import { CodeNavigation } from './CodeNavigation';

const apiFetch = vi.hoisted(() => vi.fn());
vi.mock('../utils/accessToken', () => ({ apiFetch }));

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

/** Two files of a diff; `main.ts` calls `greet` on its line 3. */
function renderDiff() {
  document.body.innerHTML = `
    <div data-file-path="greet.ts">
      <div data-lsp-line="1"><span>+</span><span>export function greet() {}</span></div>
    </div>
    <div data-file-path="main.ts">
      <div data-lsp-line="3"><span>+</span><span id="call">greet();</span></div>
    </div>`;
  return document.getElementById('call')!.firstChild!;
}

function cmdClickOn(node: Node, offset: number) {
  document.caretPositionFromPoint = () =>
    ({ offsetNode: node, offset }) as unknown as CaretPosition;
  node.parentElement!.dispatchEvent(
    new MouseEvent('click', {
      bubbles: true,
      metaKey: true,
      ctrlKey: true,
      clientX: 5,
      clientY: 5,
    }),
  );
}

describe('CodeNavigation', () => {
  beforeEach(() => {
    vi.spyOn(Range.prototype, 'getClientRects').mockReturnValue([
      { left: 0, right: 100, top: 0, bottom: 100 },
    ] as unknown as DOMRectList);
    Element.prototype.scrollIntoView = vi.fn();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    apiFetch.mockReset();
  });

  async function mount(definition: LspLocation) {
    apiFetch.mockImplementation(async (url: string) =>
      url === '/api/lsp/status'
        ? json({ status: 'idle' })
        : url === '/api/lsp/hover'
          ? json({ markdown: 'function greet(): void' })
          : json([definition]),
    );
    const call = renderDiff();
    const onOpen = vi.fn();
    render(
      <HotkeysProvider initiallyActiveScopes={['navigation']}>
        <CodeNavigation source={{ ref: '.' }} onOpen={onOpen} paused={false} />
      </HotkeysProvider>,
      { container: document.body.appendChild(document.createElement('div')) },
    );
    await vi.waitFor(() => expect(apiFetch).toHaveBeenCalledWith('/api/lsp/status'));
    // The hook listens once the status says the server can start.
    await act(async () => {});
    return { call, onOpen };
  }

  it('scrolls to a definition the diff shows and flashes its line', async () => {
    const { call, onOpen } = await mount({
      path: 'greet.ts',
      line: 1,
      column: 16,
      endLine: 1,
      endColumn: 21,
    });
    cmdClickOn(call, 2);
    const target = document.querySelector<HTMLElement>('[data-lsp-line="1"]')!;
    await vi.waitFor(() => expect(target.classList.contains('code-nav-flash')).toBe(true));
    expect(target.scrollIntoView).toHaveBeenCalled();
    expect(onOpen).not.toHaveBeenCalled();
    const [, init] = apiFetch.mock.calls.find(([url]) => url === '/api/lsp/definition')!;
    expect(JSON.parse(init.body)).toEqual({ path: 'main.ts', line: 3, column: 0, ref: '.' });
  });

  it('opens the code modal for a definition outside the diff', async () => {
    const definition = { path: 'lib/other.ts', line: 40, column: 2, endLine: 40, endColumn: 7 };
    const { call, onOpen } = await mount(definition);
    cmdClickOn(call, 2);
    await vi.waitFor(() => expect(onOpen).toHaveBeenCalledWith(definition));
  });

  describe('hover card', () => {
    const DEFINITION = { path: 'greet.ts', line: 1, column: 16, endLine: 1, endColumn: 21 };
    const pointAt = (element: Element) =>
      element.dispatchEvent(
        new MouseEvent('pointermove', { bubbles: true, clientX: 5, clientY: 5 }),
      );
    const wait = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

    async function showCard() {
      const { call } = await mount(DEFINITION);
      vi.useFakeTimers();
      document.caretPositionFromPoint = () =>
        ({ offsetNode: call, offset: 2 }) as unknown as CaretPosition;
      pointAt(call.parentElement!);
      await wait(HOVER_DELAY_MS - 1);
      expect(screen.queryByRole('tooltip')).toBeNull();
      await wait(1);
      await wait(0);
      expect(screen.getByText('function greet(): void')).toBeVisible();
      return screen.getByRole('tooltip');
    }
    afterEach(() => vi.useRealTimers());

    it('stays while the pointer crosses other text into it, and closes after the pointer leaves', async () => {
      const card = await showCard();
      pointAt(document.body);
      await wait(200);
      pointAt(card);
      await wait(1000);
      expect(screen.getByRole('tooltip')).toBe(card);

      pointAt(document.body);
      await wait(400);
      expect(screen.queryByRole('tooltip')).toBeNull();
    });

    it('shows no card while a hover loads once the language server is ready', async () => {
      const { call } = await mount(DEFINITION);
      let answer: (response: Response) => void = () => {};
      apiFetch.mockImplementation(async (url: string) =>
        url === '/api/lsp/hover'
          ? new Promise<Response>((resolve) => (answer = resolve))
          : json({ status: 'ready' }),
      );
      vi.useFakeTimers();
      document.caretPositionFromPoint = () =>
        ({ offsetNode: call, offset: 2 }) as unknown as CaretPosition;
      pointAt(call.parentElement!);
      await wait(HOVER_DELAY_MS);
      // Before the server answered once, the card says it is starting.
      expect(screen.getByRole('tooltip')).toHaveTextContent('Loading TypeScript…');
      answer(json({ markdown: 'function greet(): void' }));
      await wait(0);
      expect(screen.getByRole('tooltip')).toHaveTextContent('function greet(): void');

      // Now ready: the next hover shows nothing until its text arrives.
      pointAt(document.body);
      await wait(1000);
      pointAt(call.parentElement!);
      await wait(HOVER_DELAY_MS);
      expect(screen.queryByRole('tooltip')).toBeNull();
      answer(json({ markdown: 'function greet(): void' }));
      await wait(0);
      expect(screen.getByRole('tooltip')).toHaveTextContent('function greet(): void');
    });

    it('closes at once on a scroll of the page, but not on a scroll inside it', async () => {
      const card = await showCard();
      act(() => void card.dispatchEvent(new Event('scroll')));
      expect(screen.getByRole('tooltip')).toBe(card);

      act(() => void document.body.dispatchEvent(new Event('scroll')));
      expect(screen.queryByRole('tooltip')).toBeNull();
    });

    it('closes on Escape, and Escape goes no further', async () => {
      await showCard();
      const onKey = vi.fn();
      document.addEventListener('keydown', onKey);
      const escape = () =>
        act(
          () =>
            void document.body.dispatchEvent(
              new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
            ),
        );
      escape();
      expect(screen.queryByRole('tooltip')).toBeNull();
      expect(onKey).not.toHaveBeenCalled();
      // With no card, Escape reaches the page as before.
      escape();
      expect(onKey).toHaveBeenCalledTimes(1);
      document.removeEventListener('keydown', onKey);
    });
  });
});
