import { safeStorage } from 'electron';
import type { KeyProtector } from './local-key-store';

export class SafeStorageKeyProtector implements KeyProtector {
  async ensureAvailable(): Promise<void> {
    if (!(await safeStorage.isAsyncEncryptionAvailable())) {
      throw new Error('Operating-system encryption is unavailable');
    }

    if (
      process.platform === 'linux' &&
      ['basic_text', 'unknown'].includes(
        safeStorage.getSelectedStorageBackend(),
      )
    ) {
      throw new Error('A secure Linux secret-storage provider is unavailable');
    }
  }

  encrypt(plainText: string): Promise<Buffer> {
    return safeStorage.encryptStringAsync(plainText);
  }

  async decrypt(
    encrypted: Buffer,
  ): Promise<{ plainText: string; shouldReEncrypt: boolean }> {
    const result = await safeStorage.decryptStringAsync(encrypted);
    return {
      plainText: result.result,
      shouldReEncrypt: result.shouldReEncrypt,
    };
  }
}
