import { fireEvent, render, screen } from '@testing-library/react';
import { HotkeysProvider } from 'react-hotkeys-hook';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { EditModal } from './EditModal';

const apiFetch = vi.hoisted(() => vi.fn());
vi.mock('../utils/accessToken', () => ({ apiFetch }));

/** A text model with the parts the modal uses. */
function stubModel(initial: string, uri: { scheme: string; path: string }) {
  let value = initial;
  let disposed = false;
  const listeners: (() => void)[] = [];
  return {
    uri,
    getValue: () => value,
    setValue(next: string) {
      value = next;
      for (const listener of listeners) listener();
    },
    onDidChangeContent: (listener: () => void) => listeners.push(listener),
    getLanguageId: () => 'typescript',
    isDisposed: () => disposed,
    dispose: () => {
      disposed = true;
    },
  };
}
type StubModel = ReturnType<typeof stubModel>;

// Monaco does not run in happy-dom: the stub keeps the models the modal makes.
const monaco = vi.hoisted(() => ({
  models: [] as StubModel[],
  /** The gutter marks the editor shows last. */
  marks: [] as { range: { range: number[] }; options: { linesDecorationsClassName: string } }[],
}));
const codeEditor = () => ({
  addCommand: () => {},
  setPosition: () => {},
  revealLineInCenter: () => {},
  focus: () => {},
  dispose: () => {},
  createDecorationsCollection: () => ({
    set: (marks: typeof monaco.marks) => {
      monaco.marks = marks;
    },
  }),
});
vi.mock('../utils/monaco', () => ({
  setMonacoLocationOpener: () => {},
  editorAppearance: () => ({}),
  loadMonaco: async () => ({
    KeyMod: { CtrlCmd: 0 },
    KeyCode: { KeyS: 1, Enter: 2 },
    MarkerSeverity: { Error: 8, Warning: 4, Info: 2, Hint: 1 },
    Uri: { from: (parts: object) => parts },
    Range: class {
      range: number[];
      constructor(...range: number[]) {
        this.range = range;
      }
    },
    editor: {
      getModel: () => null,
      getModels: () => monaco.models.filter((model) => !model.isDisposed()),
      createModel(content: string, _language: string, uri: { scheme: string; path: string }) {
        const model = stubModel(content, uri);
        monaco.models.push(model);
        return model;
      },
      setModelMarkers: () => {},
      create: codeEditor,
      createDiffEditor: () => {
        const modified = codeEditor();
        return { setModel: () => {}, getModifiedEditor: () => modified, dispose: () => {} };
      },
    },
  }),
}));

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

/** Opens `a.ts`, whose disk content is `disk` and whose old side is the line `old`. */
async function open(responses: { put?: Response; file?: object } = {}) {
  monaco.models = [];
  monaco.marks = [];
  apiFetch.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url.startsWith('/api/worktree-file/') && init?.method === 'PUT')
      return responses.put ?? json({ digest: 'saved-digest' });
    if (url.startsWith('/api/worktree-file/'))
      return json({ content: 'disk', digest: 'disk-digest', ...responses.file });
    if (url.startsWith('/api/blob/')) return new Response('old\n');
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
  await vi.waitFor(() => expect(monaco.models).toHaveLength(1));
  const [modified] = monaco.models as [StubModel];
  return { modified, onClose, onSaved };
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

  it('opens the file on disk, marks its changes, and saves from its digest', async () => {
    const { modified, onSaved } = await open();
    expect(modified.getValue()).toBe('disk');
    const marks = () =>
      monaco.marks.map(({ range: { range }, options }) => [
        range[0],
        range[2],
        options.linesDecorationsClassName,
      ]);
    expect(marks()).toEqual([[1, 1, 'edit-gutter-changed']]);
    modified.setValue('old\nmore\n');
    expect(marks()).toEqual([[2, 2, 'edit-gutter-added']]);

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
    const { modified } = await open({
      put: json(
        { error: 'The file changed on disk', content: 'agent', digest: 'agent-digest' },
        409,
      ),
    });
    modified.setValue('edited');
    fireEvent.click(await screen.findByRole('button', { name: /Save/ }));
    await screen.findByText(/changed on disk since you opened it/);
    const diskModels = () =>
      monaco.models.filter((model) => !model.isDisposed() && model.uri.scheme === 'disk');
    await vi.waitFor(() =>
      expect(diskModels().map((model) => model.getValue())).toEqual(['agent']),
    );

    fireEvent.click(screen.getByRole('button', { name: 'Load disk version' }));
    expect(modified.getValue()).toBe('agent');
    expect(diskModels()).toEqual([]);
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
