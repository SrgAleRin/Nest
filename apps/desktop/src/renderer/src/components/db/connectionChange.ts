import type { DbConnection } from '@nest/shared';

/** True when a saved connection points at a different server endpoint or dialect. */
export function connectionEndpointChanged(before: DbConnection, after: DbConnection): boolean {
  return (
    before.kind !== after.kind ||
    before.host !== after.host ||
    before.port !== after.port ||
    before.username !== after.username ||
    before.ssl !== after.ssl ||
    before.allowSelfSigned !== after.allowSelfSigned
  );
}
