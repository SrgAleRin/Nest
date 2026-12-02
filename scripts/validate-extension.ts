import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validatePackageDirectory } from '../packages/core/src/services/extensions.js';

/**
 * Standalone extension package validator.
 *
 * Runs the same checks the app runs on install — manifest schema, engine range,
 * path safety, size limits, contribution ids — and prints a summary. It never
 * executes anything from the package: a sandbox bundle is read as text only.
 * Exit code 0 means the package would install; 1 means it would be refused.
 */

const ROOT_DIR = fileURLToPath(new URL('..', import.meta.url));

function fail(message: string): never {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

function currentNestVersion(): string {
  try {
    const raw = JSON.parse(readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8')) as {
      version?: unknown;
    };
    if (typeof raw.version === 'string' && raw.version.length > 0) return raw.version;
  } catch {
    // Fall through to the explicit message below.
  }
  return fail('Cannot read the Nest version from package.json');
}

const target = process.argv[2];
if (!target) fail('Usage: pnpm validate:extension <package-directory>');

try {
  const { manifest, themes, files } = await validatePackageDirectory(path.resolve(target), {
    currentVersion: currentNestVersion(),
    requireEngineMatch: true,
  });

  const lines = [
    `Package: ${manifest.id}`,
    `Name: ${manifest.name}`,
    `Version: ${manifest.version}`,
    `Execution: ${manifest.execution}`,
  ];

  if (manifest.execution === 'sandbox') {
    lines.push(`Plugin API: ${manifest.pluginApi}`);
    lines.push(`Main: ${manifest.main}`);
    lines.push(`Capabilities: ${describeCapabilities(manifest.capabilities)}`);

    const { contributes } = manifest;
    lines.push(`Panels: ${describeIds((contributes.panels ?? []).map((panel) => panel.id))}`);
    lines.push(`Commands: ${describeIds((contributes.commands ?? []).map((item) => item.id))}`);
    lines.push(
      `Status bar items: ${describeIds(
        (contributes.statusBarItems ?? []).map((item) => item.id),
      )}`,
    );
    lines.push(
      `Settings: ${describeIds((contributes.settings ?? []).map((setting) => setting.key))}`,
    );
  }

  lines.push(`Themes: ${describeIds(themes.map((theme) => theme.fullId))}`);
  lines.push(`Files: ${files.size}`);

  process.stdout.write(`${lines.join('\n')}\n`);
} catch (error) {
  process.stderr.write(`Invalid extension package: ${errorMessage(error)}\n`);
  process.exitCode = 1;
}

function describeCapabilities(capabilities: readonly { kind: string; hosts?: string[] }[]): string {
  if (capabilities.length === 0) return 'none';
  return capabilities
    .map((capability) =>
      capability.hosts && capability.hosts.length > 0
        ? `${capability.kind} (${capability.hosts.join(', ')})`
        : capability.kind,
    )
    .join(', ');
}

function describeIds(ids: readonly string[]): string {
  return ids.length === 0 ? 'none' : ids.join(', ');
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
