import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { HarnessDiscovery, samePath } from '../src/harness/discovery.js';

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

describe('harness session discovery', () => {
  it('treats equivalent cwd spellings as the same path', () => {
    expect(samePath(repo, repo + path.sep)).toBe(true);
    if (process.platform === 'win32') {
      expect(samePath(repo, repo.toUpperCase())).toBe(true);
    }
  });

  it('finds the newest Codex rollout for the workspace', async () => {
    const home = path.join(root, 'codex-home');
    const directory = path.join(home, '.codex', 'sessions', '2026', '01', '02');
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
});
