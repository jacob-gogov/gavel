import type { GuideMark } from '../contexts/GuideStepsContext';

/**
 * The bar in a line-number cell beside the lines of a guide step: blue for the selected step,
 * gray for the others. A click selects its step in the guide drawer. It floats rather than
 * being positioned, for the scroll speed DiffLineRow explains.
 */
export function GuideMarkButton({ mark }: { mark: GuideMark }) {
  return (
    <button
      type="button"
      className="guide-mark"
      data-active={mark.active ? '' : undefined}
      aria-label={`Show guide step ${mark.number}`}
      title={`Guide step ${mark.number}`}
      // The cell starts a line selection on mouse down.
      onMouseDown={(event) => event.stopPropagation()}
      onClick={(event) => {
        event.stopPropagation();
        mark.select();
      }}
    />
  );
}
