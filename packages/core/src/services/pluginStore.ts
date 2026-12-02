import {
  ExtensionIdSchema,
  PLUGIN_MAX_STORAGE_BYTES,
  PLUGIN_MAX_STORAGE_KEYS,
  PLUGIN_MAX_STORAGE_VALUE_BYTES,
  PluginStorageKeySchema,
  nowIso,
  type PluginSettingDefinition,
  type PluginSettingValues,
} from '@nest/shared';
import type { Db } from '../db/database.js';
import { NestError } from '../errors.js';

/**
 * Per-profile storage and settings for sandboxed plugins.
 *
 * Both tables are keyed by extension id, so one plugin can never read another
 * plugin's rows, and `ON DELETE CASCADE` removes them with the extension. The
 * limits live here rather than in the sandbox: a plugin runs untrusted code, so
 * the host decides what fits. Storage values are opaque JSON; settings values
 * are checked against the definitions the manifest declares.
 */

interface StorageRow {
  key: string;
  value: string;
}

interface SettingRow {
  key: string;
  value: string;
}

export class PluginStoreService {
  constructor(private readonly db: Db) {}

  /** The stored value, or null when the key is absent or its JSON is broken. */
  getStorage(extensionId: string, key: string): unknown | null {
    this.assertExtensionId(extensionId);
    this.assertStorageKey(key);

    const row = this.db
      .prepare('SELECT value FROM plugin_storage WHERE extension_id = ? AND key = ?')
      .get(extensionId, key) as { value: string } | undefined;
    if (!row) return null;

    try {
      return JSON.parse(row.value) as unknown;
    } catch {
      return null;
    }
  }

  /** Writes one JSON value, enforcing the per-value, per-key and total quotas. */
  setStorage(extensionId: string, key: string, value: unknown): void {
    this.assertExtensionId(extensionId);
    this.assertStorageKey(key);

    const serialized = serializeValue(value);
    const bytes = Buffer.byteLength(serialized, 'utf8');
    if (bytes > PLUGIN_MAX_STORAGE_VALUE_BYTES) {
      throw new NestError(
        'plugin_storage_quota',
        `Storage value takes ${bytes} bytes, at most ${PLUGIN_MAX_STORAGE_VALUE_BYTES} allowed`,
      );
    }

    const rows = this.db
      .prepare('SELECT key, value FROM plugin_storage WHERE extension_id = ?')
      .all(extensionId) as unknown as StorageRow[];
    const replaced = rows.find((row) => row.key === key);
    if (!replaced && rows.length >= PLUGIN_MAX_STORAGE_KEYS) {
      throw new NestError(
        'plugin_storage_quota',
        `Storage already holds ${rows.length} keys, at most ${PLUGIN_MAX_STORAGE_KEYS} allowed`,
      );
    }

    let totalBytes = bytes;
    for (const row of rows) {
      if (row.key === key) continue;
      totalBytes += Buffer.byteLength(row.value, 'utf8');
    }
    if (totalBytes > PLUGIN_MAX_STORAGE_BYTES) {
      throw new NestError(
        'plugin_storage_quota',
        `Storage would take ${totalBytes} bytes, at most ${PLUGIN_MAX_STORAGE_BYTES} allowed`,
      );
    }

    this.db
      .prepare(
        `INSERT INTO plugin_storage (extension_id, key, value, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(extension_id, key) DO UPDATE SET
           value = excluded.value,
           updated_at = excluded.updated_at`,
      )
      .run(extensionId, key, serialized, nowIso());
  }

  deleteStorage(extensionId: string, key: string): void {
    this.assertExtensionId(extensionId);
    this.assertStorageKey(key);
    this.db
      .prepare('DELETE FROM plugin_storage WHERE extension_id = ? AND key = ?')
      .run(extensionId, key);
  }

