import { Columns2, Rows2, Save, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useHotkeysContext } from 'react-hotkeys-hook';
import type * as Monaco from 'monaco-editor/editor/editor.api';

import type { RecaptureSkipped } from '../../types/conversation';
import type { LspDiagnostic, LspLocation } from '../../types/lsp';
import { isLspPath } from '../../utils/lspPath';
import { getResolvedTheme } from '../utils/appearanceTheme';
import { fetchBlob, lspRequest, readWorktreeFile, saveWorktreeFile } from '../utils/lsp';
import { loadMonaco, setMonacoLocationOpener, type MonacoApi } from '../utils/monaco';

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
  onClose: () => void;
}

interface Editor {
  api: MonacoApi;
  diff: Monaco.editor.IStandaloneDiffEditor;
  original: Monaco.editor.ITextModel;
  modified: Monaco.editor.ITextModel;
  /** The diff's old side, which the original model shows outside a conflict. */
  originalContent: string;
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
 * A working-tree file in a full-screen Monaco diff editor: the diff's old side against the file,
 * which the reviewer edits and saves to disk. A save names the content it started from, so a file
 * that changed on disk since is never overwritten without the reviewer's choice.
 */
export function EditModal({
  location,
  originalUrl,
  sessionQuery,
  onOpen,
  onSaved,
  onClose,
}: EditModalProps) {
  const { path } = location;
  const { enableScope, disableScope } = useHotkeysContext();
  const container = useRef<HTMLDivElement>(null);
  const [editor, setEditor] = useState<Editor>();
  const [loadError, setLoadError] = useState<string>();
  const [captureDiffers, setCaptureDiffers] = useState(false);
  const [showsWorkingTree, setShowsWorkingTree] = useState(true);
  const [dirty, setDirty] = useState(false);
  const [sideBySide, setSideBySide] = useState(false);
  const [status, setStatus] = useState<Status>();
  /** The disk's content when a save found that it changed. */
  const [conflict, setConflict] = useState<{ content: string; digest: string }>();
  /** The content the disk has, as far as the editor knows, and its digest. */
  const disk = useRef({ content: '', digest: '' });

  // The latest handlers, for Monaco's commands and the location opener, which register once.
  const actions = useRef<{
    save: () => Promise<boolean>;
    close: () => void;
    confirmDiscard: () => boolean;
    open: (location: LspLocation) => void;
  }>({ save: async () => false, close: () => {}, confirmDiscard: () => true, open: () => {} });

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
        const diff = api.editor.createDiffEditor(container.current, {
          renderSideBySide: false,
          originalEditable: false,
          automaticLayout: true,
          minimap: { enabled: false },
          fontSize: 13,
          theme: getResolvedTheme() === 'dark' ? 'vs-dark' : 'vs',
        });
        const uri = api.Uri.from({ scheme: 'file', path: `/${path}` });
        const modified =
          api.editor.getModel(uri) ?? api.editor.createModel(file.content, undefined, uri);
        if (modified.getValue() !== file.content) modified.setValue(file.content);
        const original = api.editor.createModel(
          originalContent,
          modified.getLanguageId(),
          api.Uri.from({ scheme: 'original', path: `/${path}` }),
        );
        diff.setModel({ original, modified });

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
          if (!checkable) return;
          clearTimeout(diagnosticsTimer);
          diagnosticsTimer = setTimeout(runDiagnostics, DIAGNOSTICS_DELAY_MS);
        });

        const target = diff.getModifiedEditor();
        const { KeyMod, KeyCode } = api;
        target.addCommand(KeyMod.CtrlCmd | KeyCode.KeyS, () => void actions.current.save());
        target.addCommand(KeyMod.CtrlCmd | KeyCode.Enter, () => {
          void actions.current.save().then((saved) => {
            if (saved) actions.current.close();
          });
        });
        const at = { lineNumber: location.line, column: location.column + 1 };
        target.setPosition(at);
        target.revealLineInCenter(at.lineNumber);
        target.focus();

        created = { api, diff, original, modified, originalContent };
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
      created?.diff.dispose();
      for (const model of created?.api.editor.getModels() ?? []) model.dispose();
    };
    // The modal edits one file: a new location mounts a new modal. A save that recaptures the
    // review changes `originalUrl`, and the open editor keeps the old side it loaded.
    // oxlint-disable-next-line react/exhaustive-deps
  }, []);

  useEffect(() => {
    editor?.diff.updateOptions({ renderSideBySide: sideBySide });
  }, [editor, sideBySide]);

  async function save(): Promise<boolean> {
    if (!editor || status?.kind === 'saving') return false;
    const content = editor.modified.getValue();
    setStatus({ kind: 'saving' });
    try {
      const result = await saveWorktreeFile(path, sessionQuery, content, disk.current.digest);
      if (!result.saved) {
        // The old side shows the disk's version, so the diff is the reviewer's version against it.
        editor.original.setValue(result.disk.content);
        setConflict(result.disk);
        setStatus(undefined);
        return false;
      }
      disk.current = { content, digest: result.digest };
      setDirty(editor.modified.getValue() !== content);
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
    editor.original.setValue(editor.originalContent);
    setConflict(undefined);
    if (take === 'disk') editor.modified.setValue(conflict.content);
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
            className="flex items-center gap-1 rounded px-2 py-1 text-github-text-secondary hover:bg-github-bg-tertiary hover:text-github-text-primary"
            onClick={() => setSideBySide((value) => !value)}
          >
            {sideBySide ? <Rows2 size={14} /> : <Columns2 size={14} />}
            {sideBySide ? 'Inline' : 'Side by side'}
          </button>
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
      <div ref={container} className="min-h-0 flex-1" />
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
