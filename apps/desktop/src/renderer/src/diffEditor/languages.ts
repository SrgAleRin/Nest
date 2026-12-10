import type { LanguageSupport } from '@codemirror/language';

/**
 * CodeMirror grammars for the in-place diff editor.
 *
 * Every grammar lives behind its own dynamic `import()`, exactly like
 * `highlight.ts`: a diff of Markdown should not pay for the TypeScript parser
 * and a diff of a lock file pays for nothing at all. The promises are cached by
 * language key, so re-mounting an editor for the same file is instant, and an
 * import that fails (a package missing from a trimmed build) downgrades the
 * editor to plain text instead of breaking the panel.
 */

type LanguageKey =
  | 'typescript'
  | 'tsx'
  | 'javascript'
  | 'jsx'
  | 'json'
  | 'css'
  | 'html'
  | 'markdown'
  | 'python'
  | 'rust'
  | 'go'
  | 'sql'
  | 'yaml';

const LOADERS: Record<LanguageKey, () => Promise<LanguageSupport>> = {
  typescript: async () => {
    const { javascript } = await import('@codemirror/lang-javascript');
    return javascript({ typescript: true });
  },
  tsx: async () => {
    const { javascript } = await import('@codemirror/lang-javascript');
    return javascript({ typescript: true, jsx: true });
  },
  javascript: async () => {
    const { javascript } = await import('@codemirror/lang-javascript');
    return javascript();
  },
  jsx: async () => {
    const { javascript } = await import('@codemirror/lang-javascript');
    return javascript({ jsx: true });
  },
  json: async () => {
    const { json } = await import('@codemirror/lang-json');
    return json();
  },
  css: async () => {
    const { css } = await import('@codemirror/lang-css');
    return css();
  },
  html: async () => {
    const { html } = await import('@codemirror/lang-html');
    return html();
  },
  markdown: async () => {
    const { markdown } = await import('@codemirror/lang-markdown');
    return markdown();
  },
  python: async () => {
    const { python } = await import('@codemirror/lang-python');
    return python();
  },
  rust: async () => {
    const { rust } = await import('@codemirror/lang-rust');
    return rust();
  },
  go: async () => {
    const { go } = await import('@codemirror/lang-go');
    return go();
  },
  sql: async () => {
    const { sql } = await import('@codemirror/lang-sql');
    return sql();
  },
  yaml: async () => {
    const { yaml } = await import('@codemirror/lang-yaml');
    return yaml();
  },
};

const BY_EXTENSION: Record<string, LanguageKey> = {
  ts: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  tsx: 'tsx',
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  jsx: 'jsx',
  json: 'json',
  jsonc: 'json',
  css: 'css',
  scss: 'css',
  html: 'html',
  htm: 'html',
  md: 'markdown',
  mdx: 'markdown',
  py: 'python',
  rs: 'rust',
  go: 'go',
  sql: 'sql',
  yml: 'yaml',
  yaml: 'yaml',
};

/** The language of a path, or `null` when no CodeMirror grammar covers it. */
export function diffLanguageKey(filePath: string): LanguageKey | null {
  const name = filePath.split(/[\\/]/).pop()?.toLowerCase() ?? '';
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return null;
  return BY_EXTENSION[name.slice(dot + 1)] ?? null;
}

/** One promise per language, so a second editor never re-runs the import. */
const cache = new Map<LanguageKey, Promise<LanguageSupport | null>>();

/** The grammars whose import already settled, so a mount can use them at once. */
const resolvedCache = new Map<LanguageKey, LanguageSupport | null>();

/**
 * The grammar of a file if its import already settled, `null` while it is still
 * loading or when no grammar covers the path. A mounted editor takes this
 * synchronously, so switching back to a file keeps its highlighting from the
 * first frame instead of dispatching a reconfiguration right after the mount.
 */
export function getLoadedDiffLanguage(filePath: string): LanguageSupport | null {
  const key = diffLanguageKey(filePath);
  if (key === null) return null;
  return resolvedCache.get(key) ?? null;
}

/**
 * The grammar of a file, loaded on demand. A path that no grammar covers, or a
 * grammar whose import failed, resolves to `null`: the editor then keeps the
 * plain-text defaults.
 */
export function loadDiffLanguage(filePath: string): Promise<LanguageSupport | null> {
  const key = diffLanguageKey(filePath);
  if (key === null) return Promise.resolve(null);

  const cached = cache.get(key);
  if (cached !== undefined) return cached;

  const pending = LOADERS[key]()
    .then((language) => {
      resolvedCache.set(key, language);
      return language;
    })
    .catch((): null => {
      resolvedCache.set(key, null);
      return null;
    });
  cache.set(key, pending);
  return pending;
}