  /**
   * Current values: the manifest defaults with every stored value that still
   * matches its definition on top. An unknown or invalid stored value falls
   * back to the default instead of reaching the plugin.
   */
  getSettings(
    extensionId: string,
    definitions: readonly PluginSettingDefinition[],
  ): PluginSettingValues {
    this.assertExtensionId(extensionId);

    const values: PluginSettingValues = {};
    for (const definition of definitions) values[definition.key] = definition.default;

    const rows = this.db
      .prepare('SELECT key, value FROM plugin_settings WHERE extension_id = ?')
      .all(extensionId) as unknown as SettingRow[];
    const byKey = new Map(definitions.map((definition) => [definition.key, definition]));

    for (const row of rows) {
      const definition = byKey.get(row.key);
      if (!definition) continue;

      let parsed: unknown;
      try {
        parsed = JSON.parse(row.value) as unknown;
      } catch {
        continue;
      }
      if (isValidSettingValue(definition, parsed)) values[row.key] = parsed;
    }

    return values;
  }

  /** Validates the whole patch before writing any of it, then returns the result. */
  updateSettings(
    extensionId: string,
    definitions: readonly PluginSettingDefinition[],
    patch: PluginSettingValues,
  ): PluginSettingValues {
    this.assertExtensionId(extensionId);

    const byKey = new Map(definitions.map((definition) => [definition.key, definition]));
    const entries: Array<[string, string | number | boolean]> = [];

    for (const [key, value] of Object.entries(patch)) {
      const definition = byKey.get(key);
      if (!definition) {
        throw new NestError('invalid_plugin_settings', `Unknown setting: ${key}`);
      }
      if (!isValidSettingValue(definition, value)) {
        throw new NestError('invalid_plugin_settings', `Invalid value for setting ${key}`);
      }
      entries.push([key, value]);
    }

    const statement = this.db.prepare(
      `INSERT INTO plugin_settings (extension_id, key, value, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(extension_id, key) DO UPDATE SET
         value = excluded.value,
         updated_at = excluded.updated_at`,
    );
    const now = nowIso();
    for (const [key, value] of entries) {
      statement.run(extensionId, key, JSON.stringify(value), now);
    }

    return this.getSettings(extensionId, definitions);
  }

  private assertExtensionId(extensionId: string): void {
    if (!ExtensionIdSchema.safeParse(extensionId).success) {
      throw new NestError('invalid_extension_id', `Invalid extension id: ${extensionId}`);
    }
  }

  private assertStorageKey(key: string): void {
    if (!PluginStorageKeySchema.safeParse(key).success) {
      throw new NestError('invalid_plugin_storage', `Invalid storage key: ${key}`);
    }
  }
}

/** JSON text for a stored value; anything JSON cannot express is rejected. */
function serializeValue(value: unknown): string {
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(value);
  } catch {
    throw new NestError('invalid_plugin_storage', 'Storage value must be JSON-serializable');
  }
  if (serialized === undefined) {
    throw new NestError('invalid_plugin_storage', 'Storage value must be JSON-serializable');
  }
  return serialized;
}

function isWithinRange(value: number, minimum?: number, maximum?: number): boolean {
  if (minimum !== undefined && value < minimum) return false;
  if (maximum !== undefined && value > maximum) return false;
  return true;
}

/** Type, range and length checks for one setting value. */
function isValidSettingValue(
  definition: PluginSettingDefinition,
  value: unknown,
): value is string | number | boolean {
  switch (definition.type) {
    case 'string':
      return (
        typeof value === 'string' &&
        (definition.maxLength === undefined || value.length <= definition.maxLength)
      );
    case 'integer':
      return (
        typeof value === 'number' &&
        Number.isInteger(value) &&
        isWithinRange(value, definition.minimum, definition.maximum)
      );
    case 'number':
      return (
        typeof value === 'number' &&
        Number.isFinite(value) &&
        isWithinRange(value, definition.minimum, definition.maximum)
      );
    case 'boolean':
      return typeof value === 'boolean';
    default:
      return false;
  }
}
