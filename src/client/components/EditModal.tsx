import { diffLines } from 'diff';
import { Save, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useHotkeysContext } from 'react-hotkeys-hook';
import type * as Monaco from 'monaco-editor/editor/editor.api';

import type { RecaptureSkipped } from '../../types/conversation';
import type { LspDiagnostic, LspLocation } from '../../types/lsp';
import { isLspPath } from '../../utils/lspPath';
import { fetchBlob, lspRequest, readWorktreeFile, saveWorktreeFile } from '../utils/lsp';
import {
  editorAppearance,
  loadMonaco,
  setMonacoLocationOpener,
  type EditorAppearance,
  type MonacoApi,
} from '../utils/monaco';

const DIAGNOSTICS_DELAY_MS = 500;

interface EditModalProps {
  location: LspLocation;
  /**
   * The `/api/blob` URL of the diff's old side of the file. Without one, as for a file the diff
   * does not show, the old side is the file as the editor opened it.
   */
  originalUrl: string | undefined;
  /** The tab's selection, which the server checks before it reads or writes the file. */
  sessionQuery: string;
  /** Opens another file, read-only, as a definition in it asks. */
  onOpen: (location: LspLocation) => void;
  /** Runs after each save, so the diff behind the modal shows the saved file. */
  onSaved: () => void;
  appearance: EditorAppearance;
  onClose: () => void;
}

interface Editor {
  api: MonacoApi;
  code: Monaco.editor.IStandaloneCodeEditor;
  model: Monaco.editor.ITextModel;
}

interface Actions {
  save: () => Promise<boolean>;
  close: () => void;
  confirmDiscard: () => boolean;
  open: (location: LspLocation) => void;
}

type Status =
  | { kind: 'saving' }
  | { kind: 'saved'; recaptureSkipped: RecaptureSkipped | undefined }
  | { kind: 'error'; message: string };

function markerSeverity(api: MonacoApi, severity: number) {
  const { MarkerSeverity } = api;
  return (
    [MarkerSeverity.Error, MarkerSeverity.Warning, MarkerSeverity.Info][severity - 1] ??
    MarkerSeverity.Hint
  );
}

/**
 * Gutter marks for the lines of `after` that differ from `before`, as an editor shows them: added
 * lines, changed lines, and the place of deleted lines.
 */
function changeMarks(
  api: MonacoApi,
  before: string,
  after: string,
): Monaco.editor.IModelDeltaDecoration[] {
  const marks: Monaco.editor.IModelDeltaDecoration[] = [];
  const mark = (start: number, end: number, kind: 'added' | 'changed' | 'deleted') =>
    marks.push({
      range: new api.Range(start, 1, end, 1),
      options: { isWholeLine: true, linesDecorationsClassName: `edit-gutter-${kind}` },
    });
  let line = 1;
  let removed = false;
  for (const part of diffLines(before, after)) {
    if (part.removed) {
      removed = true;
      continue;
    }
    if (part.added) mark(line, line + part.count - 1, removed ? 'changed' : 'added');
    else if (removed) mark(line, line, 'deleted');
    removed = false;
    line += part.count;
  }
  // Lines deleted at the end of the file mark its last line.
  if (removed) mark(line - 1, line - 1, 'deleted');
  return marks;
}

/** Cmd+S saves; Cmd+Enter saves and closes. */
function addSaveCommands(
  api: MonacoApi,
  target: Monaco.editor.IStandaloneCodeEditor,
  actions: { current: Actions },
) {
  const { KeyMod, KeyCode } = api;
  target.addCommand(KeyMod.CtrlCmd | KeyCode.KeyS, () => void actions.current.save());
  target.addCommand(KeyMod.CtrlCmd | KeyCode.Enter, () => {
    void actions.current.save().then((saved) => {
      if (saved) actions.current.close();
    });
  });
}

/**
 * A working-tree file in a full-screen Monaco editor, which the reviewer edits and saves to disk.
 * Marks in the gutter show the lines that differ from the diff's old side. A save names the content it started from, so a file
 * that changed on disk since is never overwritten without the reviewer's choice.
 */
