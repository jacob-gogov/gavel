import React from 'react';

import { type DiffLine, type ExpandedLine } from '../../types/diff';
import type { GuideMark } from '../contexts/GuideStepsContext';
import { type DiffSegment } from '../utils/wordLevelDiff';

import { GuideMarkButton } from './GuideMarkButton';
import { DiffCodeLine } from './DiffCodeLine';
import type { AppearanceSettings } from './SettingsModal';

interface DiffLineRowProps {
  line: DiffLine | ExpandedLine;
  lineId?: string;
  isCurrentLine?: boolean;
  selectedLineStyle: string;
  onMouseMove: () => void;
  onLineNumberMouseDown: (e: React.MouseEvent<HTMLTableCellElement>) => void;
  syntaxTheme?: AppearanceSettings['syntaxTheme'];
  onClick?: (e: React.MouseEvent<HTMLTableCellElement>) => void;
  filename?: string;
  diffSegments?: DiffSegment[];
  guideMark?: GuideMark | undefined;
}

const getLineClass = (line: DiffLine | ExpandedLine) => {
  // Expanded lines have a subtle different background
  if ('isExpanded' in line && line.isExpanded) {
    return 'bg-github-bg-tertiary/80';
  }
  switch (line.type) {
    case 'add':
      return 'bg-diff-addition-bg';
    case 'delete':
      return 'bg-diff-deletion-bg';
    default:
      return 'bg-transparent';
  }
};

export const DiffLineRow: React.FC<DiffLineRowProps> = React.memo(
  ({
    line,
    lineId,
    isCurrentLine = false,
    selectedLineStyle,
    onMouseMove,
    onLineNumberMouseDown,
    syntaxTheme,
    onClick,
    filename,
    diffSegments,
    guideMark,
  }) => {
    const highlightClass = isCurrentLine ? 'keyboard-cursor' : '';

    return (
      <tr
        id={lineId}
        data-diff-line-row="true"
        className={`group ${getLineClass(line)} ${selectedLineStyle} ${highlightClass} ${guideMark?.active ? 'guide-step-active' : ''}`}
        onMouseMove={onMouseMove}
      >
        <td
          className="w-[var(--line-number-width)] min-w-[var(--line-number-width)] max-w-[var(--line-number-width)] px-2 text-right text-github-text-muted bg-github-bg-secondary border-r border-github-border select-none align-top cursor-pointer"
          onMouseDown={onLineNumberMouseDown}
          onClick={onClick}
        >
          {line.oldLineNumber || ''}
        </td>
        {/* No element of a row is positioned except the overlays in global.css, which position
            their own cells. WebKit updates every positioned element inside the diff scroller on
            each scroll step, so positioning each row, cell, or word made long diffs scroll slowly
            on an iPad. A click on either number opens a comment on the line; a drag, a range. */}
        <td
          className={`w-[var(--line-number-width)] min-w-[var(--line-number-width)] max-w-[var(--line-number-width)] px-2 text-right text-github-text-muted bg-github-bg-secondary border-r border-github-border select-none align-top overflow-visible cursor-pointer`}
          onMouseDown={onLineNumberMouseDown}
          onClick={onClick}
        >
          {guideMark && <GuideMarkButton mark={guideMark} />}
          <span>{line.newLineNumber || ''}</span>
        </td>
        {/* The code takes text selection as an editor does; the line numbers pick lines. */}
        <td className="p-0 w-full align-top cursor-text">
          <DiffCodeLine
            line={line}
            syntaxTheme={syntaxTheme}
            filename={filename}
            diffSegments={diffSegments}
          />
        </td>
      </tr>
    );
  },
);

DiffLineRow.displayName = 'DiffLineRow';
