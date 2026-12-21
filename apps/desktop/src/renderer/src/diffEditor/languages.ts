import { LanguageSupport, StreamLanguage } from '@codemirror/language';
import type { StreamParser } from '@codemirror/language';

/**
 * CodeMirror grammars for the in-place diff editor.
 *
 * Every grammar lives behind its own dynamic `import()`, exactly like
 * `highlight.ts`: a diff of Markdown should not pay for the TypeScript parser
 * and a diff of a lock file pays for nothing at all. The promises are cached by
 * language key, so re-mounting an editor for the same file is instant, and an
 * import that fails (a package missing from a trimmed build) downgrades the
 * editor to plain text instead of breaking the panel.
 *
 * The extension and filename tables mirror `highlight.ts`, so a file the plain
 * rows highlight never loses its colours when the in-place editor draws it.
 * The grammars CodeMirror has no dedicated package for come from
 * `@codemirror/legacy-modes`, wrapped in `StreamLanguage`.
 */

/** Wraps a legacy stream parser as a `LanguageSupport`, like `@codemirror/lang-*`. */
function streamLanguage(mode: StreamParser<unknown>): LanguageSupport {
  return new LanguageSupport(StreamLanguage.define(mode));
}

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
  | 'yaml'
  | 'shell'
  | 'powershell'
  | 'java'
  | 'c'
  | 'csharp'
  | 'toml'
  | 'ini'
  | 'dockerfile';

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
  shell: async () => {
    const { shell } = await import('@codemirror/legacy-modes/mode/shell');
    return streamLanguage(shell);
  },
  powershell: async () => {
    const { powerShell } = await import('@codemirror/legacy-modes/mode/powershell');
    return streamLanguage(powerShell);
  },
  java: async () => {
    const { java } = await import('@codemirror/legacy-modes/mode/clike');
    return streamLanguage(java);
  },
  c: async () => {
    const { c } = await import('@codemirror/legacy-modes/mode/clike');
    return streamLanguage(c);
  },
  csharp: async () => {
    const { csharp } = await import('@codemirror/legacy-modes/mode/clike');
    return streamLanguage(csharp);
  },
  toml: async () => {
    const { toml } = await import('@codemirror/legacy-modes/mode/toml');
    return streamLanguage(toml);
  },
  ini: async () => {
    const { properties } = await import('@codemirror/legacy-modes/mode/properties');
    return streamLanguage(properties);
  },
  dockerfile: async () => {
    const { dockerFile } = await import('@codemirror/legacy-modes/mode/dockerfile');
    return streamLanguage(dockerFile);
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
  sh: 'shell',
  bash: 'shell',
  zsh: 'shell',
  ps1: 'powershell',
  java: 'java',
  c: 'c',
  h: 'c',
  cs: 'csharp',
  toml: 'toml',
  ini: 'ini',
  cfg: 'ini',
  conf: 'ini',
};

/** Whole-name matches, for the files whose name is their language. */
const BY_FILENAME: Record<string, LanguageKey> = {
  dockerfile: 'dockerfile',
};

/** The language of a path, or `null` when no CodeMirror grammar covers it. */
export function diffLanguageKey(filePath: string): LanguageKey | null {
  const name = filePath.split(/[\\/]/).pop()?.toLowerCase() ?? '';
  const byName = BY_FILENAME[name];
  if (byName !== undefined) return byName;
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
