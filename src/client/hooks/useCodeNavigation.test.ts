import { describe, expect, it } from 'vitest';

import { columnIn, identifierAt, rangeIn } from './useCodeNavigation';

/** A line as the diff renders it: Prism token spans, with a word-diff span inside one. */
function renderedLine(): HTMLElement {
  const code = document.createElement('span');
  code.innerHTML =
    '<span class="token keyword">const</span> <span class="token">né</span>' +
    '<span class="word-added">wValue</span> = <span class="token function">greet</span>(😀);';
  return code;
}

describe('identifierAt', () => {
  it('finds the identifier under or just before the caret', () => {
    const text = 'const value = greet(name);';
    expect(identifierAt(text, 14)).toEqual({ start: 14, end: 19 });
    // After the last character of `greet`.
    expect(identifierAt(text, 19)).toEqual({ start: 14, end: 19 });
    expect(identifierAt(text, 13)).toBeNull();
  });

  it('counts letters outside ASCII and $ as part of an identifier', () => {
    expect(identifierAt('const $név = 1', 8)).toEqual({ start: 6, end: 10 });
  });
});

describe('columnIn', () => {
  it('counts the text of every span before the caret', () => {
    const code = renderedLine();
    const greet = code.querySelector('.function')!.firstChild!;
    expect(columnIn(code, greet, 2)).toBe('const néwValue = gr'.length);
  });

  it('counts UTF-16 code units, as the language server does', () => {
    const code = renderedLine();
    const tail = code.lastChild!;
    // The emoji is two code units.
    expect(columnIn(code, tail, 3)).toBe('const néwValue = greet(😀'.length);
  });
});

describe('rangeIn', () => {
  it('spans an identifier split across a token and a word-diff span', () => {
    const code = renderedLine();
    const start = 'const '.length;
    expect(rangeIn(code, start, start + 'néwValue'.length).toString()).toBe('néwValue');
  });
});
