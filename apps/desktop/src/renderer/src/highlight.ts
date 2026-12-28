import type { DiffHunk } from '@nest/shared';
import type { GrammarState, HighlighterCore, ThemedToken } from 'shiki/core';
import { createLruCache } from './lruCache';

/**
 * Syntax highlighting for the diff viewer. Only the grammars for file types
 * that actually show up are loaded, each through its own dynamic import, and
 * the highlighter uses Shiki's JavaScript regex engine so no WASM is needed in
 * the renderer. The engine and the theme are imported dynamically as well, so
 * nothing of Shiki is part of the renderer's startup bundle.
 */
const GRAMMARS = {
  typescript: () => import('@shikijs/langs/typescript'),
  tsx: () => import('@shikijs/langs/tsx'),
  javascript: () => import('@shikijs/langs/javascript'),
  jsx: () => import('@shikijs/langs/jsx'),
  json: () => import('@shikijs/langs/json'),
  css: () => import('@shikijs/langs/css'),
  scss: () => import('@shikijs/langs/scss'),
  html: () => import('@shikijs/langs/html'),
  markdown: () => import('@shikijs/langs/markdown'),
  yaml: () => import('@shikijs/langs/yaml'),
  shellscript: () => import('@shikijs/langs/shellscript'),
  powershell: () => import('@shikijs/langs/powershell'),
  python: () => import('@shikijs/langs/python'),
  go: () => import('@shikijs/langs/go'),
  rust: () => import('@shikijs/langs/rust'),
  java: () => import('@shikijs/langs/java'),
  c: () => import('@shikijs/langs/c'),
  csharp: () => import('@shikijs/langs/csharp'),
  sql: () => import('@shikijs/langs/sql'),
  dockerfile: () => import('@shikijs/langs/dockerfile'),
  ini: () => import('@shikijs/langs/ini'),
  toml: () => import('@shikijs/langs/toml'),
};

type GrammarId = keyof typeof GRAMMARS;

interface LanguageSpec {
  lang: string;
  modules: GrammarId[];
}

const BY_EXTENSION: Record<string, LanguageSpec> = {
  ts: { lang: 'typescript', modules: ['typescript'] },
  mts: { lang: 'typescript', modules: ['typescript'] },
  cts: { lang: 'typescript', modules: ['typescript'] },
  tsx: { lang: 'tsx', modules: ['tsx'] },
  js: { lang: 'javascript', modules: ['javascript'] },
  mjs: { lang: 'javascript', modules: ['javascript'] },
  cjs: { lang: 'javascript', modules: ['javascript'] },
  jsx: { lang: 'jsx', modules: ['jsx'] },
  json: { lang: 'json', modules: ['json'] },
  jsonc: { lang: 'json', modules: ['json'] },
  css: { lang: 'css', modules: ['css'] },
  scss: { lang: 'scss', modules: ['css', 'scss'] },
  html: { lang: 'html', modules: ['javascript', 'css', 'html'] },
  htm: { lang: 'html', modules: ['javascript', 'css', 'html'] },
  md: { lang: 'markdown', modules: ['markdown'] },
  mdx: { lang: 'markdown', modules: ['markdown'] },
  yml: { lang: 'yaml', modules: ['yaml'] },
  yaml: { lang: 'yaml', modules: ['yaml'] },
  sh: { lang: 'shellscript', modules: ['shellscript'] },
  bash: { lang: 'shellscript', modules: ['shellscript'] },
  zsh: { lang: 'shellscript', modules: ['shellscript'] },
  ps1: { lang: 'powershell', modules: ['powershell'] },
  py: { lang: 'python', modules: ['python'] },
  go: { lang: 'go', modules: ['go'] },
  rs: { lang: 'rust', modules: ['rust'] },
  java: { lang: 'java', modules: ['java'] },
  c: { lang: 'c', modules: ['c'] },
  h: { lang: 'c', modules: ['c'] },
  cs: { lang: 'csharp', modules: ['csharp'] },
  sql: { lang: 'sql', modules: ['sql'] },
  toml: { lang: 'toml', modules: ['toml'] },
  ini: { lang: 'ini', modules: ['ini'] },
  cfg: { lang: 'ini', modules: ['ini'] },
  conf: { lang: 'ini', modules: ['ini'] },
};

