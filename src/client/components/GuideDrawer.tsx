import { ChevronDown, ChevronLeft, ChevronRight } from 'lucide-react';
import { useRef, useState, type ComponentProps, type PointerEvent, type ReactNode } from 'react';
import { useHotkeys } from 'react-hotkeys-hook';

import type { CommentThread } from '../../types/diff';
import { guideStepTitle } from '../contexts/GuideStepsContext';
import { readClientSettings, saveClientSettings } from '../services/userSettings';

import { CommentThreadCard } from './CommentThreadCard';

const HEIGHT_SETTING = 'guideDrawerHeight';
const OPEN_SETTING = 'guideDrawerOpen';
const DEFAULT_HEIGHT_PX = 280;
const MIN_HEIGHT_PX = 120;
// The diff above keeps at least this share of the window.
const MAX_SHARE = 0.75;

const readSavedHeight = () => {
  const height = readClientSettings()[HEIGHT_SETTING];
  return typeof height === 'number' && Number.isFinite(height) ? height : DEFAULT_HEIGHT_PX;
};

const iconButtonClasses =
  'inline-flex h-7 w-7 shrink-0 items-center justify-center rounded text-github-text-secondary hover:bg-github-bg-tertiary hover:text-github-text-primary disabled:opacity-40 disabled:hover:bg-transparent';

type CardProps = Omit<ComponentProps<typeof CommentThreadCard>, 'thread'>;

interface GuideDrawerProps {
  /** The guide's steps, in step order. */
  steps: readonly CommentThread[];
  /** The selected step, or null for the overview. */
  activeId: string | null;
  /** Selects a step, or the overview with null. */
  onSelect: (threadId: string | null) => void;
  /** The change summary, shown as the first stop; null when the review has none. */
  overview: ReactNode;
  cardProps: CardProps;
}

/**
 * The reading guide under the diff. The agent's notes leave the code and become steps here,
 * so the code reads without breaks: the list on the left, the selected step's thread on the
 * right. Its top edge resizes it, and the height is saved with the other client settings.
 */
export function GuideDrawer({ steps, activeId, onSelect, overview, cardProps }: GuideDrawerProps) {
  const [height, setHeight] = useState(readSavedHeight);
  const [open, setOpen] = useState(() => readClientSettings()[OPEN_SETTING] !== false);
  const dragRef = useRef<{ y: number; height: number } | null>(null);

  // The overview, as null, then each step.
  const stops: (string | null)[] = [...(overview ? [null] : []), ...steps.map((step) => step.id)];
  const position = stops.indexOf(activeId);
  const activeIndex = steps.findIndex((step) => step.id === activeId);
  const active = steps[activeIndex];
  const go = (offset: number) => {
    const target = stops[position + offset];
    if (target === undefined) return;
    if (!open) toggle(true);
    onSelect(target);
  };
  const toggle = (next: boolean) => {
    setOpen(next);
    saveClientSettings({ [OPEN_SETTING]: next });
  };

  const hotkeyOptions = { scopes: 'navigation', enableOnFormTags: false, preventDefault: true };
  useHotkeys('shift+j', () => go(-1), hotkeyOptions, [go]);
  useHotkeys('shift+l', () => go(1), hotkeyOptions, [go]);

  if (stops.length === 0) return null;

  const startDrag = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    dragRef.current = { y: event.clientY, height };
  };
  const drag = (event: PointerEvent<HTMLDivElement>) => {
    const start = dragRef.current;
    if (!start) return;
    // The edge sits above the drawer, so moving up makes it taller.
    const next = start.height + start.y - event.clientY;
    setHeight(Math.round(Math.min(window.innerHeight * MAX_SHARE, Math.max(MIN_HEIGHT_PX, next))));
  };
  const endDrag = () => {
    if (!dragRef.current) return;
    dragRef.current = null;
    saveClientSettings({ [HEIGHT_SETTING]: height });
  };

  const counter = active ? `Step ${activeIndex + 1} of ${steps.length}` : 'Overview';

  return (
    <section
      aria-label="Guide"
      className="flex shrink-0 flex-col border-t border-github-border bg-github-bg-secondary text-sm"
      style={{ height: open ? height : undefined }}
    >
      {open && (
        <div
          role="separator"
          aria-orientation="horizontal"
          aria-label="Resize the guide"
          title="Drag to resize the guide"
          className="-mt-[3px] h-[5px] shrink-0 cursor-row-resize touch-none hover:bg-github-text-muted"
          onPointerDown={startDrag}
          onPointerMove={drag}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
        />
      )}
      <div className="flex h-9 shrink-0 items-center gap-1 border-b border-github-border px-2">
        <button
          type="button"
          className={iconButtonClasses}
          aria-expanded={open}
          aria-label={open ? 'Close the guide' : 'Open the guide'}
          onClick={() => toggle(!open)}
        >
          <ChevronDown size={16} aria-hidden="true" className={open ? '' : 'rotate-180'} />
        </button>
        <h2 className="ui-heading">Guide</h2>
        <span className="min-w-0 flex-1 truncate pl-2 text-github-text-secondary">
          {active ? guideStepTitle(active) : ''}
        </span>
        <span className="shrink-0 px-1 text-xs text-github-text-secondary tabular-nums">
          {counter}
        </span>
        <button
          type="button"
          className={iconButtonClasses}
          aria-label="Previous step"
          title="Previous step (Shift+J)"
          disabled={position <= 0}
          onClick={() => go(-1)}
        >
          <ChevronLeft size={16} aria-hidden="true" />
        </button>
        <button
          type="button"
          className={iconButtonClasses}
          aria-label="Next step"
          title="Next step (Shift+L)"
          disabled={position >= stops.length - 1}
          onClick={() => go(1)}
        >
          <ChevronRight size={16} aria-hidden="true" />
        </button>
      </div>
      {open && (
        <div className="grid min-h-0 flex-1 grid-cols-[minmax(12rem,18rem)_minmax(0,1fr)]">
          <ol className="min-h-0 overflow-y-auto border-r border-github-border p-1">
            {stops.map((id) => {
              const step = steps.find((candidate) => candidate.id === id);
              const selected = id === activeId;
              return (
                <li key={id ?? 'overview'}>
                  <button
                    type="button"
                    aria-current={selected ? 'step' : undefined}
                    title={step ? stepLocation(step) : undefined}
                    onClick={() => onSelect(id)}
                    className={`flex h-7 w-full items-center gap-2 rounded px-2 text-left hover:bg-github-bg-tertiary ${
                      selected
                        ? 'bg-github-bg-tertiary font-semibold text-github-text-primary'
                        : step?.resolution?.resolved
                          ? 'text-github-text-muted'
                          : 'text-github-text-primary'
                    }`}
                  >
                    <span className="w-5 shrink-0 text-right text-xs text-github-text-secondary tabular-nums">
                      {step ? steps.indexOf(step) + 1 : ''}
                    </span>
                    <span className="truncate">{step ? guideStepTitle(step) : 'Overview'}</span>
                  </button>
                </li>
              );
            })}
          </ol>
          <div className="min-h-0 overflow-y-auto">
            {active ? (
              <div className="p-3">
                <CommentThreadCard key={active.id} thread={active} {...cardProps} />
              </div>
            ) : (
              overview
            )}
          </div>
        </div>
      )}
    </section>
  );
}

const stepLocation = (step: CommentThread) =>
  step.scope === 'file'
    ? step.file
    : `${step.file}:${typeof step.line === 'number' ? step.line : step.line?.join('-')}`;
