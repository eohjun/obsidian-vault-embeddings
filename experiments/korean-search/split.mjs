import { setImmediate as yieldTurn } from 'node:timers/promises';

export const maxBytes = 2048;

// Retain blank-line separators for exact reconstruction. Hard cuts are between code points.
export async function split(text) {
  const parts = [];
  let start = 0, end = 0, bytes = 0, work = 0, yields = 0;
  function flush() {
    if (end > start) parts.push(text.slice(start, end));
    start = end;
    bytes = 0;
  }
  for (const char of text) {
    const width = Buffer.byteLength(char);
    if (bytes + width > maxBytes) flush();
    end += char.length;
    bytes += width;
    if (char === '\n' && (text[end - 2] === '\n' ||
        (text[end - 2] === '\r' && text[end - 3] === '\n'))) flush();
    work += width;
    if (work >= 32 * 1024) {
      await yieldTurn();
      yields++;
      work = 0;
    }
  }
  flush();
  return {parts, yields};
}
