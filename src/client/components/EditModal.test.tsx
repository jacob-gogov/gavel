import { fireEvent, render, screen } from '@testing-library/react';
import { HotkeysProvider } from 'react-hotkeys-hook';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { EditModal } from './EditModal';

const apiFetch = vi.hoisted(() => vi.fn());
vi.mock('../utils/accessToken', () => ({ apiFetch }));

/** A text model with the parts the modal uses. */
function stubModel(initial: string) {
  let value = initial;
  const listeners: (() => void)[] = [];
  return {
    getValue: () => value,
    setValue(next: string) {
      value = next;
      for (const listener of listeners) listener();
    },
    onDidChangeContent: (listener: () => void) => listeners.push(listener),
    getLanguageId: () => 'typescript',
    isDisposed: () => false,
    dispose: () => {},
  };
}
type StubModel = ReturnType<typeof stubModel>;

// Monaco does not run in happy-dom: the stub keeps the models the modal makes.
const monaco = vi.hoisted(() => ({ models: [] as StubModel[] }));
vi.mock('../utils/monaco', () => ({
  setMonacoLocationOpener: () => {},
  editorAppearance: () => ({}),
  loadMonaco: async () => ({
    KeyMod: { CtrlCmd: 0 },
    KeyCode: { KeyS: 1, Enter: 2 },
    MarkerSeverity: { Error: 8, Warning: 4, Info: 2, Hint: 1 },
    Uri: { from: (parts: object) => parts },
    editor: {
      getModel: () => null,
      getModels: () => monaco.models,
      createModel(content: string) {
        const model = stubModel(content);
        monaco.models.push(model);
        return model;
      },
      setModelMarkers: () => {},
      createDiffEditor: () => {
        const modified = {
          addCommand: () => {},
          setPosition: () => {},
          revealLineInCenter: () => {},
          focus: () => {},
        };
        return {
          setModel: () => {},
          updateOptions: () => {},
          getModifiedEditor: () => modified,
          dispose: () => {},
        };
      },
    },
  }),
}));

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

/** Opens `a.ts`, whose disk content is `disk` and whose old side is `old`. */
async function open(responses: { put?: Response; file?: object } = {}) {
  monaco.models = [];
  apiFetch.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url.startsWith('/api/worktree-file/') && init?.method === 'PUT')
      return responses.put ?? json({ digest: 'saved-digest' });
    if (url.startsWith('/api/worktree-file/'))
      return json({ content: 'disk', digest: 'disk-digest', ...responses.file });
    if (url.startsWith('/api/blob/')) return new Response('old');
    return json([]);
  });
  const onClose = vi.fn();
  const onSaved = vi.fn();
  render(
    <HotkeysProvider initiallyActiveScopes={['navigation']}>
      <EditModal
        location={{ path: 'a.ts', line: 1, column: 0, endLine: 1, endColumn: 0 }}
        originalUrl="/api/blob/a.ts?ref=HEAD"
        sessionQuery="base=HEAD&target=."
        onOpen={() => {}}
        onSaved={onSaved}
        appearance={{ syntaxTheme: 'vsDark', fontFamily: 'monospace', fontSize: 14 }}
        onClose={onClose}
      />
    </HotkeysProvider>,
  );
  await vi.waitFor(() => expect(monaco.models).toHaveLength(2));
  const [modified, original] = monaco.models as [StubModel, StubModel];
  return { modified, original, onClose, onSaved };
}

const puts = () =>
  apiFetch.mock.calls
    .filter(([, init]) => (init as RequestInit | undefined)?.method === 'PUT')
    .map(([url, init]) => ({ url, body: JSON.parse((init as RequestInit).body as string) }));

describe('EditModal', () => {
  afterEach(() => {
    apiFetch.mockReset();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('opens the file on disk against the diff old side and saves from its digest', async () => {
    const { modified, original, onSaved } = await open();
    expect(modified.getValue()).toBe('disk');
    expect(original.getValue()).toBe('old');

    modified.setValue('edited');
    fireEvent.click(await screen.findByRole('button', { name: /Save/ }));
    await screen.findByText('Saved');
    expect(onSaved).toHaveBeenCalledOnce();
    expect(puts()).toEqual([
      {
        url: '/api/worktree-file/a.ts?base=HEAD&target=.',
        body: { content: 'edited', baseDigest: 'disk-digest' },
      },
    ]);
  });

  it('says that a save does not change a review of commits or a patch', async () => {
    const { modified } = await open({
      file: { showsWorkingTree: false, captureDiffers: true },
      put: json({ digest: 'saved-digest', recaptureSkipped: 'not-working-tree' }),
    });
    expect(
      await screen.findByText(/differs from this review's version.*a save does not change it/),
    ).toBeTruthy();

    modified.setValue('edited');
    fireEvent.click(await screen.findByRole('button', { name: /Save/ }));
    await screen.findByText('Saved to disk. The agent gets your change.');
  });

  it('shows the disk version when the file changed, and loads it on request', async () => {
    const { modified, original } = await open({
      put: json(
        { error: 'The file changed on disk', content: 'agent', digest: 'agent-digest' },
        409,
      ),
    });
    modified.setValue('edited');
    fireEvent.click(await screen.findByRole('button', { name: /Save/ }));
    await screen.findByText(/changed on disk since you opened it/);
    expect(original.getValue()).toBe('agent');

    fireEvent.click(screen.getByRole('button', { name: 'Load disk version' }));
    expect(modified.getValue()).toBe('agent');
    expect(original.getValue()).toBe('old');
    expect(screen.queryByText(/changed on disk since you opened it/)).toBeNull();
  });

  it('overwrites from the disk digest when the reviewer keeps their version', async () => {
    let call = 0;
    const { modified } = await open();
    apiFetch.mockImplementation(async (_url: string, init?: RequestInit) => {
      if (init?.method !== 'PUT') return json([]);
      call += 1;
      return call === 1
        ? json({ error: 'The file changed on disk', content: 'agent', digest: 'agent-digest' }, 409)
        : json({ digest: 'saved-digest' });
    });
    modified.setValue('edited');
    fireEvent.click(await screen.findByRole('button', { name: /Save/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Overwrite' }));
    await screen.findByText('Saved');
    expect(puts().map(({ body }) => body)).toEqual([
      { content: 'edited', baseDigest: 'disk-digest' },
      { content: 'edited', baseDigest: 'agent-digest' },
    ]);
  });

  it('asks before it closes with unsaved changes', async () => {
    const { modified, onClose } = await open();
    const confirm = vi.fn(() => false);
    vi.stubGlobal('confirm', confirm);
    modified.setValue('edited');
    await screen.findByTitle('Unsaved changes');
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(confirm).toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();

    confirm.mockReturnValue(true);
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalled();
  });

  it('closes at once without unsaved changes', async () => {
    const { onClose } = await open();
    const confirm = vi.fn();
    vi.stubGlobal('confirm', confirm);
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(confirm).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
  });
});
