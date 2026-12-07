import { ArrowLeft, ArrowRight, Pencil, X } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useHotkeysContext } from 'react-hotkeys-hook';
import type * as Monaco from 'monaco-editor/editor/editor.api';

import type { LspLocation } from '../../types/lsp';
import {
  editorAppearance,
  fileModel,
  loadMonaco,
  setMonacoLocationOpener,
  type EditorAppearance,
  type MonacoApi,
} from '../utils/monaco';

interface CodeModalProps {
  location: LspLocation;
  /** Shown beside the path, such as where the code comes from. */
  note?: string | undefined;
  /** Opens the shown file in the editor; absent when the tab's files cannot be edited. */
  onEdit?: ((location: LspLocation) => void) | undefined;
  appearance: EditorAppearance;
  onClose: () => void;
}

/**
 * A repository file in a read-only Monaco editor, full screen. Hover, Cmd+click, and Shift+F12
 * work as in the diff; Back and Forward walk the locations opened here.
 */
export function CodeModal({ location, note, onEdit, appearance, onClose }: CodeModalProps) {
  const { enableScope, disableScope } = useHotkeysContext();
  const container = useRef<HTMLDivElement>(null);
  const [monaco, setMonaco] = useState<{
    api: MonacoApi;
    editor: Monaco.editor.IStandaloneCodeEditor;
  }>();
  const [history, setHistory] = useState({ stack: [location], index: 0 });
  const [error, setError] = useState<string>();
  const current = history.stack[history.index]!;

  const open = useCallback((next: LspLocation) => {
    setHistory(({ stack, index }) => ({
      stack: [...stack.slice(0, index + 1), next],
      index: index + 1,
    }));
  }, []);

  // The diff's keys stay off while the modal is open.
  useEffect(() => {
    disableScope('navigation');
    return () => enableScope('navigation');
  }, [enableScope, disableScope]);

  useEffect(() => {
    let closed = false;
    let created: { api: MonacoApi; editor: Monaco.editor.IStandaloneCodeEditor } | undefined;
    void loadMonaco().then((api) => {
      if (closed || !container.current) return;
      const editor = api.editor.create(container.current, {
        model: null,
        readOnly: true,
        automaticLayout: true,
        minimap: { enabled: false },
        ...editorAppearance(api, appearance),
      });
      created = { api, editor };
      setMonaco(created);
    });
    setMonacoLocationOpener(open);
    return () => {
      closed = true;
      setMonacoLocationOpener(undefined);
      created?.editor.dispose();
      // The next modal reads the files again, so it shows their content as it is then.
      for (const model of created?.api.editor.getModels() ?? []) model.dispose();
    };
  }, [open, appearance]);

  useEffect(() => {
    if (!monaco) return;
    let stale = false;
    let highlight: Monaco.editor.IEditorDecorationsCollection | undefined;
    setError(undefined);
    fileModel(monaco.api, current.path).then(
      (model) => {
        if (stale) return;
        monaco.editor.setModel(model);
        const range = new monaco.api.Range(
          current.line,
          current.column + 1,
          current.endLine,
          current.endColumn + 1,
        );
        // A selection would take the first Escape, so the target is a highlight instead.
        highlight = monaco.editor.createDecorationsCollection([
          { range, options: { inlineClassName: 'code-nav-target' } },
        ]);
        monaco.editor.setPosition(range.getStartPosition());
        monaco.editor.revealRangeInCenter(range);
        monaco.editor.focus();
      },
      (reason: unknown) => {
        if (!stale) setError(reason instanceof Error ? reason.message : String(reason));
      },
    );
    return () => {
      stale = true;
      highlight?.clear();
    };
  }, [monaco, current]);

  return (
    <div
      className="fixed inset-0 z-[60] flex flex-col bg-github-bg-primary"
      role="dialog"
      aria-modal="true"
      aria-label={`Code: ${current.path}`}
      onKeyDown={(event) => {
        // Monaco handles Escape first when a widget of its own is open.
        if (event.key === 'Escape' && !event.defaultPrevented) onClose();
      }}
    >
      <div className="flex items-center gap-2 border-b border-github-border px-4 py-2 text-sm">
        <button
          type="button"
          aria-label="Back"
          className="rounded p-1 text-github-text-secondary hover:text-github-text-primary disabled:opacity-40"
          disabled={history.index === 0}
          onClick={() => setHistory((value) => ({ ...value, index: value.index - 1 }))}
        >
          <ArrowLeft size={16} />
        </button>
        <button
          type="button"
          aria-label="Forward"
          className="rounded p-1 text-github-text-secondary hover:text-github-text-primary disabled:opacity-40"
          disabled={history.index === history.stack.length - 1}
          onClick={() => setHistory((value) => ({ ...value, index: value.index + 1 }))}
        >
          <ArrowRight size={16} />
        </button>
        <span className="font-mono text-github-text-primary truncate">
          {current.path}:{current.line}
        </span>
        {note && <span className="text-github-text-muted truncate">{note}</span>}
        {onEdit && (
          <button
            type="button"
            className="ml-auto flex items-center gap-1 rounded px-2 py-1 text-github-text-secondary hover:bg-github-bg-tertiary hover:text-github-text-primary"
            onClick={() => {
              const position = monaco?.editor.getPosition();
              const line = position?.lineNumber ?? current.line;
              const column = position ? position.column - 1 : current.column;
              onEdit({ path: current.path, line, column, endLine: line, endColumn: column });
            }}
          >
            <Pencil size={14} />
            Edit
          </button>
        )}
        <button
          type="button"
          aria-label="Close"
          className={`${onEdit ? '' : 'ml-auto '}rounded p-1 text-github-text-secondary hover:text-github-text-primary`}
          onClick={onClose}
        >
          <X size={16} />
        </button>
      </div>
      {error && <div className="px-4 py-2 text-sm text-github-danger">{error}</div>}
      <div ref={container} className="min-h-0 flex-1" />
    </div>
  );
}
