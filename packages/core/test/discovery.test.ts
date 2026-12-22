import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { HarnessDiscovery, cleanConversationTitle, samePath } from '../src/harness/discovery.js';

const root = mkdtempSync(path.join(os.tmpdir(), 'nest-discovery-'));
const repo = path.join(root, 'repo');
const otherRepo = path.join(root, 'other');

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

function writeFile(filePath: string, contents: string, ageMs = 0): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, contents, 'utf8');
  if (ageMs > 0) {
    const stamp = new Date(Date.now() - ageMs);
    utimesSync(filePath, stamp, stamp);
  }
}

function since(): Date {
  return new Date(Date.now() - 10_000);
}

function encodeQwen(cwd: string): string {
  const normalized = process.platform === 'win32' ? cwd.toLowerCase() : cwd;
  return normalized.replace(/[^a-zA-Z0-9]/g, '-');
}

/** Mirrors the Claude project-directory encoding from the discovery module. */
function encodeClaude(cwd: string): string {
  const normalized =
    process.platform === 'win32' ? path.resolve(cwd).toLowerCase() : path.resolve(cwd);
  return normalized.replace(/[^a-z0-9]/g, '-');
}

/** A Codex sessions day folder relative to now (0 = today, UTC date). */
function codexDayDir(home: string, daysAgo = 0): string {
  const stamp = new Date(Date.now() - daysAgo * 86_400_000);
  return path.join(
    home,
    '.codex',
    'sessions',
    String(stamp.getUTCFullYear()),
    String(stamp.getUTCMonth() + 1).padStart(2, '0'),
    String(stamp.getUTCDate()).padStart(2, '0'),
  );
}

/** Size of the fast metadata sniff a transcript scan starts with. */
const META_BYTES = 16 * 1024;

/** Size of the widened head a scan reads only for an undecided header. */
const HEAD_BYTES = 1024 * 1024;

/**
 * Read sizes a scan asks a file handle for, in order.
 *
 * A widened head shows up as a `HEAD_BYTES` read, which is exactly what a
 * foreign file must never cost and what a second title pass must never repeat.
 */
async function recordReads(samplePath: string, run: () => Promise<void>): Promise<number[]> {
  const sample = await open(samplePath, 'r');
  const prototype = Object.getPrototypeOf(sample) as { read: (...args: unknown[]) => unknown };
  await sample.close();
  const spy = vi.spyOn(prototype, 'read');
  try {
    await run();
    return spy.mock.calls.map((call) => Number(call[2]));
  } finally {
    spy.mockRestore();
  }
}