const BY_FILENAME: Record<string, LanguageSpec> = {
  dockerfile: { lang: 'docker', modules: ['dockerfile'] },
};

export function languageForPath(filePath: string): LanguageSpec | null {
  // Splits on both separators, the way `diffLanguageKey` does: a path that
  // reaches the preview with Windows separators still finds its grammar.
  const name = filePath.split(/[\\/]/).pop()?.toLowerCase() ?? '';
  const byName = BY_FILENAME[name];
  if (byName) return byName;
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return null;
  return BY_EXTENSION[name.slice(dot + 1)] ?? null;
}

export interface HunkHighlight {
  /** One token list per hunk line; null for meta lines (`\ No newline ...`). */
  lines: Array<ThemedToken[] | null>;
}

interface HighlighterHandle {
  highlighter: HighlighterCore;
  theme: string;
}

const loadedGrammars = new Set<GrammarId>();
const loadingGrammars = new Map<GrammarId, Promise<void>>();
let highlighterPromise: Promise<HighlighterHandle> | null = null;

function getHighlighter(): Promise<HighlighterHandle> {
  if (!highlighterPromise) {
    const loading = (async () => {
      const [{ createHighlighterCore }, { createJavaScriptRegexEngine }, theme] = await Promise.all(
        [
          import('shiki/core'),
          import('shiki/engine/javascript'),
          import('@shikijs/themes/vitesse-dark'),
        ],
      );
      const highlighter = await createHighlighterCore({
        themes: [theme.default],
        langs: [],
        engine: createJavaScriptRegexEngine(),
      });
      return { highlighter, theme: theme.default.name ?? 'vitesse-dark' };
    })().catch((error: unknown) => {
      // A chunk that failed to load (a rebuild while the window is open, a
      // transient read error) must not poison the rest of the session: the next
      // preview retries instead of drawing every file as plain text.
      if (highlighterPromise === loading) highlighterPromise = null;
      throw error;
    });
    highlighterPromise = loading;
  }
  return highlighterPromise;
}

async function ensureGrammar(id: GrammarId): Promise<void> {
  if (loadedGrammars.has(id)) return;
  const pending = loadingGrammars.get(id);
  if (pending) return pending;

  const loading = (async () => {
    const { highlighter } = await getHighlighter();
    const module = await GRAMMARS[id]();
    await highlighter.loadLanguage(module.default);
    loadedGrammars.add(id);
  })();
  loadingGrammars.set(id, loading);
  try {
    await loading;
  } finally {
    loadingGrammars.delete(id);
  }
}

/** Highlighting caches by hunk content, so a watcher refresh does not re-tokenize. */
const MAX_CACHED_HUNKS = 500;
const cache = createLruCache<string, Promise<HunkHighlight | null>>(MAX_CACHED_HUNKS);

/**
 * 32-bit FNV-1a of a list of lines plus the count and the total length, so a
 * cache key stays short while still telling two lists apart. The separator is
 * hashed in, so consecutive lines cannot run together into one run of text.
 */
function hashLines(lines: readonly string[]): string {
  let hash = 0x811c9dc5;
  let length = 0;
  for (const line of lines) {
    length += line.length;
    hash ^= 0x1f;
    hash = Math.imul(hash, 0x01000193) >>> 0;
    for (let index = 0; index < line.length; index += 1) {
      hash ^= line.charCodeAt(index);
      hash = Math.imul(hash, 0x01000193) >>> 0;
    }
  }
  return `${lines.length}:${length}:${hash.toString(16)}`;
}

/**
 * Key of a highlighted hunk: language, hunk header and a hash of the hunk's
 * text. The text itself stays out of the key, so the cache does not hold a
 * second copy of every highlighted line.
 */
export function hunkCacheKey(hunk: DiffHunk, language: string): string {
  return `${language}\u0000${hunk.header}\u0000${hashLines(hunk.lines.map((line) => line.text))}`;
}