export function EditModal({
  location,
  originalUrl,
  sessionQuery,
  onOpen,
  onSaved,
  appearance,
  onClose,
}: EditModalProps) {
  const { path } = location;
  const { enableScope, disableScope } = useHotkeysContext();
  const container = useRef<HTMLDivElement>(null);
  const conflictContainer = useRef<HTMLDivElement>(null);
  const [editor, setEditor] = useState<Editor>();
  const [loadError, setLoadError] = useState<string>();
  const [captureDiffers, setCaptureDiffers] = useState(false);
  const [showsWorkingTree, setShowsWorkingTree] = useState(true);
  const [dirty, setDirty] = useState(false);
  const [status, setStatus] = useState<Status>();
  /** The disk's content when a save found that it changed. */
  const [conflict, setConflict] = useState<{ content: string; digest: string }>();
  /** The content the disk has, as far as the editor knows, and its digest. */
  const disk = useRef({ content: '', digest: '' });

  // The latest handlers, for Monaco's commands and the location opener, which register once.
  const actions = useRef<Actions>({
    save: async () => false,
    close: () => {},
    confirmDiscard: () => true,
    open: () => {},
  });

  useEffect(() => {
    disableScope('navigation');
    return () => enableScope('navigation');
  }, [enableScope, disableScope]);

  useEffect(() => {
    let closed = false;
    let created: Editor | undefined;
    let diagnosticsTimer: ReturnType<typeof setTimeout> | undefined;
    void Promise.all([
      loadMonaco(),
      readWorktreeFile(path, sessionQuery),
      originalUrl === undefined ? undefined : fetchBlob(originalUrl),
    ]).then(
      ([api, file, originalContent = file.content]) => {
        if (closed || !container.current) return;
        disk.current = { content: file.content, digest: file.digest };
        setCaptureDiffers(file.captureDiffers === true);
        setShowsWorkingTree(file.showsWorkingTree !== false);
        const uri = api.Uri.from({ scheme: 'file', path: `/${path}` });
        const modified =
          api.editor.getModel(uri) ?? api.editor.createModel(file.content, undefined, uri);
        if (modified.getValue() !== file.content) modified.setValue(file.content);
        const code = api.editor.create(container.current, {
          model: modified,
          automaticLayout: true,
          minimap: { enabled: false },
          ...editorAppearance(api, appearance),
        });
        const marks = code.createDecorationsCollection();
        const showMarks = () => marks.set(changeMarks(api, originalContent, modified.getValue()));
        showMarks();

        const runDiagnostics = () =>
          lspRequest<LspDiagnostic[]>('diagnostics', {
            path,
            line: 1,
            column: 0,
            buffer: modified.getValue(),
          }).then(
            (diagnostics) => {
              if (modified.isDisposed()) return;
              api.editor.setModelMarkers(
                modified,
                'gavel',
                diagnostics.map((diagnostic) => ({
                  startLineNumber: diagnostic.line,
                  startColumn: diagnostic.column + 1,
                  endLineNumber: diagnostic.endLine,
                  endColumn: diagnostic.endColumn + 1,
                  message: diagnostic.message,
                  severity: markerSeverity(api, diagnostic.severity),
                  ...(diagnostic.source && { source: diagnostic.source }),
                  ...(diagnostic.code !== undefined && { code: String(diagnostic.code) }),
                })),
              );
            },
            // Without a language server the editor still edits; it shows no errors.
            () => {},
          );
        const checkable = isLspPath(path);
        if (checkable) void runDiagnostics();
        modified.onDidChangeContent(() => {
          setDirty(modified.getValue() !== disk.current.content);
          showMarks();
          if (!checkable) return;
          clearTimeout(diagnosticsTimer);
          diagnosticsTimer = setTimeout(runDiagnostics, DIAGNOSTICS_DELAY_MS);
        });

        addSaveCommands(api, code, actions);
        const at = { lineNumber: location.line, column: location.column + 1 };
        code.setPosition(at);
        code.revealLineInCenter(at.lineNumber);
        code.focus();

        created = { api, code, model: modified };
        setEditor(created);
      },
      (reason: unknown) => {
        if (!closed) setLoadError(reason instanceof Error ? reason.message : String(reason));
      },
    );
    // A definition in another file opens it read-only; unsaved changes go only when the reviewer
    // says so.
    setMonacoLocationOpener((next) => {
      if (next.path === path) return;
      if (actions.current.confirmDiscard()) actions.current.open(next);
    });
    return () => {
      closed = true;
      clearTimeout(diagnosticsTimer);
      setMonacoLocationOpener(undefined);
      created?.code.dispose();
      for (const model of created?.api.editor.getModels() ?? []) model.dispose();
    };
    // The modal edits one file: a new location mounts a new modal. A save that recaptures the
    // review changes `originalUrl`, and the open editor keeps the old side it loaded.
    // oxlint-disable-next-line react/exhaustive-deps
  }, []);

  // A save that finds the file changed on disk shows the disk version against the reviewer's.
  useEffect(() => {
    if (!editor || !conflict || !conflictContainer.current) return;
    const { api, model } = editor;
    const original = api.editor.createModel(
      conflict.content,
      model.getLanguageId(),
      api.Uri.from({ scheme: 'disk', path: model.uri.path }),
    );
    const diff = api.editor.createDiffEditor(conflictContainer.current, {
      renderSideBySide: false,
      originalEditable: false,
      automaticLayout: true,
      minimap: { enabled: false },
      ...editorAppearance(api, appearance),
    });
    diff.setModel({ original, modified: model });
    addSaveCommands(api, diff.getModifiedEditor(), actions);
    diff.getModifiedEditor().focus();
    return () => {
      diff.dispose();
      original.dispose();
      editor.code.focus();
    };
  }, [editor, conflict, appearance]);

  async function save(): Promise<boolean> {
    if (!editor || status?.kind === 'saving') return false;
    const content = editor.model.getValue();
    setStatus({ kind: 'saving' });
    try {
      const result = await saveWorktreeFile(path, sessionQuery, content, disk.current.digest);
      if (!result.saved) {
        setConflict(result.disk);
        setStatus(undefined);
        return false;
      }
      disk.current = { content, digest: result.digest };
      setDirty(editor.model.getValue() !== content);
      setStatus({ kind: 'saved', recaptureSkipped: result.recaptureSkipped });
      onSaved();
      return true;
    } catch (error) {
      setStatus({ kind: 'error', message: error instanceof Error ? error.message : String(error) });
      return false;
    }
  }

  function endConflict(take: 'disk' | 'mine') {
    if (!editor || !conflict) return;
    disk.current = conflict;
    setConflict(undefined);
    if (take === 'disk') editor.model.setValue(conflict.content);
    else void save();
  }

  function confirmDiscard() {
    return !dirty || confirm('Discard your unsaved changes?');
  }

  function close() {
    if (confirmDiscard()) onClose();
  }

  actions.current = { save, close: onClose, confirmDiscard, open: onOpen };

  return (
    <div
      className="fixed inset-0 z-[60] flex flex-col bg-github-bg-primary"
      role="dialog"
      aria-modal="true"
      aria-label={`Edit: ${path}`}
      onKeyDown={(event) => {
        // Monaco handles Escape first when a widget of its own is open, and its own keys first.
        if (event.defaultPrevented) return;
        if (event.key === 'Escape') close();
        else if ((event.metaKey || event.ctrlKey) && event.key === 's') {
          event.preventDefault();
          void save();
        }
      }}
    >
      <div className="flex items-center gap-2 border-b border-github-border px-4 py-2 text-sm">
        <span className="font-mono text-github-text-primary truncate">
          {path}
          {dirty && <span title="Unsaved changes"> ●</span>}
        </span>
        <StatusText status={status} />
        <div className="ml-auto flex items-center gap-1">
          <button
            type="button"
            className="flex items-center gap-1 rounded px-2 py-1 text-github-text-secondary hover:bg-github-bg-tertiary hover:text-github-text-primary disabled:opacity-40"
            disabled={!editor || !dirty || conflict !== undefined || status?.kind === 'saving'}
            title="Save (Cmd+S). Cmd+Enter saves and closes."
            onClick={() => void save()}
          >
            <Save size={14} />
            Save
          </button>
          <button
            type="button"
            aria-label="Close"
            className="rounded p-1 text-github-text-secondary hover:text-github-text-primary"
            onClick={close}
          >
            <X size={16} />
          </button>
        </div>
      </div>
      {(captureDiffers || !showsWorkingTree) && (
        <div className="border-b border-github-border bg-github-warning/10 px-4 py-2 text-sm text-github-text-primary">
          {showsWorkingTree ? (
            <>
              The file on disk differs from this review's capture. The editor shows the file on
              disk. After you save, the review shows all of the file's changes.
            </>
          ) : (
            <>
              {captureDiffers &&
                "The file on disk differs from this review's version. The editor shows the file on disk. "}
              This review does not show the working tree, so a save does not change it. The agent
              gets your change.
            </>
          )}
        </div>
      )}
      {conflict && (
        <div className="flex items-center gap-3 border-b border-github-border bg-github-danger/10 px-4 py-2 text-sm text-github-text-primary">
          <span>
            The file changed on disk since you opened it. The diff compares the disk version with
            yours.
          </span>
          <button
            type="button"
            className="rounded border border-github-border px-2 py-0.5 hover:bg-github-bg-tertiary"
            onClick={() => endConflict('disk')}
          >
            Load disk version
          </button>
          <button
            type="button"
            className="rounded border border-github-border px-2 py-0.5 hover:bg-github-bg-tertiary"
            onClick={() => endConflict('mine')}
          >
            Overwrite
          </button>
        </div>
      )}
      {loadError && <div className="px-4 py-2 text-sm text-github-danger">{loadError}</div>}
      <div ref={container} className={conflict ? 'hidden' : 'min-h-0 flex-1'} />
      {conflict && <div ref={conflictContainer} className="min-h-0 flex-1" />}
    </div>
  );
}

function StatusText({ status }: { status: Status | undefined }) {
  if (!status) return null;
  if (status.kind === 'saving') return <span className="text-github-text-muted">Saving…</span>;
  if (status.kind === 'error') return <span className="text-github-danger">{status.message}</span>;
  return (
    <span className="text-github-text-muted">
      {status.recaptureSkipped === 'head-moved'
        ? 'Saved. HEAD moved since the capture, so the agent updates the review.'
        : status.recaptureSkipped === 'not-working-tree'
          ? 'Saved to disk. The agent gets your change.'
          : 'Saved'}
    </span>
  );
}
