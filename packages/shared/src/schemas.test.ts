import { describe, expect, it } from 'vitest';
import {
  AppSettingsPatchSchema,
  AppSettingsSchema,
  DEFAULT_LOGGING_SETTINGS,
  DEFAULT_STATUS_PALETTE,
  DEFAULT_TERMINAL_PREFERENCES,
  LoggingSettingsSchema,
} from './schemas.js';

describe('logging settings schema', () => {
  it('fills the logging defaults for a row without the section', () => {
    const row = AppSettingsSchema.parse({
      disabledHarnesses: [],
      customCommand: '',
      terminal: DEFAULT_TERMINAL_PREFERENCES,
      statusPalette: DEFAULT_STATUS_PALETTE,
    });
    delete (row as Partial<typeof row>).logging;

    expect(AppSettingsSchema.parse(row).logging).toEqual(DEFAULT_LOGGING_SETTINGS);
  });

  it('accepts a whole logging patch and rejects out-of-range file settings', () => {
    const parsed = AppSettingsPatchSchema.parse({
      logging: {
        enabled: true,
        directory: 'logs',
        maxFileSizeMb: 1,
        maxFiles: 50,
        verbose: true,
      },
    });
    expect(parsed.logging).toEqual({
      enabled: true,
      directory: 'logs',
      maxFileSizeMb: 1,
      maxFiles: 50,
      verbose: true,
    });

    for (const invalid of [
      { maxFileSizeMb: 0 },
      { maxFileSizeMb: 501 },
      { maxFiles: 0 },
      { maxFiles: 51 },
      { maxFileSizeMb: 1.5 },
    ]) {
      expect(
        AppSettingsPatchSchema.safeParse({ logging: { ...DEFAULT_LOGGING_SETTINGS, ...invalid } })
          .success,
      ).toBe(false);
      expect(
        LoggingSettingsSchema.safeParse({ ...DEFAULT_LOGGING_SETTINGS, ...invalid }).success,
      ).toBe(false);
    }
  });

  it('keeps logging off in the defaults', () => {
    expect(DEFAULT_LOGGING_SETTINGS.enabled).toBe(false);
  });
});
