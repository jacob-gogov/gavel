import Prism from './prism';
import { prismaPrismGrammar } from './prismaLanguage';

const loaded: Record<string, Promise<void>> = {};

/**
 * Dynamically load a PrismJS language (and its deps) exactly once.
 * Returns a promise that resolves when the grammar has registered itself.
 */
export function loadPrismLanguage(lang: string): Promise<void> {
  if (!loaded[lang]) {
    // Map specific languages to their import paths with dependencies
    const languageImports: Record<string, () => Promise<unknown>> = {
      bash: () => import('prismjs/components/prism-bash.js'),
      sh: () => import('prismjs/components/prism-bash.js'),
      shell: () => import('prismjs/components/prism-bash.js'),
      php: async () => {
        // PHP requires markup-templating
        await import('prismjs/components/prism-markup-templating.js');
        return import('prismjs/components/prism-php.js');
      },
      sql: () => import('prismjs/components/prism-sql.js'),
      ruby: () => import('prismjs/components/prism-ruby.js'),
      java: () => import('prismjs/components/prism-java.js'),
      scala: async () => {
        // Scala requires java
        await loadPrismLanguage('java');
        return import('prismjs/components/prism-scala.js');
      },
      solidity: () => import('prismjs/components/prism-solidity.js'),
      vim: () => import('prismjs/components/prism-vim.js'),
      dart: () => import('prismjs/components/prism-dart.js'),
      csharp: () => import('prismjs/components/prism-csharp.js'),
      protobuf: () => import('prismjs/components/prism-protobuf.js'),
      hcl: () => import('prismjs/components/prism-hcl.js'),
      perl: () => import('prismjs/components/prism-perl.js'),
      elixir: () => import('prismjs/components/prism-elixir.js'),
      nix: () => import('prismjs/components/prism-nix.js'),
      haskell: () => import('prismjs/components/prism-haskell.js'),
      clojure: () => import('prismjs/components/prism-clojure.js'),
      gdscript: () => import('prismjs/components/prism-gdscript.js'),
      groovy: () => import('prismjs/components/prism-groovy.js'),
      r: () => import('prismjs/components/prism-r.js'),
      lua: () => import('prismjs/components/prism-lua.js'),
      docker: () => import('prismjs/components/prism-docker.js'),
      makefile: () => import('prismjs/components/prism-makefile.js'),
      ignore: () => import('prismjs/components/prism-ignore.js'),
      nginx: () => import('prismjs/components/prism-nginx.js'),
      ini: () => import('prismjs/components/prism-ini.js'),
      toml: () => import('prismjs/components/prism-toml.js'),
      // Svelte grammar ships as a third-party plugin (not in prismjs core);
      // it extends markup and embeds js/css, all available by default.
      svelte: () => import('prism-svelte'),
      // Prism ships no Prisma grammar, so gavel defines its own.
      prisma: async () => {
        Prism.languages.prisma = prismaPrismGrammar;
      },
    };

    const importFn = languageImports[lang];
    if (!importFn) {
      console.warn(`No loader available for language: ${lang}`);
      return Promise.reject(new Error(`Unsupported language: ${lang}`));
    }

    loaded[lang] = importFn()
      .then(() => void 0) // we don't need the export
      .catch((err) => {
        delete loaded[lang]; // allow re-try
        console.warn(`Failed to load language: ${lang}`, err);
        throw err;
      });
  }
  return loaded[lang];
}
