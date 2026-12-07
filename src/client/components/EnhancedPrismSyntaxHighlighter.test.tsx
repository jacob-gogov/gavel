import { render, screen } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';

import { EnhancedPrismSyntaxHighlighter } from './EnhancedPrismSyntaxHighlighter';

// Mock PrismSyntaxHighlighter
vi.mock('./PrismSyntaxHighlighter', () => ({
  PrismSyntaxHighlighter: ({ code, className, renderToken }: any) => {
    // For tests, create tokens that may contain multiple words (like XML/HTML tags)
    const tokens = [{ content: code, types: ['test-token'] }];
    return (
      <span className={className}>
        {renderToken ? (
          tokens.map((token: any, idx: number) =>
            renderToken(token, idx, () => ({ className: 'token' })),
          )
        ) : (
          <span>{code}</span>
        )}
      </span>
    );
  },
  setCurrentFilename: vi.fn(),
}));

describe('EnhancedPrismSyntaxHighlighter', () => {
  it('should render code content', () => {
    render(<EnhancedPrismSyntaxHighlighter code="const hello = world" />);

    expect(screen.getByText(/hello/)).toBeInTheDocument();
    expect(screen.getByText(/world/)).toBeInTheDocument();
  });

  it('should wrap words in spans with word-token class', () => {
    const { container } = render(<EnhancedPrismSyntaxHighlighter code="hello world" />);

    const wordTokens = container.querySelectorAll('.word-token');
    expect(wordTokens).toHaveLength(2);
    expect(wordTokens[0]).toHaveTextContent('hello');
    expect(wordTokens[1]).toHaveTextContent('world');
  });

  it('should handle empty code', () => {
    const { container } = render(<EnhancedPrismSyntaxHighlighter code="" />);

    const wordTokens = container.querySelectorAll('.word-token');
    expect(wordTokens).toHaveLength(0);
  });

  it('should not mark symbols as word tokens', () => {
    const { container } = render(<EnhancedPrismSyntaxHighlighter code="+ - = ! @" />);

    const wordTokens = container.querySelectorAll('.word-token');
    expect(wordTokens).toHaveLength(0); // No symbols should be marked as word tokens
  });

  it('should handle XML/HTML-like tokens with multiple words', () => {
    const { container } = render(
      <EnhancedPrismSyntaxHighlighter code="EnhancedPrismSyntaxHighlighter code" />,
    );

    const wordTokens = container.querySelectorAll('.word-token');
    expect(wordTokens).toHaveLength(2); // Should detect both words
    expect(wordTokens[0]).toHaveTextContent('EnhancedPrismSyntaxHighlighter');
    expect(wordTokens[1]).toHaveTextContent('code');
  });
});