describe('harness session discovery', () => {
  it('treats equivalent cwd spellings as the same path', () => {
    expect(samePath(repo, repo + path.sep)).toBe(true);
    if (process.platform === 'win32') {
      expect(samePath(repo, repo.toUpperCase())).toBe(true);
    }
  });

  it('finds the newest Codex rollout for the workspace', async () => {
    const home = path.join(root, 'codex-home');
    const directory = codexDayDir(home);
    writeFile(
      path.join(directory, 'rollout-old.jsonl'),
      `${JSON.stringify({ type: 'session_meta', payload: { id: 'codex-old', cwd: repo } })}\n`,
      60 * 60_000,
    );
    writeFile(
      path.join(directory, 'rollout-new.jsonl'),
      `${JSON.stringify({ type: 'session_meta', payload: { id: 'codex-new', cwd: repo } })}\n`,
    );
    writeFile(
      path.join(directory, 'rollout-other.jsonl'),
      `${JSON.stringify({ type: 'session_meta', payload: { id: 'codex-other', cwd: otherRepo } })}\n`,
    );

    const discovery = new HarnessDiscovery({ homeDir: home, env: {} });
    await expect(discovery.find('codex', repo, since())).resolves.toMatchObject({
      id: 'codex-new',
      confidence: 'exact',
      reason: 'unique_after_launch',
      candidates: 1,
    });
  });

  it('lists old native conversations and limits context to text for the requested cwd', async () => {
    const directory = path.join(root, 'pi-history');
    const line = (value: object) => JSON.stringify(value) + '\n';
    const header = (id: string, cwd: string) => line({ type: 'session', id, cwd });
    const message = (role: string, content: unknown) =>
      line({ type: 'message', message: { role, content } });
    writeFile(
      path.join(directory, 'older.jsonl'),
      header('older', repo) +
        message('user', 'Fix the tests') +
        message('assistant', [
          { type: 'thinking', text: 'Private reasoning' },
          { type: 'toolCall', name: 'read', arguments: { path: 'secret' } },
          { type: 'text', text: 'The fixture needs updating.' },
        ]) +
        message('toolResult', 'Tool output'),
      3_600_000,
    );
    writeFile(
      path.join(directory, 'newer.jsonl'),
      header('newer', repo) + message('user', 'Next task'),
    );
    writeFile(
      path.join(directory, 'foreign.jsonl'),
      header('foreign', otherRepo) + message('user', 'Other workspace'),
    );
    writeFile(path.join(directory, 'invalid.jsonl'), header('bad&id', repo));
    const discovery = new HarnessDiscovery({ env: { PI_CODING_AGENT_SESSION_DIR: directory } });

    await expect(discovery.history('pi', repo)).resolves.toMatchObject([
      { id: 'newer', title: 'Next task', canCopyContext: true },
      { id: 'older', title: 'Fix the tests', canCopyContext: true },
    ]);
    await expect(discovery.context('pi', repo, 'older')).resolves.toBe(
      'User:\nFix the tests\n\nAssistant:\nThe fixture needs updating.',
    );
    await expect(discovery.context('pi', repo, 'foreign')).resolves.toBe('');
  });

  it('finds a pi session by its recorded cwd', async () => {
    const home = path.join(root, 'pi-home');
    const directory = path.join(home, '.pi', 'agent', 'sessions', '--repo--');
    writeFile(
      path.join(directory, '2026-01-01T00-00-00-000Z_pi-1.jsonl'),
      `${JSON.stringify({ type: 'session', id: 'pi-1', cwd: repo })}\n`,
    );
    writeFile(
      path.join(directory, '2026-01-01T00-00-01-000Z_pi-2.jsonl'),
      `${JSON.stringify({ type: 'session', id: 'pi-2', cwd: otherRepo })}\n`,
    );

    const discovery = new HarnessDiscovery({ homeDir: home, env: {} });
    await expect(discovery.find('pi', repo, since())).resolves.toMatchObject({ id: 'pi-1' });
  });

  it('finds a Copilot workspace once it has a conversation', async () => {
    const home = path.join(root, 'copilot-home');
    const stateDir = path.join(home, '.copilot', 'session-state', 'copilot-uuid');
    const createdAt = new Date().toISOString();
    writeFile(
      path.join(stateDir, 'workspace.yaml'),
      ['id: copilot-uuid', `cwd: ${repo}`, `created_at: ${createdAt}`].join('\n'),
    );
    writeFile(path.join(stateDir, 'events.jsonl'), '{"type":"user"}\n');

    const discovery = new HarnessDiscovery({ homeDir: home, env: {} });
    await expect(discovery.find('copilot', repo, since())).resolves.toMatchObject({
      id: 'copilot-uuid',
    });
  });

  it('ignores a Copilot session that has no conversation yet', async () => {
    // Copilot creates `workspace.yaml` at launch but refuses to resume a
    // session without `events.jsonl`, so binding that id only produces a
    // "No session, task, or name matched" failure on the next resume.
    const home = path.join(root, 'copilot-empty-home');
    const stateDir = path.join(home, '.copilot', 'session-state', 'copilot-empty');
    writeFile(
      path.join(stateDir, 'workspace.yaml'),
      ['id: copilot-empty', `cwd: ${repo}`, `created_at: ${new Date().toISOString()}`].join('\n'),
    );

    const discovery = new HarnessDiscovery({ homeDir: home, env: {} });
    await expect(discovery.find('copilot', repo, since())).resolves.toMatchObject({
      id: null,
      reason: 'no_candidates',
    });
  });

  it('never adopts a Copilot conversation created before the tab started', async () => {
    const home = path.join(root, 'copilot-old-home');
    const stateDir = path.join(home, '.copilot', 'session-state', 'copilot-old');
    writeFile(
      path.join(stateDir, 'workspace.yaml'),
      [
        'id: copilot-old',
        `cwd: ${repo}`,
        `created_at: ${new Date(Date.now() - 60 * 60_000).toISOString()}`,
      ].join('\n'),
    );
    writeFile(path.join(stateDir, 'events.jsonl'), '{"type":"user"}\n');

    const discovery = new HarnessDiscovery({ homeDir: home, env: {} });
    await expect(discovery.find('copilot', repo, since())).resolves.toMatchObject({
      id: null,
      reason: 'predates_launch',
    });
  });

  it('finds a Claude transcript by cwd or encoded project directory', async () => {
    const home = path.join(root, 'claude-home');
    const encoded = repo.replace(/[^a-z0-9]/gi, '-');
    const projectDir = path.join(home, '.claude', 'projects', encoded);
    writeFile(
      path.join(projectDir, 'claude-uuid.jsonl'),
      `${JSON.stringify({ sessionId: 'claude-uuid', cwd: repo })}\n`,
    );

    const discovery = new HarnessDiscovery({ homeDir: home, env: {} });
    await expect(discovery.find('claude', repo, since())).resolves.toMatchObject({
      id: 'claude-uuid',
    });
  });

  it('finds the newest Qwen chat under the encoded project directory', async () => {
    const qwenHome = path.join(root, 'qwen-home');
    const chatsDir = path.join(qwenHome, 'projects', encodeQwen(repo), 'chats');
    writeFile(path.join(chatsDir, 'qwen-old.jsonl'), '{}\n', 60 * 60_000);
    writeFile(path.join(chatsDir, 'qwen-new.jsonl'), '{}\n');
    writeFile(
      path.join(qwenHome, 'projects', encodeQwen(otherRepo), 'chats', 'qwen-other.jsonl'),
      '{}\n',
    );

    const discovery = new HarnessDiscovery({
      homeDir: path.join(root, 'qwen-default-home'),
      env: { QWEN_HOME: qwenHome },
    });
    await expect(discovery.find('qwen', repo, since())).resolves.toMatchObject({ id: 'qwen-new' });

    const runtimeDiscovery = new HarnessDiscovery({
      homeDir: path.join(root, 'qwen-default-home'),
      env: { QWEN_RUNTIME_DIR: qwenHome },
    });
    await expect(runtimeDiscovery.find('qwen', repo, since())).resolves.toMatchObject({
      id: 'qwen-new',
    });

    // A missing encoded project directory returns null instead of scanning every project.
    await expect(
      discovery.find('qwen', path.join(root, 'missing-repo'), since()),
    ).resolves.toMatchObject({ id: null, reason: 'no_candidates' });
  });

  it('exports OpenCode text only after checking the conversation and its workspace', async () => {
    const now = Date.now();
    let exportedCwd = repo;
    const discovery = new HarnessDiscovery({
      env: {},
      run: async (_command, args) =>
        JSON.stringify(
          args.includes('list')
            ? [{ id: 'ses-example', directory: repo, created: now, updated: now }]
            : {
                info: { id: 'ses-example', location: { directory: exportedCwd } },
                messages: [
                  { type: 'user', text: 'Fix the tests' },
                  {
                    type: 'assistant',
                    content: [
                      { type: 'tool', text: 'ignored' },
                      { type: 'text', text: 'Done' },
                    ],
                  },
                ],
              },
        ),
    });
    await expect(discovery.context('opencode', repo, 'ses-example')).resolves.toBe(
      'User:\nFix the tests\n\nAssistant:\nDone',
    );
    exportedCwd = otherRepo;
    await expect(discovery.context('opencode', repo, 'ses-example')).resolves.toBe('');
  });

  it('asks OpenCode for recent sessions and picks the newest for cwd', async () => {
    const now = Date.now();
    const discovery = new HarnessDiscovery({
      homeDir: path.join(root, 'opencode-home'),
      env: {},
      run: async (command, args) => {
        expect(command).toBe('opencode');
        expect(args).toContain('--format');
        return JSON.stringify([
          { id: 'ses-other', directory: otherRepo, created: now, updated: now },
          { id: 'ses-old', directory: repo, created: now - 60_000, updated: now - 60_000 },
          { id: 'ses-new', directory: repo, created: now - 1_000, updated: now - 1_000 },
          { id: 'ses-resumed', directory: repo, created: now - 3_600_000, updated: now },
        ]);
      },
    });

    await expect(discovery.find('opencode', repo, since())).resolves.toMatchObject({
      id: 'ses-new',
      confidence: 'exact',
      reason: 'unique_after_launch',
    });
  });

  it('can match a continued OpenCode conversation by last activity', async () => {
    const now = Date.now();
    const discovery = new HarnessDiscovery({
      homeDir: path.join(root, 'opencode-home'),
      env: {},
      run: async () =>
        JSON.stringify([
          { id: 'ses-created-now', directory: repo, created: now, updated: now - 2_000 },
          { id: 'ses-resumed', directory: repo, created: now - 3_600_000, updated: now },
        ]),
    });

    await expect(
      discovery.find('opencode', repo, since(), { includeUpdated: true }),
    ).resolves.toMatchObject({
      id: 'ses-resumed',
      confidence: 'heuristic',
      reason: 'continued_latest',
    });
  });

  it('reads fake harness sessions only when a directory is configured', async () => {
    const fakeDir = path.join(root, 'fake-sessions');
    writeFile(
      path.join(fakeDir, 'fake-old.json'),
      JSON.stringify({ id: 'fake-old', cwd: repo }),
      60 * 60_000,
    );
    writeFile(path.join(fakeDir, 'fake-new.json'), JSON.stringify({ id: 'fake-new', cwd: repo }));
    writeFile(
      path.join(fakeDir, 'fake-other.json'),
      JSON.stringify({ id: 'fake-other', cwd: otherRepo }),
    );

    const discovery = new HarnessDiscovery({
      homeDir: path.join(root, 'fake-home'),
      env: { NEST_FAKE_SESSION_DIR: fakeDir },
    });
    await expect(discovery.find('fake', repo, since())).resolves.toMatchObject({ id: 'fake-new' });

    const withoutDir = new HarnessDiscovery({
      homeDir: path.join(root, 'fake-home'),
      env: {},
    });
    await expect(withoutDir.find('fake', repo, since())).resolves.toMatchObject({ id: null });
  });

  it('never treats two conversations for one cwd as proof of ownership', async () => {
    const now = Date.now();
    const discovery = new HarnessDiscovery({
      homeDir: path.join(root, 'parallel-home'),
      env: {},
      run: async () =>
        JSON.stringify([
          { id: 'ses-tab-a', directory: repo, created: now - 400, updated: now - 400 },
          { id: 'ses-tab-b', directory: repo, created: now - 100, updated: now - 100 },
        ]),
    });

    await expect(discovery.find('opencode', repo, since())).resolves.toMatchObject({
      id: null,
      confidence: 'heuristic',
      reason: 'ambiguous_candidates',
      candidates: 2,
    });
  });

  /**
   * Two transcripts of one workspace for every adapter that reads a transcript
   * file: one created long before the tab started and written to right now, and
   * one the tab created itself. Only the header says which one is older.
   */
  function busyWorkspace(harness: 'codex' | 'pi' | 'claude' | 'qwen', launch: number) {
    const line = (value: object) => `${JSON.stringify(value)}\n`;
    const at = (offsetMs: number) => new Date(launch + offsetMs).toISOString();
    const id = (name: string) => `${harness}-${name}`;
    const home = path.join(root, `busy-${harness}`);
    const env: NodeJS.ProcessEnv = {};
    let directory: string;
    let header: (name: string, offsetMs: number) => string;
    let fileName = (name: string) => `${id(name)}.jsonl`;
    let prompt = (text: string) =>
      line({ type: 'message', message: { role: 'user', content: text } });
    switch (harness) {
      case 'codex':
        directory = codexDayDir(home);
        fileName = (name) => `rollout-${id(name)}.jsonl`;
        header = (name, offsetMs) =>
          line({
            type: 'session_meta',
            payload: { id: id(name), cwd: repo, timestamp: at(offsetMs) },
          });
        prompt = (text) =>
          line({
            type: 'response_item',
            payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] },
          });
        break;
      case 'pi':
        directory = path.join(home, '.pi', 'agent', 'sessions', '--busy--');
        header = (name, offsetMs) =>
          line({ type: 'session', id: id(name), cwd: repo, timestamp: at(offsetMs) });
        env.PI_CODING_AGENT_SESSION_DIR = directory;
        break;
      case 'claude':
        directory = path.join(home, '.claude', 'projects', repo.replace(/[^a-z0-9]/gi, '-'));
        header = (name, offsetMs) =>
          line({ sessionId: id(name), cwd: repo, timestamp: at(offsetMs) });
        break;
      case 'qwen':
        directory = path.join(home, 'projects', encodeQwen(repo), 'chats');
        header = (_name, offsetMs) => line({ cwd: repo, timestamp: at(offsetMs) });
        env.QWEN_HOME = home;
        break;
    }
    const file = (name: string, offsetMs: number, text: string) => ({
      path: path.join(directory, fileName(name)),
      contents: header(name, offsetMs) + prompt(text),
    });
    return {
      discovery: new HarnessDiscovery({ homeDir: home, env }),
      other: file('other-tab', -600_000, 'Other tab prompt'),
      own: file('this-tab', 1_000, 'This tab prompt'),
    };
  }

  it.each(['codex', 'pi', 'claude', 'qwen'] as const)(
    'does not let an older %s conversation that is still being written hide the new one',
    async (harness) => {
      const launch = Date.now();
      const { discovery, other, own } = busyWorkspace(harness, launch);
      writeFile(other.path, other.contents);
      writeFile(own.path, own.contents);

      await expect(discovery.find(harness, repo, new Date(launch))).resolves.toMatchObject({
        id: `${harness}-this-tab`,
        confidence: 'exact',
        reason: 'unique_after_launch',
        candidates: 1,
        title: 'This tab prompt',
      });
    },
  );

  it('prefers the conversation the launched process named itself', async () => {
    const now = Date.now();
    const discovery = new HarnessDiscovery({
      homeDir: path.join(root, 'reported-home'),
      env: {},
      run: async () =>
        JSON.stringify([
          { id: 'ses-tab-a', directory: repo, created: now - 400, updated: now - 400 },
          { id: 'ses-tab-b', directory: repo, created: now - 100, updated: now - 100 },
        ]),
    });

    await expect(
      discovery.find('opencode', repo, since(), {
        processOutput: '[32mopencode[0m session ses-tab-a ready',
      }),
    ).resolves.toMatchObject({
      id: 'ses-tab-a',
      confidence: 'exact',
      reason: 'process_reported',
    });
  });

  it('does not trust timestamps while another tab uses the workspace', async () => {
    const now = Date.now();
    const discovery = new HarnessDiscovery({
      homeDir: path.join(root, 'sibling-home'),
      env: {},
      run: async () =>
        JSON.stringify([{ id: 'ses-only', directory: repo, created: now, updated: now }]),
    });

    await expect(
      discovery.find('opencode', repo, since(), { hasSiblingSession: true }),
    ).resolves.toMatchObject({ id: null, reason: 'ambiguous_candidates', candidates: 1 });
  });

  it('ignores a conversation another tab already claimed', async () => {
    const now = Date.now();
    const discovery = new HarnessDiscovery({
      homeDir: path.join(root, 'claimed-home'),
      env: {},
      run: async () =>
        JSON.stringify([{ id: 'ses-taken', directory: repo, created: now, updated: now }]),
    });

    await expect(
      discovery.find('opencode', repo, since(), { claimedIds: ['ses-taken'] }),
    ).resolves.toMatchObject({ id: null, reason: 'claimed_elsewhere', candidates: 1 });
  });

  it('ignores a conversation created a moment before the tab started', async () => {
    const fakeDir = path.join(root, 'fresh-sessions');
    writeFile(
      path.join(fakeDir, 'other-tab.json'),
      JSON.stringify({ id: 'other-tab', cwd: repo }),
      1_000,
    );

    const discovery = new HarnessDiscovery({
      homeDir: path.join(root, 'fresh-home'),
      env: { NEST_FAKE_SESSION_DIR: fakeDir },
    });
    // A fresh launch has no clock slack: the conversation already existed.
    await expect(discovery.find('fake', repo, new Date())).resolves.toMatchObject({
      id: null,
      reason: 'no_candidates',
    });
  });

  it('keeps a single continued conversation heuristic, never exact', async () => {
    const now = Date.now();
    const discovery = new HarnessDiscovery({
      homeDir: path.join(root, 'continued-home'),
      env: {},
      run: async () =>
        JSON.stringify([
          { id: 'ses-continued', directory: repo, created: now - 3_600_000, updated: now },
        ]),
    });

    await expect(
      discovery.find('opencode', repo, since(), { includeUpdated: true }),
    ).resolves.toMatchObject({
      id: 'ses-continued',
      confidence: 'heuristic',
      reason: 'continued_latest',
    });
  });

  it('ignores conversations older than the Nest session', async () => {
    const home = path.join(root, 'stale-home');
    const directory = path.join(home, '.pi', 'agent', 'sessions', '--repo--');
    writeFile(
      path.join(directory, 'old.jsonl'),
      `${JSON.stringify({ type: 'session', id: 'stale', cwd: repo })}\n`,
      60 * 60_000,
    );

    const discovery = new HarnessDiscovery({ homeDir: home, env: {} });
    await expect(discovery.find('pi', repo, since())).resolves.toMatchObject({
      id: null,
      reason: 'no_candidates',
    });
  });

  it('reports the conversation title and can look one up by id', async () => {
    const home = path.join(root, 'title-home');
    const directory = path.join(home, '.pi', 'agent', 'sessions', '--repo--');
    const line = (value: object) => JSON.stringify(value) + '\n';
    writeFile(
      path.join(directory, 'titled.jsonl'),
      line({ type: 'session', id: 'pi-titled', cwd: repo }) +
        line({ type: 'message', message: { role: 'user', content: 'Fix the parser crash' } }),
    );

    const discovery = new HarnessDiscovery({ homeDir: home, env: {} });
    await expect(discovery.find('pi', repo, since())).resolves.toMatchObject({
      id: 'pi-titled',
      title: 'Fix the parser crash',
    });
    await expect(discovery.titleFor('pi', repo, 'pi-titled')).resolves.toBe('Fix the parser crash');
    await expect(discovery.titleFor('pi', repo, 'missing')).resolves.toBeNull();
  });

  it('takes a Copilot title from the first message before a summary exists', async () => {
    const home = path.join(root, 'copilot-title-home');
    const stateDir = path.join(home, '.copilot', 'session-state', 'copilot-title');
    writeFile(
      path.join(stateDir, 'workspace.yaml'),
      ['id: copilot-title', `cwd: ${repo}`, `created_at: ${new Date().toISOString()}`].join('\n'),
    );
    writeFile(
      path.join(stateDir, 'events.jsonl'),
      `${JSON.stringify({ type: 'user.message', data: { content: 'Fix the parser crash' } })}\n`,
    );

    const discovery = new HarnessDiscovery({ homeDir: home, env: {} });
    await expect(discovery.find('copilot', repo, since())).resolves.toMatchObject({
      id: 'copilot-title',
      title: 'Fix the parser crash',
    });
  });

  it('prefers the Copilot summary over the first message', async () => {
    const home = path.join(root, 'copilot-summary-home');
    const stateDir = path.join(home, '.copilot', 'session-state', 'copilot-summary');
    writeFile(
      path.join(stateDir, 'workspace.yaml'),
      [
        'id: copilot-summary',
        `cwd: ${repo}`,
        `created_at: ${new Date().toISOString()}`,
        'summary: Parser work',
      ].join('\n'),
    );
    writeFile(
      path.join(stateDir, 'events.jsonl'),
      `${JSON.stringify({ type: 'user.message', data: { content: 'Something else' } })}\n`,
    );

    const discovery = new HarnessDiscovery({ homeDir: home, env: {} });
    await expect(discovery.find('copilot', repo, since())).resolves.toMatchObject({
      id: 'copilot-summary',
      title: 'Parser work',
    });
  });

  it('keeps a long Ask Agent prompt whole until the title is extracted', async () => {
    // The preamble of a prompt Nest composed runs past 250 characters, so any
    // truncation before cleaning would cut off the user's own question.
    const prompt = askAgentPrompt();
    expect(prompt.length).toBeGreaterThan(300);

    const home = path.join(root, 'codex-ask-home');
    const directory = codexDayDir(home);
    const line = (value: object) => `${JSON.stringify(value)}\n`;
    const message = (text: string) =>
      line({
        type: 'response_item',
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] },
      });
    // A CLI may write dozens of events before the prompt the user typed.
    const noise = Array.from({ length: 40 }, (_value, index) =>
      line({ type: 'event_msg', payload: { type: 'token_count', index } }),
    ).join('');

    writeFile(
      path.join(directory, 'rollout-ask.jsonl'),
      line({ type: 'session_meta', payload: { id: 'codex-ask', cwd: repo } }) +
        noise +
        message('<environment_context>cwd</environment_context>') +
        message(prompt),
    );

    const discovery = new HarnessDiscovery({ homeDir: home, env: {} });
    await expect(discovery.find('codex', repo, since())).resolves.toMatchObject({
      id: 'codex-ask',
      title: 'Why does the parser drop the last line?',
    });
    await expect(discovery.titleFor('codex', repo, 'codex-ask')).resolves.toBe(
      'Why does the parser drop the last line?',
    );

    // The history picker keeps the compact one-line form it always had.
    const [entry] = await discovery.history('codex', repo);
    expect(entry?.title.length).toBeLessThanOrEqual(160);
    expect(entry?.title.startsWith('You are helping with')).toBe(true);
  });

  it('skips Codex AGENTS.md instruction wrapper before the first user prompt', async () => {
    const home = path.join(root, 'codex-agents-home');
    const directory = codexDayDir(home);
    const line = (value: object) => `${JSON.stringify(value)}\n`;
    const message = (text: string) =>
      line({
        type: 'response_item',
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] },
      });

    writeFile(
      path.join(directory, 'rollout-agents.jsonl'),
      line({ type: 'session_meta', payload: { id: 'codex-agents', cwd: repo } }) +
        message(
          '# AGENTS.md instructions for D:\\repo\n\n<INSTRUCTIONS>\nBe brief.\n</INSTRUCTIONS>',
        ) +
        message('<environment_context>cwd</environment_context>') +
        message('Fix the tab title for Codex'),
    );

    const discovery = new HarnessDiscovery({ homeDir: home, env: {} });
    await expect(discovery.find('codex', repo, since())).resolves.toMatchObject({
      id: 'codex-agents',
      title: 'Fix the tab title for Codex',
    });
    await expect(discovery.titleFor('codex', repo, 'codex-agents')).resolves.toBe(
      'Fix the tab title for Codex',
    );
    await expect(discovery.history('codex', repo)).resolves.toMatchObject([
      { id: 'codex-agents', title: 'Fix the tab title for Codex' },
    ]);
  });

  it('keeps a real user prompt mentioning AGENTS.md when it is not the wrapper', async () => {
    const home = path.join(root, 'codex-user-agents-home');
    const directory = codexDayDir(home);
    const line = (value: object) => `${JSON.stringify(value)}\n`;
    const message = (text: string) =>
      line({
        type: 'response_item',
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] },
      });

    writeFile(
      path.join(directory, 'rollout-user-agents.jsonl'),
      line({ type: 'session_meta', payload: { id: 'codex-user-agents', cwd: repo } }) +
        message('AGENTS.md instructions need an update'),
    );

    const discovery = new HarnessDiscovery({ homeDir: home, env: {} });
    await expect(discovery.find('codex', repo, since())).resolves.toMatchObject({
      id: 'codex-user-agents',
      title: 'AGENTS.md instructions need an update',
    });
  });

  it('prefers Codex UserMessage events over injected response_item user context', async () => {
    const home = path.join(root, 'codex-event-home');
    const directory = codexDayDir(home);
    const line = (value: object) => `${JSON.stringify(value)}\n`;

    writeFile(
      path.join(directory, 'rollout-event.jsonl'),
      line({ type: 'session_meta', payload: { id: 'codex-event', cwd: repo } }) +
        line({
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [
              {
                type: 'input_text',
                text: '# AGENTS.md instructions\n\n<INSTRUCTIONS>\nBe brief.\n</INSTRUCTIONS>',
              },
              {
                type: 'input_text',
                text: '<environment_context><cwd>D:\\repo</cwd></environment_context>',
              },
            ],
          },
        }) +
        // Even an unrecognized synthetic response_item must not beat the real UserMessage event.
        line({
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [
              { type: 'input_text', text: 'Warning: some future synthetic harness notice' },
            ],
          },
        }) +
        line({
          type: 'event_msg',
          payload: {
            type: 'item_completed',
            item: {
              type: 'UserMessage',
              content: [{ type: 'text', text: '## My request for Codex:\nFix git graph latency' }],
            },
          },
        }),
    );

    const discovery = new HarnessDiscovery({ homeDir: home, env: {} });
    await expect(discovery.find('codex', repo, since())).resolves.toMatchObject({
      id: 'codex-event',
      title: 'Fix git graph latency',
    });
    await expect(discovery.titleFor('codex', repo, 'codex-event')).resolves.toBe(
      'Fix git graph latency',
    );
  });

  it('reads Codex legacy user_message events and prompts with large attached images', async () => {
    const home = path.join(root, 'codex-legacy-image-home');
    const directory = codexDayDir(home);
    const line = (value: object) => `${JSON.stringify(value)}\n`;

    writeFile(
      path.join(directory, 'rollout-legacy.jsonl'),
      line({ type: 'session_meta', payload: { id: 'codex-legacy', cwd: repo } }) +
        line({
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [
              {
                type: 'input_text',
                text: '# AGENTS.md instructions\n\n<INSTRUCTIONS>\nBe brief.\n</INSTRUCTIONS>',
              },
            ],
          },
        }) +
        // A base64 image in response_item pushes the event past 256 KiB.
        line({
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [
              { type: 'input_text', text: 'Redesign the diff viewer' },
              { type: 'input_image', image_url: `data:image/png;base64,${'A'.repeat(300_000)}` },
            ],
          },
        }) +
        line({
          type: 'event_msg',
          payload: { type: 'user_message', message: 'Redesign the diff viewer' },
        }),
    );

    const discovery = new HarnessDiscovery({ homeDir: home, env: {} });
    await expect(discovery.find('codex', repo, since())).resolves.toMatchObject({
      id: 'codex-legacy',
      title: 'Redesign the diff viewer',
    });
  });

  it('skips Codex AGENTS.md wrapper without directory path or with mixed content parts', async () => {
    const home = path.join(root, 'codex-nodir-home');
    const directory = codexDayDir(home);
    const line = (value: object) => `${JSON.stringify(value)}\n`;

    writeFile(
      path.join(directory, 'rollout-nodir.jsonl'),
      line({ type: 'session_meta', payload: { id: 'codex-nodir', cwd: repo } }) +
        line({
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [
              {
                type: 'input_text',
                text: '# AGENTS.md instructions\n\n<INSTRUCTIONS>\nBe brief.\n</INSTRUCTIONS>',
              },
              { type: 'input_text', text: '<environment_context>cwd</environment_context>' },
            ],
          },
        }) +
        line({
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [
              { type: 'input_text', text: '<environment_context>cwd</environment_context>' },
              { type: 'input_text', text: 'Investigate the slow commit list' },
            ],
          },
        }),
    );

    const discovery = new HarnessDiscovery({ homeDir: home, env: {} });
    await expect(discovery.find('codex', repo, since())).resolves.toMatchObject({
      id: 'codex-nodir',
      title: 'Investigate the slow commit list',
    });
  });

  it('returns null title when a Codex rollout only has synthetic wrappers so far', async () => {
    const home = path.join(root, 'codex-only-wrapper-home');
    const directory = codexDayDir(home);
    const line = (value: object) => `${JSON.stringify(value)}\n`;

    writeFile(
      path.join(directory, 'rollout-only-wrapper.jsonl'),
      line({ type: 'session_meta', payload: { id: 'codex-only-wrapper', cwd: repo } }) +
        line({
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [
              {
                type: 'input_text',
                text: '# AGENTS.md instructions for D:\\repo\n\n<INSTRUCTIONS>\nBe brief.\n</INSTRUCTIONS>',
              },
            ],
          },
        }),
    );

    const discovery = new HarnessDiscovery({ homeDir: home, env: {} });
    await expect(discovery.find('codex', repo, since())).resolves.toMatchObject({
      id: 'codex-only-wrapper',
      title: null,
    });
  });

  it('extracts a review note body from a long Copilot prompt', async () => {
    const prompt = [
      'Intent: address the review note below in the current working tree. No commit, checkout, reset or rebase.',
      '',
      'Review comment — src/parser.ts:12-14 (new)',
      '',
      'This drops the last line of the file.',
    ].join('\n');
    expect(prompt.length).toBeGreaterThan(150);

    const home = path.join(root, 'copilot-prompt-home');
    const stateDir = path.join(home, '.copilot', 'session-state', 'copilot-prompt');
    writeFile(
      path.join(stateDir, 'workspace.yaml'),
      ['id: copilot-prompt', `cwd: ${repo}`, `created_at: ${new Date().toISOString()}`].join('\n'),
    );
    writeFile(
      path.join(stateDir, 'events.jsonl'),
      `${JSON.stringify({ type: 'user.message', data: { content: prompt } })}\n`,
    );

    const discovery = new HarnessDiscovery({ homeDir: home, env: {} });
    await expect(discovery.find('copilot', repo, since())).resolves.toMatchObject({
      id: 'copilot-prompt',
      title: 'This drops the last line of the file.',
    });
    await expect(discovery.titleFor('copilot', repo, 'copilot-prompt')).resolves.toBe(
      'This drops the last line of the file.',
    );
  });

  it('skips foreign transcripts and reads past a large metadata preamble', async () => {
    const home = path.join(root, 'preamble-home');
    const directory = path.join(home, '.pi', 'agent', 'sessions', '--preamble--');
    const line = (value: object) => JSON.stringify(value) + '\n';
    // A record larger than the metadata window hides the prompt from the fast
    // 16 KB sniff, so the title has to come from the full head instead.
    const bulk = (character: string, id: string, cwd: string) =>
      line({ type: 'session', id, cwd }) + line({ type: 'note', text: character.repeat(20_000) });
    writeFile(
      path.join(directory, 'preamble.jsonl'),
      bulk('x', 'pi-preamble', repo) +
        line({ type: 'message', message: { role: 'user', content: 'Fix the large preamble' } }),
    );
    writeFile(
      path.join(directory, 'foreign-preamble.jsonl'),
      bulk('y', 'pi-foreign-preamble', otherRepo),
    );

    const discovery = new HarnessDiscovery({ homeDir: home, env: {} });
    await expect(discovery.find('pi', repo, since())).resolves.toMatchObject({
      id: 'pi-preamble',
      candidates: 1,
      title: 'Fix the large preamble',
    });
    await expect(discovery.titleFor('pi', repo, 'pi-preamble')).resolves.toBe(
      'Fix the large preamble',
    );
    await expect(discovery.titleFor('pi', repo, 'pi-foreign-preamble')).resolves.toBeNull();
  });

  it('returns only the newest 50 conversations', async () => {
    const home = path.join(root, 'history-home');
    const directory = path.join(home, '.pi', 'agent', 'sessions', '--history--');
    const line = (value: object) => JSON.stringify(value) + '\n';
    for (let index = 0; index < 60; index += 1) {
      writeFile(
        path.join(directory, `history-${String(index).padStart(2, '0')}.jsonl`),
        line({ type: 'session', id: `pi-history-${index}`, cwd: repo }) +
          line({ type: 'message', message: { role: 'user', content: `Prompt ${index}` } }),
        (index + 1) * 1_000,
      );
    }

    const discovery = new HarnessDiscovery({ homeDir: home, env: {} });
    const entries = await discovery.history('pi', repo);
    expect(entries).toHaveLength(50);
    expect(entries[0]?.id).toBe('pi-history-0');
    expect(entries.at(-1)?.id).toBe('pi-history-49');
    expect(entries.some((entry) => entry.id === 'pi-history-50')).toBe(false);
  });

  it('finds a conversation id older than the newest history page', async () => {
    const home = path.join(root, 'target-home');
    const directory = path.join(home, '.pi', 'agent', 'sessions', '--target--');
    const line = (value: object) => JSON.stringify(value) + '\n';
    for (let index = 0; index < 60; index += 1) {
      writeFile(
        path.join(directory, `newer-${String(index).padStart(2, '0')}.jsonl`),
        line({ type: 'session', id: `pi-newer-${index}`, cwd: repo }) +
          line({ type: 'message', message: { role: 'user', content: `Newer ${index}` } }),
        2_000 * (index + 1),
      );
    }
    writeFile(
      path.join(directory, 'target.jsonl'),
      line({ type: 'session', id: 'pi-target', cwd: repo }) +
        line({ type: 'message', message: { role: 'user', content: 'Older target prompt' } }),
      60 * 60_000,
    );

    const discovery = new HarnessDiscovery({ homeDir: home, env: {} });
    await expect(discovery.titleFor('pi', repo, 'pi-target')).resolves.toBe('Older target prompt');
  });

  it('ignores unrelated file types in a sessions directory', async () => {
    const home = path.join(root, 'extension-home');
    const directory = path.join(home, '.pi', 'agent', 'sessions', '--extension--');
    const line = (value: object) => JSON.stringify(value) + '\n';
    writeFile(
      path.join(directory, 'session.jsonl'),
      line({ type: 'session', id: 'pi-typed', cwd: repo }) +
        line({ type: 'message', message: { role: 'user', content: 'Typed session' } }),
    );
    writeFile(path.join(directory, 'session.jsonl.lock'), 'not a transcript');
    writeFile(path.join(directory, 'scratch.tmp'), 'not a transcript');
    writeFile(path.join(directory, 'diagram.png'), 'not a transcript');
    writeFile(path.join(directory, 'notes.txt'), 'not a transcript');
    writeFile(path.join(directory, 'nested', 'rollout-nested.txt'), 'not a transcript');

    const discovery = new HarnessDiscovery({ homeDir: home, env: {} });
    await expect(discovery.find('pi', repo, since())).resolves.toMatchObject({
      id: 'pi-typed',
      candidates: 1,
    });
    await expect(discovery.history('pi', repo)).resolves.toMatchObject([
      { id: 'pi-typed', title: 'Typed session' },
    ]);
  });
  it('keeps a foreign transcript larger than the metadata window to one small read', async () => {
    const home = path.join(root, 'foreign-read-home');
    const directory = codexDayDir(home);
    const line = (value: object) => `${JSON.stringify(value)}\n`;
    const prompt = (text: string) =>
      line({
        type: 'response_item',
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] },
      });
    const foreignPath = path.join(directory, 'rollout-foreign-large.jsonl');
    writeFile(
      foreignPath,
      line({ type: 'session_meta', payload: { id: 'codex-foreign-large', cwd: otherRepo } }) +
        line({ type: 'event_msg', payload: { type: 'blob', text: 'y'.repeat(20_000) } }) +
        prompt('Other workspace prompt'),
    );
    writeFile(
      path.join(directory, 'rollout-mine.jsonl'),
      line({ type: 'session_meta', payload: { id: 'codex-mine', cwd: repo } }) + prompt('Mine'),
    );

    const discovery = new HarnessDiscovery({ homeDir: home, env: {} });
    const reads = await recordReads(foreignPath, async () => {
      await expect(discovery.find('codex', repo, since())).resolves.toMatchObject({
        id: 'codex-mine',
        candidates: 1,
      });
    });

    // One sniff per candidate, and never the widened head of the foreign file.
    expect(reads).toHaveLength(2);
    expect(reads.filter((length) => length === HEAD_BYTES)).toHaveLength(0);
    expect(reads.every((length) => length === META_BYTES)).toBe(true);
  });

  it('widens the head when a transcript records its session behind a huge first record', async () => {
    const home = path.join(root, 'wide-header-home');
    const directory = codexDayDir(home);
    const line = (value: object) => `${JSON.stringify(value)}\n`;
    writeFile(
      path.join(directory, 'rollout-wide-header.jsonl'),
      line({ type: 'event_msg', payload: { type: 'blob', text: 'z'.repeat(20_000) } }) +
        line({ type: 'session_meta', payload: { id: 'codex-wide-header', cwd: repo } }) +
        line({
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: 'Behind the blob' }],
          },
        }),
    );

    const discovery = new HarnessDiscovery({ homeDir: home, env: {} });
    await expect(discovery.find('codex', repo, since())).resolves.toMatchObject({
      id: 'codex-wide-header',
      title: 'Behind the blob',
    });
  });

  it('reads the whole head at most once when the first prompt never appears', async () => {
    const home = path.join(root, 'wide-once-home');
    const directory = codexDayDir(home);
    const line = (value: object) => `${JSON.stringify(value)}\n`;
    const filePath = path.join(directory, 'rollout-no-prompt.jsonl');
    writeFile(
      filePath,
      line({ type: 'event_msg', payload: { type: 'blob', text: 'w'.repeat(20_000) } }) +
        line({ type: 'session_meta', payload: { id: 'codex-no-prompt', cwd: repo } }),
    );

    const discovery = new HarnessDiscovery({ homeDir: home, env: {} });
    const reads = await recordReads(filePath, async () => {
      await expect(discovery.find('codex', repo, since())).resolves.toMatchObject({
        id: 'codex-no-prompt',
        title: null,
      });
    });

    // The widened read is the same buffer the title pass uses; it must not read it again.
    expect(reads).toEqual([META_BYTES, HEAD_BYTES]);
  });

  it('rejects a Claude transcript whose cwd is written after its session id', async () => {
    const home = path.join(root, 'claude-split-home');
    const encoded = repo.replace(/[^a-z0-9]/gi, '-');
    const projectDir = path.join(home, '.claude', 'projects', encoded);
    const line = (value: object) => `${JSON.stringify(value)}\n`;
    const noise = Array.from({ length: 23 }, (_value, index) => line({ type: 'summary', index }));
    const foreignPath = path.join(projectDir, 'claude-split.jsonl');
    // The session id comes first and the cwd only on line 25, so the metadata
    // window has to look past its first lines before it may call the file foreign.
    writeFile(
      foreignPath,
      line({ sessionId: 'claude-split' }) +
        noise.join('') +
        line({ type: 'assistant', cwd: otherRepo }) +
        line({ type: 'bulk', text: 'v'.repeat(20_000) }),
    );

    const discovery = new HarnessDiscovery({ homeDir: home, env: {} });
    const reads = await recordReads(foreignPath, async () => {
      // The encoded directory would adopt the file if its cwd were missed, so a
      // missing candidate proves the widened read found and rejected it.
      await expect(discovery.find('claude', repo, since())).resolves.toMatchObject({
        id: null,
        reason: 'no_candidates',
      });
    });

    // One metadata sniff, one widened read, and nothing after the verdict.
    expect(reads).toEqual([META_BYTES, HEAD_BYTES]);
  });

  it('ignores previously owned conversations when looking for a fresh one after /new', async () => {
    const home = path.join(root, 'ignore-ids-home');
    const directory = path.join(home, '.pi', 'agent', 'sessions', '--ignore--');
    const line = (value: object) => JSON.stringify(value) + '\n';
    writeFile(
      path.join(directory, 'first.jsonl'),
      line({ type: 'session', id: 'pi-first', cwd: repo }) +
        line({ type: 'message', message: { role: 'user', content: 'First prompt' } }),
    );
    writeFile(
      path.join(directory, 'second.jsonl'),
      line({ type: 'session', id: 'pi-second', cwd: repo }) +
        line({ type: 'message', message: { role: 'user', content: 'Second prompt' } }),
    );

    const discovery = new HarnessDiscovery({ homeDir: home, env: {} });
    await expect(
      discovery.find('pi', repo, since(), { ignoreIds: ['pi-first'] }),
    ).resolves.toMatchObject({
      id: 'pi-second',
      confidence: 'exact',
      reason: 'unique_after_launch',
      candidates: 1,
      title: 'Second prompt',
    });
  });

  it('ignores Claude subagent and sidechain transcripts', async () => {
    const home = path.join(root, 'claude-subagent-home');
    const encoded = repo.replace(/[^a-z0-9]/gi, '-');
    const projectDir = path.join(home, '.claude', 'projects', encoded);
    const line = (value: object) => `${JSON.stringify(value)}\n`;
    writeFile(
      path.join(projectDir, 'claude-main.jsonl'),
      line({ sessionId: 'claude-main', cwd: repo }) +
        line({ type: 'user', message: { role: 'user', content: 'Main task' } }),
    );
    writeFile(
      path.join(projectDir, 'claude-main', 'subagents', 'agent-1.jsonl'),
      line({ sessionId: 'claude-sub-path', cwd: repo }) +
        line({ type: 'user', message: { role: 'user', content: 'Subagent task' } }),
    );
    writeFile(
      path.join(projectDir, 'claude-sidechain.jsonl'),
      line({ sessionId: 'claude-sidechain', cwd: repo, isSidechain: true }) +
        line({ type: 'user', message: { role: 'user', content: 'Sidechain task' } }),
    );

    const discovery = new HarnessDiscovery({ homeDir: home, env: {} });
    await expect(discovery.find('claude', repo, since())).resolves.toMatchObject({
      id: 'claude-main',
      confidence: 'exact',
      candidates: 1,
      title: 'Main task',
    });
  });

  it('ignores Codex subagent rollouts', async () => {
    const home = path.join(root, 'codex-subagent-home');
    const directory = codexDayDir(home);
    const line = (value: object) => `${JSON.stringify(value)}\n`;
    const prompt = (text: string) =>
      line({
        type: 'response_item',
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] },
      });
    writeFile(
      path.join(directory, 'rollout-main.jsonl'),
      line({ type: 'session_meta', payload: { id: 'codex-main', cwd: repo, source: 'cli' } }) +
        prompt('Main prompt'),
    );
    writeFile(
      path.join(directory, 'rollout-sub.jsonl'),
      line({
        type: 'session_meta',
        payload: { id: 'codex-sub', cwd: repo, source: { subagent: 'thread_spawn' } },
      }) + prompt('Subagent prompt'),
    );

    const discovery = new HarnessDiscovery({ homeDir: home, env: {} });
    await expect(discovery.find('codex', repo, since())).resolves.toMatchObject({
      id: 'codex-main',
      confidence: 'exact',
      candidates: 1,
      title: 'Main prompt',
    });
  });

  it('ignores OpenCode child sessions and placeholder new-session titles', async () => {
    const now = Date.now();
    const discovery = new HarnessDiscovery({
      homeDir: path.join(root, 'opencode-subagent-home'),
      env: {},
      run: async () =>
        JSON.stringify([
          {
            id: 'ses-main',
            directory: repo,
            created: now,
            updated: now,
            title: 'New session - 2026-12-14T10:00:00.000Z',
          },
          {
            id: 'ses-child',
            directory: repo,
            created: now,
            updated: now,
            parentID: 'ses-main',
            title: 'Child prompt',
          },
        ]),
    });

    await expect(discovery.find('opencode', repo, since())).resolves.toMatchObject({
      id: 'ses-main',
      confidence: 'exact',
      candidates: 1,
      title: null,
    });
  });

  it('prunes old Codex date folders and returns recent rollouts only', async () => {
    const home = path.join(root, 'codex-prune-home');
    const line = (value: object) => `${JSON.stringify(value)}\n`;
    const rollout = (id: string, prompt: string) =>
      line({ type: 'session_meta', payload: { id, cwd: repo } }) +
      line({
        type: 'response_item',
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: prompt }] },
      });
    const oldPath = path.join(
      home,
      '.codex',
      'sessions',
      '2024',
      '01',
      '01',
      'rollout-pruned.jsonl',
    );
    // The old folder holds a fresh mtime, so only date-folder pruning can skip it.
    writeFile(oldPath, rollout('codex-pruned', 'Old date rollout'));
    writeFile(
      path.join(home, '.codex', 'sessions', '2026', '06', '15', 'rollout-recent.jsonl'),
      rollout('codex-recent', 'Recent date rollout'),
    );

    const discovery = new HarnessDiscovery({ homeDir: home, env: {} });
    const reads = await recordReads(oldPath, async () => {
      await expect(
        discovery.find('codex', repo, new Date('2026-06-15T00:00:00.000Z')),
      ).resolves.toMatchObject({
        id: 'codex-recent',
        confidence: 'exact',
        reason: 'unique_after_launch',
        candidates: 1,
        title: 'Recent date rollout',
      });
    });
    // Only the recent rollout was opened; the pruned folder's file was never read.
    expect(reads).toEqual([META_BYTES]);
  });

  it('keeps older Codex date folders when continuing the latest conversation', async () => {
    const home = path.join(root, 'codex-resume-home');
    const line = (value: object) => `${JSON.stringify(value)}\n`;
    const rollout =
      line({ type: 'session_meta', payload: { id: 'codex-resumed', cwd: repo } }) +
      line({
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'Resumed old rollout' }],
        },
      });
    // Created days ago but appended to now by `codex resume --last`.
    writeFile(
      path.join(home, '.codex', 'sessions', '2024', '01', '01', 'rollout-resumed.jsonl'),
      rollout,
    );

    const discovery = new HarnessDiscovery({ homeDir: home, env: {} });
    await expect(
      discovery.find('codex', repo, since(), { includeUpdated: true }),
    ).resolves.toMatchObject({
      id: 'codex-resumed',
      confidence: 'heuristic',
      reason: 'continued_latest',
      title: 'Resumed old rollout',
    });
  });

  it('lists Codex history newest-first across date folders and flat rollouts', async () => {
    const home = path.join(root, 'codex-history-home');
    const line = (value: object) => `${JSON.stringify(value)}\n`;
    const rollout = (id: string, prompt: string) =>
      line({ type: 'session_meta', payload: { id, cwd: repo } }) +
      line({
        type: 'response_item',
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: prompt }] },
      });
    writeFile(
      path.join(home, '.codex', 'sessions', '2026', '06', '15', 'rollout-a.jsonl'),
      rollout('codex-date-a', 'Older date rollout'),
      5_000,
    );
    writeFile(
      path.join(home, '.codex', 'sessions', '2026', '06', '16', 'rollout-b.jsonl'),
      rollout('codex-date-b', 'Newer date rollout'),
      2_000,
    );
    writeFile(
      path.join(home, '.codex', 'sessions', 'rollout-flat.jsonl'),
      rollout('codex-flat', 'Flat rollout'),
    );
    writeFile(
      path.join(home, '.codex', 'sessions', '2026', '06', '16', 'rollout-foreign.jsonl'),
      `${JSON.stringify({ type: 'session_meta', payload: { id: 'codex-foreign', cwd: otherRepo } })}\n`,
      1_000,
    );

    const discovery = new HarnessDiscovery({ homeDir: home, env: {} });
    const entries = await discovery.history('codex', repo);
    expect(entries.map((entry) => entry.id)).toEqual([
      'codex-flat',
      'codex-date-b',
      'codex-date-a',
    ]);
    expect(entries.map((entry) => entry.title)).toEqual([
      'Flat rollout',
      'Newer date rollout',
      'Older date rollout',
    ]);
  });

  it('stops reading Codex history once the older date folders are not needed', async () => {
    const home = path.join(root, 'codex-limit-home');
    const line = (value: object) => `${JSON.stringify(value)}\n`;
    const today = codexDayDir(home);
    for (let index = 0; index < 60; index += 1) {
      writeFile(
        path.join(today, `rollout-${String(index).padStart(2, '0')}.jsonl`),
        line({ type: 'session_meta', payload: { id: `codex-limit-${index}`, cwd: repo } }),
      );
    }
    const olderPath = path.join(codexDayDir(home, 1), 'rollout-beyond-limit.jsonl');
    writeFile(
      olderPath,
      line({ type: 'session_meta', payload: { id: 'codex-beyond-limit', cwd: repo } }),
    );

    const discovery = new HarnessDiscovery({ homeDir: home, env: {} });
    const reads = await recordReads(olderPath, async () => {
      const entries = await discovery.history('codex', repo);
      expect(entries).toHaveLength(50);
      expect(entries.some((entry) => entry.id === 'codex-beyond-limit')).toBe(false);
    });
    // The 60 files of today fill the scan limit; the older folder is never opened.
    expect(reads).toEqual(Array.from({ length: 60 }, () => META_BYTES));
  });

  it('looks up a Claude id in its encoded folder without reading other projects', async () => {
    const home = path.join(root, 'claude-fast-home');
    const line = (value: object) => `${JSON.stringify(value)}\n`;
    const projectDir = path.join(home, '.claude', 'projects', encodeClaude(repo));
    writeFile(
      path.join(projectDir, 'claude-target.jsonl'),
      line({ sessionId: 'claude-target', cwd: repo }) +
        line({ type: 'user', message: { role: 'user', content: 'Fix the parser crash' } }),
      1_000,
    );
    const otherPath = path.join(home, '.claude', 'projects', 'other-project', 'other.jsonl');
    writeFile(
      otherPath,
      line({ sessionId: 'claude-other', cwd: repo }) +
        line({ type: 'user', message: { role: 'user', content: 'Other project prompt' } }),
    );

    const discovery = new HarnessDiscovery({ homeDir: home, env: {} });
    const reads = await recordReads(otherPath, async () => {
      await expect(discovery.titleFor('claude', repo, 'claude-target')).resolves.toBe(
        'Fix the parser crash',
      );
    });
    expect(reads).toEqual([META_BYTES]);
    await expect(discovery.context('claude', repo, 'claude-target')).resolves.toBe(
      'User:\nFix the parser crash',
    );
  });

  it('falls back to a non-encoded Claude folder when the conversation is not in encodedDir', async () => {
    const home = path.join(root, 'claude-custom-home');
    const line = (value: object) => `${JSON.stringify(value)}\n`;
    writeFile(
      path.join(home, '.claude', 'projects', 'custom-folder', 'custom.jsonl'),
      line({ sessionId: 'claude-custom', cwd: repo }) +
        line({ type: 'user', message: { role: 'user', content: 'Custom folder prompt' } }),
    );

    const discovery = new HarnessDiscovery({ homeDir: home, env: {} });
    await expect(discovery.titleFor('claude', repo, 'claude-custom')).resolves.toBe(
      'Custom folder prompt',
    );
    await expect(discovery.find('claude', repo, since())).resolves.toMatchObject({
      id: 'claude-custom',
      confidence: 'exact',
      reason: 'unique_after_launch',
      title: 'Custom folder prompt',
    });
  });

  it('reads OpenCode sessions from opencode.db without spawning the CLI', async () => {
    const home = path.join(root, 'opencode-db-home');
    const dbPath = path.join(home, '.local', 'share', 'opencode', 'opencode.db');
    mkdirSync(path.dirname(dbPath), { recursive: true });
    const db = new DatabaseSync(dbPath);
    const now = Date.now();
    try {
      db.exec(`
        CREATE TABLE session_v2 (
          id TEXT PRIMARY KEY,
          parent_id TEXT,
          directory TEXT NOT NULL,
          title TEXT,
          time_created INTEGER NOT NULL,
          time_updated INTEGER NOT NULL,
          time_archived INTEGER
        );
      `);
      const insert = db.prepare(
        `INSERT INTO session_v2 (id, parent_id, directory, title, time_created, time_updated, time_archived)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      insert.run('ses-other', null, otherRepo, 'Other workspace', now, now, null);
      insert.run('ses-child', 'ses-fresh', repo, 'Subagent task', now, now, null);
      insert.run('ses-archived', null, repo, 'Archived task', now, now, now);
      insert.run('ses-old', null, repo, 'Older session', now - 3_600_000, now - 3_600_000, null);
      insert.run(
        'ses-resumed',
        null,
        repo,
        'New session - 2026-12-22T10:00:00Z',
        now - 3_600_000,
        now,
        null,
      );
      insert.run('ses-fresh', null, repo, 'Refactor auth', now - 1_000, now - 500, null);
    } finally {
      db.close();
    }

    const run = vi.fn(async () => {
      throw new Error('opencode CLI must not be spawned when opencode.db is present');
    });
    const discovery = new HarnessDiscovery({ homeDir: home, env: {}, run });

    await expect(discovery.find('opencode', repo, since())).resolves.toMatchObject({
      id: 'ses-fresh',
      confidence: 'exact',
      reason: 'unique_after_launch',
      title: 'Refactor auth',
    });
    await expect(
      discovery.find('opencode', repo, since(), { includeUpdated: true }),
    ).resolves.toMatchObject({
      id: 'ses-resumed',
      confidence: 'heuristic',
      reason: 'continued_latest',
      title: null,
    });
    const history = await discovery.history('opencode', repo);
    expect(history.map((entry) => entry.id)).toEqual(['ses-resumed', 'ses-fresh', 'ses-old']);
    expect(run).not.toHaveBeenCalled();
  });

  it('reads legacy OpenCode session table when session_v2 is absent', async () => {
    const home = path.join(root, 'opencode-legacy-db-home');
    const dbPath = path.join(home, '.local', 'share', 'opencode', 'opencode.db');
    mkdirSync(path.dirname(dbPath), { recursive: true });
    const db = new DatabaseSync(dbPath);
    const now = Date.now();
    try {
      db.exec(`
        CREATE TABLE session (
          id TEXT PRIMARY KEY,
          parent_id TEXT,
          directory TEXT NOT NULL,
          title TEXT,
          time_created INTEGER NOT NULL,
          time_updated INTEGER NOT NULL
        );
      `);
      db.prepare(
        `INSERT INTO session (id, parent_id, directory, title, time_created, time_updated)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run('ses-legacy', null, repo, 'Legacy session', now - 1_000, now);
    } finally {
      db.close();
    }

    const run = vi.fn(async () => '');
    const discovery = new HarnessDiscovery({ homeDir: home, env: {}, run });

    await expect(discovery.find('opencode', repo, since())).resolves.toMatchObject({
      id: 'ses-legacy',
      confidence: 'exact',
      reason: 'unique_after_launch',
      title: 'Legacy session',
    });
    expect(run).not.toHaveBeenCalled();
  });
});

