import { createContext } from 'react';

import type { CommentThread, DiffLine, DiffSide } from '../../types/diff';
import { lineInTarget } from '../components/LineCommentComposer';

/**
 * The agent's reading guide: each line or file thread whose first message is from the agent is a
 * step, in the server's thread order, which is the order the agent wrote them. Their
 * `createdAt` can be equal, so the order is not by time. The steps show in the guide drawer, not
 * in the diff, so a note never splits the code it explains.
 */
export const isGuideThread = (thread: CommentThread) =>
  thread.scope !== 'review' && thread.messages[0]?.origin === 'agent';

/** The first sentence of a step's note, as plain text, to name the step in the drawer's list. */
export function guideStepTitle(thread: CommentThread): string {
  const text = (thread.messages[0]?.body ?? '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[`*_#>]/g, '')
    .trim();
  const firstLine = text.split('\n')[0] ?? '';
  return firstLine.match(/^.*?[.?!](?=\s|$)/)?.[0] ?? firstLine;
}

export interface GuideSteps {
  /** Every step, in step order: a step's number is its index plus one. */
  steps: readonly CommentThread[];
  /** The selected step, or null while the drawer shows the overview. */
  activeId: string | null;
  select: (threadId: string) => void;
}

export interface GuideMark {
  number: number;
  active: boolean;
  select: () => void;
}

/**
 * The step whose lines include a diff line, the selected step first. The split view names the
 * side of its cell; the unified view leaves it out, and each step checks its own side.
 */
export function guideMarkFor(
  guide: GuideSteps | null,
  filePath: string,
  line: DiffLine | undefined,
  side?: DiffSide,
): GuideMark | undefined {
  if (!guide || !line) return undefined;
  const covers = (step: CommentThread | undefined) => {
    if (!step || step.scope === 'file' || step.file !== filePath) return false;
    const stepSide = step.side ?? 'new';
    return (
      (side ?? stepSide) === stepSide &&
      lineInTarget(line, { side: stepSide, lineNumber: step.line })
    );
  };
  const activeIndex = guide.steps.findIndex((step) => step.id === guide.activeId);
  const index = covers(guide.steps[activeIndex]) ? activeIndex : guide.steps.findIndex(covers);
  const step = guide.steps[index];
  if (!step) return undefined;
  return { number: index + 1, active: index === activeIndex, select: () => guide.select(step.id) };
}

// Null where the diff renders without the App, as in tests: no marks then.
export const GuideStepsContext = createContext<GuideSteps | null>(null);
