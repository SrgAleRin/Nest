/**
 * Contract between the usage history index and the agents whose local session
 * files it reads.
 *
 * A source only turns files into daily token slices. Storing, pruning and
 * querying is the index's job, so a new agent is one file with two functions.
 */

import type { UsageSourceId } from '@nest/shared';

/** What one agent's on-disk session store needs to answer. */
export interface UsageSourceOptions {
  /** Defaults to `os.homedir()`; tests point this at a fixture directory. */
  homeDir: string;
  /** Defaults to `process.env`; the source of `CODEX_HOME`, `PI_CODING_AGENT_DIR`, ... */
  env: NodeJS.ProcessEnv;
  /** Defaults to `new Date()`; injected so tests get stable timestamps. */
  now: () => Date;
}

/** A session file the index may parse. */
export interface UsageSourceFile {
  path: string;
  /** Size and modification time at discovery; the index skips unchanged files. */
  size: number;
  mtimeMs: number;
}

/** Tokens of one file for one local calendar day and one model. */
export interface UsageSlice {
  /** Local calendar day, `YYYY-MM-DD`. */
  day: string;
  /** Model name as the agent wrote it; `''` when unknown. */
  model: string;
  /** Workspace the session ran in; `''` when the file does not say. */
  project: string;
  /** Input tokens without the cached ones. */
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  /** Reasoning tokens, already counted inside `outputTokens`. */
  reasoningTokens: number;
}

/** Everything one file contributes to the index. */
export interface UsageFileUsage {
  slices: UsageSlice[];
}

/** One agent's local session store. Neither method may throw. */
export interface UsageSource {
  id: UsageSourceId;
  /** Files to index, newest first. A missing store is an empty list. */
  discover(options: UsageSourceOptions): Promise<UsageSourceFile[]>;
  /** Daily slices of one file. An unreadable file has no slices. */
  parse(file: UsageSourceFile, options: UsageSourceOptions): Promise<UsageFileUsage>;
}
