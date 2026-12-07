/** Files the TypeScript language server reads; it answers nothing useful for others. */
const LSP_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];

export function isLspPath(path: string): boolean {
  return LSP_EXTENSIONS.some((extension) => path.endsWith(extension));
}
