import { FloatingPortal, autoUpdate, flip, offset, shift, useFloating } from '@floating-ui/react';
import { X } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';

import type { LspHover, LspLocation, LspStatus } from '../../types/lsp';
import {
  KEEP_HOVER_ATTRIBUTE,
  useCodeNavigation,
  type CodeTarget,
} from '../hooks/useCodeNavigation';
import { fetchLspStatus, fetchWorkingFile, lspRequest, type LspSource } from '../utils/lsp';

import { CodeModal } from './CodeModal';
import { CommentBodyRenderer } from './CommentBodyRenderer';

const FLASH_CLASS = 'code-nav-flash';
const FLASH_MS = 1500;

/** The new-side diff line at `location`, when the open tab renders it. */
function diffLineAt(location: LspLocation): HTMLElement | null {
  const file = document.querySelector(`[data-file-path="${CSS.escape(location.path)}"]`);
  return file?.querySelector<HTMLElement>(`[data-lsp-line="${location.line}"]`) ?? null;
}

interface HoverState {
  target: CodeTarget;
  /** Undefined while the request runs. */
  markdown?: string | undefined;
}

interface ReferencesState {
  word: string;
  locations?: LspLocation[] | undefined;
  error?: string | undefined;
}

interface CodeNavigationProps {
  /** Where the server reads the diff's new side; null when the diff has none, as for stdin. */
  source: LspSource | null;
  /** The diff's new side is the working tree, which the code modal shows. */
  workingTree: boolean;
}

/**
 * TypeScript hover, Cmd+click to the definition, and Shift+F12 for references in the diff. A
 * definition in a line the tab renders scrolls there; any other opens the code modal.
 */
export function CodeNavigation({ source, workingTree }: CodeNavigationProps) {
  const [status, setStatus] = useState<LspStatus>('unavailable');
  const [hover, setHover] = useState<HoverState | null>(null);
  const [references, setReferences] = useState<ReferencesState | null>(null);
  const [modal, setModal] = useState<LspLocation | null>(null);
  const pending = useRef<AbortController | null>(null);

  useEffect(() => {
    if (!source) return;
    void fetchLspStatus().then(setStatus);
  }, [source]);

  const request = useCallback(
    (target: CodeTarget) => ({
      path: target.path,
      line: target.line,
      column: target.column,
      ...source!,
    }),
    [source],
  );

  const navigate = useCallback((location: LspLocation) => {
    const line = diffLineAt(location);
    if (!line) {
      setModal(location);
      return;
    }
    line.scrollIntoView({ block: 'center' });
    line.classList.add(FLASH_CLASS);
    setTimeout(() => line.classList.remove(FLASH_CLASS), FLASH_MS);
  }, []);

  const showHover = useCallback(
    (target: CodeTarget) => {
      pending.current?.abort();
      const controller = new AbortController();
      pending.current = controller;
      setHover({ target });
      lspRequest<LspHover | null>('hover', request(target), controller.signal).then(
        (result) => {
          setStatus('ready');
          if (result) setHover({ target, markdown: result.markdown });
          else setHover(null);
        },
        () => {
          if (!controller.signal.aborted) setHover(null);
        },
      );
    },
    [request],
  );

  const goToDefinition = useCallback(
    (target: CodeTarget) => {
      lspRequest<LspLocation[]>('definition', request(target)).then(
        ([first]) => {
          if (!first) {
            setHover({ target, markdown: '_No definition found_' });
            return;
          }
          setHover(null);
          navigate(first);
        },
        (error: unknown) =>
          setHover({
            target,
            markdown: `_${error instanceof Error ? error.message : String(error)}_`,
          }),
      );
    },
    [request, navigate],
  );

  const findReferences = useCallback(
    (target: CodeTarget) => {
      setHover(null);
      setReferences({ word: target.word });
      lspRequest<LspLocation[]>('references', request(target)).then(
        (locations) => setReferences({ word: target.word, locations }),
        (error: unknown) =>
          setReferences({
            word: target.word,
            error: error instanceof Error ? error.message : String(error),
          }),
      );
    },
    [request],
  );

  useCodeNavigation({
    enabled: source !== null && status !== 'unavailable' && modal === null,
    onHover: showHover,
    onLeave: () => {
      pending.current?.abort();
      setHover(null);
    },
    onDefinition: goToDefinition,
    onReferences: findReferences,
  });

  return (
    <>
      {hover && (
        <HoverCard
          hover={hover}
          loadingLabel={status === 'ready' ? 'Loading…' : 'Loading TypeScript…'}
          onDefinition={() => goToDefinition(hover.target)}
          onReferences={() => findReferences(hover.target)}
        />
      )}
      {references && (
        <ReferencesPanel
          references={references}
          onNavigate={navigate}
          onClose={() => setReferences(null)}
        />
      )}
      {modal && (
        <CodeModal
          location={modal}
          note={workingTree ? undefined : 'From the working tree, which can differ from the diff'}
          onClose={() => setModal(null)}
        />
      )}
    </>
  );
}

