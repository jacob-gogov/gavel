import { type Token } from 'prism-react-renderer';
import React from 'react';

import { renderBidiText } from '../utils/bidiControls';
import { isWordToken } from '../utils/wordDetection';

import { PrismSyntaxHighlighter, type PrismSyntaxHighlighterProps } from './PrismSyntaxHighlighter';

type EnhancedPrismSyntaxHighlighterProps = Omit<PrismSyntaxHighlighterProps, 'renderToken'>;

/**
 * Syntax highlighter that wraps each word in a `.word-token` span, so the word under the pointer
 * gets a hover background (global.css). Only that word: other copies of it stay plain.
 */
export const EnhancedPrismSyntaxHighlighter = React.memo(function EnhancedPrismSyntaxHighlighter(
  props: EnhancedPrismSyntaxHighlighterProps,
) {
  return <PrismSyntaxHighlighter {...props} renderToken={renderToken} />;
});

function renderToken(
  token: Token,
  key: number,
  getTokenProps: (options: { token: Token }) => Record<string, unknown>,
) {
  const tokenProps = getTokenProps({ token });

  // Split token content by spaces to handle XML/HTML tags that contain multiple words
  const parts = token.content.split(/( +)/);

  // If only one part and it's not a word, render as-is
  if (parts.length === 1 && parts[0] && !isWordToken(parts[0])) {
    return (
      <span key={key} {...tokenProps}>
        {renderBidiText(token.content)}
      </span>
    );
  }

  // Render each part, checking if it's a word
  const renderedParts = parts.map((part, index) => {
    // Skip empty parts
    if (!part) return null;

    // Check if this part is a word (not spaces or symbols)
    if (isWordToken(part)) {
      return (
        <span key={`${key}-${index}`} className="word-token">
          {renderBidiText(part)}
        </span>
      );
    }

    // Not a word, render as plain text
    return <span key={`${key}-${index}`}>{renderBidiText(part)}</span>;
  });

  // Wrap all parts in a span with the original token props (for syntax highlighting)
  return (
    <span key={key} {...tokenProps}>
      {renderedParts}
    </span>
  );
}
