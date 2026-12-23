import { createHash } from 'node:crypto';
import type { ClipboardContent } from './clipboard-types';

export const isEmptyClipboardContent = (content: ClipboardContent): boolean =>
  content.type === 'text'
    ? content.content.length === 0
    : content.content.byteLength === 0;

export const hashClipboardContent = (content: ClipboardContent): string => {
  const hash = createHash('sha256').update(content.type).update('\0');

  if (content.type === 'text') {
    hash.update(content.content, 'utf8');
  } else {
    hash.update(content.content);
  }

  return hash.digest('hex');
};