export function highlightHunk(hunk: DiffHunk, filePath: string): Promise<HunkHighlight | null> {
  const spec = languageForPath(filePath);
  if (!spec) return Promise.resolve(null);

  const key = hunkCacheKey(hunk, spec.lang);
  const cached = cache.get(key);
  if (cached) return cached;

  const pending = run(hunk, spec).catch(() => {
    // A failure is not an answer: drop the entry so the next request retries
    // instead of handing out the same null for the rest of the session.
    cache.delete(key);
    return null;
  });
  cache.set(key, pending);
  return pending;
}

async function run(hunk: DiffHunk, spec: LanguageSpec): Promise<HunkHighlight | null> {
  await Promise.all(spec.modules.map(ensureGrammar));
  const { highlighter, theme } = await getHighlighter();

  // A hunk is tokenized on both sides: removed lines only exist on the old
  // side, everything else on the new one. Grammar state therefore spans the
  // whole hunk instead of restarting on every line.
  const oldLines: string[] = [];
  const newLines: string[] = [];
  const anchors: Array<{ old?: number; new?: number }> = [];

  for (const line of hunk.lines) {
    if (line.type === 'context') {
      anchors.push({ old: oldLines.length, new: newLines.length });
      oldLines.push(line.text);
      newLines.push(line.text);
    } else if (line.type === 'del') {
      anchors.push({ old: oldLines.length });
      oldLines.push(line.text);
    } else if (line.type === 'add') {
      anchors.push({ new: newLines.length });
      newLines.push(line.text);
    } else {
      anchors.push({});
    }
  }

  const tokenize = (text: string): ThemedToken[][] =>
    highlighter.codeToTokensBase(text, { lang: spec.lang, theme });

  const oldTokens = oldLines.length > 0 ? tokenize(oldLines.join('\n')) : [];
  const newTokens = newLines.length > 0 ? tokenize(newLines.join('\n')) : [];

  return {
    lines: hunk.lines.map((line, index) => {
      if (line.type === 'meta') return null;
      const anchor = anchors[index] ?? {};
      if (line.type === 'del') return oldTokens[anchor.old ?? -1] ?? null;
      return newTokens[anchor.new ?? -1] ?? oldTokens[anchor.old ?? -1] ?? null;
    }),
  };
}

/**
 * Lines tokenized per turn of the event loop. A 20k-line file costs about a
 * second of Shiki work, and doing it in one call would freeze input and paint
 * for that whole time; chunks of 400 lines are roughly 25 ms each.
 */
const CHUNK_LINES = 400;

/**
 * Files up to this many lines keep their tokens in the cache. A huge file's
 * token array is tens of megabytes, so it is tokenized again on reopen instead
 * of being pinned in memory.
 */
const MAX_CACHED_FILE_LINES = 2000;

/** Highlighting a file caches by its lines, so switching tabs does not re-tokenize. */
const MAX_CACHED_FILES = 2;
const fileCache = createLruCache<string, Promise<ThemedToken[][] | null>>(MAX_CACHED_FILES);

function fileCacheKey(language: string, lines: readonly string[]): string {
  return `${language}\u0000${hashLines(lines)}`;
}

/** One turn of the event loop, so paint and input run between two chunks. */
function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

interface TokenizeOptions {
  lines: readonly string[];
  spec: LanguageSpec;
  /** Called after every chunk with the tokens of the lines tokenized so far. */
  onChunk?: (tokens: ThemedToken[][]) => void;
  /** Polled between chunks: a cancelled run stops and yields what it has so far. */
  isCancelled?: () => boolean;
}

