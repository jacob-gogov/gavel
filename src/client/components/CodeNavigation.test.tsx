import { act, render } from '@testing-library/react';
import { HotkeysProvider } from 'react-hotkeys-hook';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { LspLocation } from '../../types/lsp';

import { CodeNavigation } from './CodeNavigation';

const apiFetch = vi.hoisted(() => vi.fn());
vi.mock('../utils/accessToken', () => ({ apiFetch }));
// Monaco does not run in happy-dom; the modal's props tell where it opened.
vi.mock('./CodeModal', () => ({
  CodeModal: ({ location }: { location: LspLocation }) => (
    <div role="dialog">{`${location.path}:${location.line}`}</div>
  ),
}));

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
      url === '/api/lsp/status' ? json({ status: 'idle' }) : json([definition]),
    );
    const call = renderDiff();
    const view = render(
      <HotkeysProvider initiallyActiveScopes={['navigation']}>
        <CodeNavigation source={{ ref: '.' }} workingTree />
      </HotkeysProvider>,
      { container: document.body.appendChild(document.createElement('div')) },
    );
    await vi.waitFor(() => expect(apiFetch).toHaveBeenCalledWith('/api/lsp/status'));
    // The hook listens once the status says the server can start.
    await act(async () => {});
    return { call, view };
  }

  it('scrolls to a definition the diff shows and flashes its line', async () => {
    const { call, view } = await mount({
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
    expect(view.queryByRole('dialog')).toBeNull();
    const [, init] = apiFetch.mock.calls.find(([url]) => url === '/api/lsp/definition')!;
    expect(JSON.parse(init.body)).toEqual({ path: 'main.ts', line: 3, column: 0, ref: '.' });
  });

  it('opens the code modal for a definition outside the diff', async () => {
    const { call, view } = await mount({
      path: 'lib/other.ts',
      line: 40,
      column: 2,
      endLine: 40,
      endColumn: 7,
    });
    cmdClickOn(call, 2);
    await vi.waitFor(() => expect(view.getByRole('dialog')).toHaveTextContent('lib/other.ts:40'));
  });
});
