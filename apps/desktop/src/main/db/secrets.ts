import { Buffer } from 'node:buffer';
import { safeStorage } from 'electron';
import { NestError } from '@nest/core';

const BLOB_PREFIX = 'v1:';
const UNAVAILABLE_MESSAGE =
  'Saving a database password needs OS encryption, which is unavailable on this machine.';

export interface SecretBox {
  isAvailable(): boolean;
  /** Returns an opaque `v1:<base64>` blob. */
  encrypt(plain: string): string;
  /** Accepts only a `v1:` blob produced by encrypt; throws NestError('db_secret_unavailable', ...) otherwise. */
  decrypt(blob: string): string;
}

export function createSecretBox(): SecretBox {
  return {
    isAvailable: () => safeStorage.isEncryptionAvailable(),
    encrypt(plain: string): string {
      if (!safeStorage.isEncryptionAvailable()) {
        throw new NestError('db_secret_unavailable', UNAVAILABLE_MESSAGE);
      }
      return `${BLOB_PREFIX}${safeStorage.encryptString(plain).toString('base64')}`;
    },
    decrypt(blob: string): string {
      if (!blob.startsWith(BLOB_PREFIX)) {
        throw new NestError('db_secret_unavailable', 'The stored database password is not valid.');
      }
      try {
        return safeStorage.decryptString(Buffer.from(blob.slice(BLOB_PREFIX.length), 'base64'));
      } catch {
        throw new NestError(
          'db_secret_unavailable',
          'The stored database password could not be decrypted.',
        );
      }
    },
  };
}