/** The prompt the Ask Agent dialog sends for a commit question. */
function askAgentPrompt(): string {
  return [
    'You are helping with the history of a Git repository in a Nest workspace.',
    '',
    'Intent: answer the question below. Do NOT edit, create, delete or rename any file, and do not run git commands that change state. Reading files and history is fine.',
    '',
    'Rules:',
    '- The history below is read-only; this workspace is not checked out at those commits.',
    '- An answer in the chat is the whole deliverable: no file may be written.',
    '- Hashes are full Git object names; you can read them with git when you need more.',
    '',
    'Commit: 0123456789abcdef0123456789abcdef01234567',
    'Parent: fedcba9876543210fedcba9876543210fedcba98',
    'Subject: Fix the parser crash',
    '',
    'Question:',
    'Why does the parser drop the last line?',
  ].join('\n');
}

describe('conversation titles', () => {
  it('cleans a plain first prompt', () => {
    expect(cleanConversationTitle(undefined)).toBeNull();
    expect(cleanConversationTitle(null)).toBeNull();
    expect(cleanConversationTitle('   \n\t ')).toBeNull();
    expect(cleanConversationTitle('  Fix\nthe   parser  ')).toBe('Fix the parser');
    expect(cleanConversationTitle('Fix\u0000 the\u0007 parser')).toBe('Fix the parser');
  });

  it('extracts the instruction of an Ask Agent prompt', () => {
    const prompt = [
      'You are helping with the history of a Git repository in a Nest workspace.',
      '',
      'Intent: answer the question below. Do NOT edit, create, delete or rename any file.',
      '',
      'Commit: 0123456789abcdef',
      'Parent: fedcba9876543210',
      'Subject: Fix the parser crash',
      '',
      'Question:',
      'Why does the parser drop the last line?',
    ].join('\n');

    expect(cleanConversationTitle(prompt)).toBe('Why does the parser drop the last line?');
  });

  it('ignores the empty instruction placeholder', () => {
    const prompt = [
      'You are helping with a file in a Nest workspace.',
      '',
      'Path: src/parser.ts',
      'Status: modified',
      '',
      'Question:',
      '(none given)',
    ].join('\n');

    expect(cleanConversationTitle(prompt)).toBe('parser.ts');
  });

  it('uses the note body of a review prompt', () => {
    const prompt = [
      'Intent: address the review note below in the current working tree. No commit, checkout, reset or rebase.',
      '',
      'Review comment — src/parser.ts:12-14 (new)',
      '',
      'This drops the last line.',
    ].join('\n');

    expect(cleanConversationTitle(prompt)).toBe('This drops the last line.');
  });

  it('falls back to the file and range of a review note without a body', () => {
    expect(cleanConversationTitle('Review comment — src/parser.ts:12-14 (new)')).toBe(
      'Review parser.ts:12-14',
    );
  });

  it('uses the subject of a commit prompt without a file', () => {
    const prompt = [
      'You are helping with the history of a Git repository in a Nest workspace.',
      '',
      'Intent: carry out the task below in the current working tree.',
      '',
      'Commit: 0123456789abcdef',
      'Parent: fedcba9876543210',
      'Subject: Fix the parser crash',
      '',
      'Task:',
      '(none given)',
    ].join('\n');

    expect(cleanConversationTitle(prompt)).toBe('Fix the parser crash');
  });

  it('truncates a long title on a code point', () => {
    const title = cleanConversationTitle('a'.repeat(80));
    expect(title).toHaveLength(60);
    expect(title?.endsWith('…')).toBe(true);
  });

  it('keeps a plain prompt that happens to contain a Task marker', () => {
    // Only a prompt Nest composed may be dissected; a user's own wording must
    // survive even when it contains a word the Ask Agent dialog also uses.
    expect(cleanConversationTitle('Implement Task: sidebar')).toBe('Implement Task: sidebar');
    expect(cleanConversationTitle('Question: why is the cache sticky?')).toBe(
      'Question: why is the cache sticky?',
    );
  });
});