async function tokenizeLines({
  lines,
  spec,
  onChunk,
  isCancelled,
}: TokenizeOptions): Promise<ThemedToken[][] | null> {
  await Promise.all(spec.modules.map(ensureGrammar));
  const { highlighter, theme } = await getHighlighter();
  const cancelled = (): boolean => isCancelled?.() === true;

  // A short file is one call: no chunk bookkeeping, no yield, the same tokens
  // the single-shot tokenizer always produced.
  if (lines.length <= CHUNK_LINES) {
    const tokens = highlighter.codeToTokensBase(lines.join('\n'), { lang: spec.lang, theme });
    if (cancelled()) return null;
    onChunk?.(tokens);
    return tokens;
  }

  // Grammar state carries across the chunk boundaries, so a block comment or a
  // raw string that starts in one chunk still colours the lines of the next.
  const tokens: ThemedToken[][] = [];
  let state: GrammarState | undefined;
  for (let start = 0; start < lines.length; start += CHUNK_LINES) {
    if (cancelled()) return null;
    const chunk = lines.slice(start, start + CHUNK_LINES).join('\n');
    const part = highlighter.codeToTokensBase(chunk, {
      lang: spec.lang,
      theme,
      ...(state === undefined ? {} : { grammarState: state }),
    });
    tokens.push(...part);
    state = highlighter.getLastGrammarState(part);
    if (cancelled()) return null;
    onChunk?.(tokens.slice());
    if (start + CHUNK_LINES < lines.length) await yieldToEventLoop();
  }
  return tokens;
}

/** A running preview highlight: `done` settles when the file is tokenized or cancelled. */
export interface LineHighlightJob {
  /** The final tokens, or null for an unknown language or a failed tokenizer. */
  done: Promise<ThemedToken[][] | null>;
  /** Stops the run between chunks; `done` then resolves with what was tokenized so far. */
  cancel(): void;
}

/**
 * Highlight a preview file progressively: `onTokens` receives the tokens of the
 * lines tokenized so far after every chunk, so the top of a 10k-line file
 * colours at once and the rest follows without blocking the window.
 */
export function highlightLinesProgressively(
  lines: readonly string[],
  filePath: string,
  onTokens: (tokens: ThemedToken[][]) => void,
): LineHighlightJob {
  return startHighlight(lines, filePath, onTokens);
}

/** Tokenize a whole file for the read-only preview; null for unknown languages. */
export function highlightLines(text: string, filePath: string): Promise<ThemedToken[][] | null> {
  return startHighlight(text.split('\n'), filePath, null).done;
}

function startHighlight(
  lines: readonly string[],
  filePath: string,
  onTokens: ((tokens: ThemedToken[][]) => void) | null,
): LineHighlightJob {
  const spec = languageForPath(filePath);
  if (!spec) return { done: Promise.resolve(null), cancel: () => undefined };

  const key = fileCacheKey(spec.lang, lines);
  const cached = fileCache.get(key);
  if (cached !== undefined) {
    return {
      done: cached.then((tokens) => {
        if (tokens !== null) onTokens?.(tokens);
        return tokens;
      }),
      cancel: () => undefined,
    };
  }

  let cancelled = false;
  const keep = lines.length <= MAX_CACHED_FILE_LINES;
  const pending = tokenizeLines({
    lines,
    spec,
    ...(onTokens === null
      ? {}
      : {
          onChunk: (tokens: ThemedToken[][]) => {
            if (!cancelled) onTokens(tokens);
          },
        }),
    isCancelled: () => cancelled,
  }).catch(() => {
    // Same as the hunk cache: keep failures out so a later open can retry.
    fileCache.delete(key);
    return null;
  });
  if (keep) fileCache.set(key, pending);

  return {
    done: pending,
    cancel: () => {
      cancelled = true;
      // A cancelled run resolves null, which is not a result worth keeping.
      fileCache.delete(key);
    },
  };
}

export function tokenStyle(token: ThemedToken): {
  color?: string;
  fontStyle?: string;
  fontWeight?: string;
  textDecoration?: string;
} {
  const style: {
    color?: string;
    fontStyle?: string;
    fontWeight?: string;
    textDecoration?: string;
  } = {};
  if (token.color) style.color = token.color;
  const fontStyle = token.fontStyle ?? 0;
  if (fontStyle & 1) style.fontStyle = 'italic';
  if (fontStyle & 2) style.fontWeight = '600';
  if (fontStyle & 4) style.textDecoration = 'underline';
  return style;
}