function HoverCard({
  hover,
  loadingLabel,
  onDefinition,
  onReferences,
}: {
  hover: HoverState;
  loadingLabel: string;
  onDefinition: () => void;
  onReferences: () => void;
}) {
  const { refs, floatingStyles } = useFloating({
    open: true,
    placement: 'top-start',
    middleware: [offset(4), flip(), shift({ padding: 8 })],
    whileElementsMounted: autoUpdate,
  });
  const { range } = hover.target;
  useEffect(() => {
    refs.setPositionReference({
      getBoundingClientRect: () => range.getBoundingClientRect(),
      getClientRects: () => range.getClientRects(),
    });
  }, [refs, range]);

  return (
    <FloatingPortal>
      <div
        ref={refs.setFloating}
        style={floatingStyles}
        {...{ [KEEP_HOVER_ATTRIBUTE]: '' }}
        role="tooltip"
        className="z-[56] max-w-[36rem] rounded border border-github-border bg-github-bg-primary text-xs shadow-lg"
      >
        <div className="max-h-72 overflow-auto px-3 py-2">
          {hover.markdown === undefined ? (
            <span className="text-github-text-muted">{loadingLabel}</span>
          ) : (
            <CommentBodyRenderer body={hover.markdown} textSizeClass="text-xs" />
          )}
        </div>
        {hover.markdown !== undefined && (
          <div className="flex gap-3 border-t border-github-border px-3 py-1 text-github-text-secondary">
            <button type="button" className="hover:text-github-text-primary" onClick={onDefinition}>
              Go to definition
            </button>
            <button type="button" className="hover:text-github-text-primary" onClick={onReferences}>
              Find references
            </button>
          </div>
        )}
      </div>
    </FloatingPortal>
  );
}

/**
 * A reference's line: the diff's own line when the tab renders it, because the diff can show
 * another version than the working tree.
 */
function lineText(location: LspLocation, workingTreeLines: string[] | undefined) {
  const text =
    diffLineAt(location)?.lastElementChild?.textContent ?? workingTreeLines?.[location.line - 1];
  return text?.trim();
}

function ReferencesPanel({
  references,
  onNavigate,
  onClose,
}: {
  references: ReferencesState;
  onNavigate: (location: LspLocation) => void;
  onClose: () => void;
}) {
  const { locations } = references;
  const [lines, setLines] = useState<Record<string, string[]>>({});

  // Each row shows its line's text, read once per file.
  useEffect(() => {
    if (!locations) return;
    let stale = false;
    for (const path of new Set(locations.map((location) => location.path))) {
      fetchWorkingFile(path).then(
        (content) => {
          if (!stale) setLines((current) => ({ ...current, [path]: content.split('\n') }));
        },
        // A row whose file cannot be read shows its line number only.
        () => {},
      );
    }
    return () => {
      stale = true;
    };
  }, [locations]);

  const byFile = new Map<string, LspLocation[]>();
  for (const location of locations ?? []) {
    byFile.set(location.path, [...(byFile.get(location.path) ?? []), location]);
  }

  return (
    <aside
      aria-label="References"
      className="fixed right-4 top-20 bottom-4 z-[55] flex w-[28rem] flex-col rounded border border-github-border bg-github-bg-primary text-sm shadow-lg"
      onKeyDown={(event) => {
        if (event.key === 'Escape') onClose();
      }}
    >
      <div className="flex items-center gap-2 border-b border-github-border px-3 py-2">
        <span className="ui-heading truncate">
          References to <code className="font-mono">{references.word}</code>
          {locations && ` (${locations.length})`}
        </span>
        <button
          type="button"
          aria-label="Close references"
          className="ml-auto rounded p-1 text-github-text-secondary hover:text-github-text-primary"
          onClick={onClose}
        >
          <X size={14} />
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-auto py-1">
        {references.error && <p className="px-3 py-2 text-github-danger">{references.error}</p>}
        {!locations && !references.error && (
          <p className="px-3 py-2 text-github-text-muted">Finding references…</p>
        )}
        {[...byFile].map(([path, fileLocations]) => (
          <section key={path} className="mb-2">
            <h4 className="truncate px-3 py-1 font-mono text-xs text-github-text-secondary">
              {path}
            </h4>
            {fileLocations.map((location) => (
              <button
                key={`${location.line}:${location.column}`}
                type="button"
                className="flex w-full gap-2 px-3 py-0.5 text-left font-mono text-xs hover:bg-github-bg-secondary"
                onClick={() => onNavigate(location)}
              >
                <span className="w-10 shrink-0 text-right text-github-text-muted">
                  {location.line}
                </span>
                <span className="truncate text-github-text-primary">
                  {lineText(location, lines[path])}
                </span>
              </button>
            ))}
          </section>
        ))}
      </div>
    </aside>
  );
}
