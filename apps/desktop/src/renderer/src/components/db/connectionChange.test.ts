import { describe, expect, it } from 'vitest';
import type { DbConnection } from '@nest/shared';
import { connectionEndpointChanged } from './connectionChange';

function connection(overrides: Partial<DbConnection> = {}): DbConnection {
  return {
    id: 'conn-1',
    name: 'Local',
    kind: 'postgres',
    host: 'localhost',
    port: 5432,
    username: 'postgres',
    defaultDatabase: 'postgres',
    ssl: false,
    allowSelfSigned: false,
    readOnly: false,
    hasSecret: false,
    createdAt: '2024-01-01T00:00:00.000Z',
    updatedAt: '2024-01-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('connectionEndpointChanged', () => {
  it('is false when the two connections are identical', () => {
    expect(connectionEndpointChanged(connection(), connection())).toBe(false);
  });

  it('is true when the dialect changes', () => {
    expect(connectionEndpointChanged(connection(), connection({ kind: 'mysql' }))).toBe(true);
  });

  it('is true when the host changes', () => {
    expect(connectionEndpointChanged(connection(), connection({ host: 'db.internal' }))).toBe(true);
  });

  it('is true when the port changes', () => {
    expect(connectionEndpointChanged(connection(), connection({ port: 5433 }))).toBe(true);
  });

  it('is true when the username changes', () => {
    expect(connectionEndpointChanged(connection(), connection({ username: 'readonly' }))).toBe(
      true,
    );
  });

  it('is true when ssl changes', () => {
    expect(connectionEndpointChanged(connection(), connection({ ssl: true }))).toBe(true);
  });

  it('is true when allowSelfSigned changes', () => {
    expect(connectionEndpointChanged(connection(), connection({ allowSelfSigned: true }))).toBe(
      true,
    );
  });

  it('is false when only name, defaultDatabase, readOnly or updatedAt differ', () => {
    expect(connectionEndpointChanged(connection(), connection({ name: 'Renamed' }))).toBe(false);
    expect(connectionEndpointChanged(connection(), connection({ defaultDatabase: null }))).toBe(
      false,
    );
    expect(connectionEndpointChanged(connection(), connection({ readOnly: true }))).toBe(false);
    expect(
      connectionEndpointChanged(
        connection(),
        connection({ updatedAt: '2025-06-01T12:00:00.000Z' }),
      ),
    ).toBe(false);
  });
});
