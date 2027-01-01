import type { MetaPreview } from '../db/schemas.js';

export type CatalogPreview = (items: MetaPreview[]) => Promise<void>;

// Two full snapshots at most. Only the completed page is a cacheable resource.
// A truncated response must never turn a provisional page into a final page.
export async function readCatalogStream<T>(
  response: { body: ReadableStream<Uint8Array> | null },
  validate: (data: unknown) => T,
  preview: (items: T) => Promise<void>
): Promise<T> {
  if (!response.body) throw new Error('Empty catalog stream');
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let buffer = '';
  let received = 0;
  let provisional = false;
  let final: { items: T } | undefined;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        if (!final || (buffer + decoder.decode()).trim())
          throw new Error('Incomplete catalog stream');
        return final.items;
      }
      received += value.byteLength;
      if (received > 16 * 1024 * 1024)
        throw new Error('Catalog stream too large');
      buffer += decoder.decode(value, { stream: true });
      let end: number;
      while ((end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, end).trim();
        buffer = buffer.slice(end + 1);
        if (!line) continue;
        if (final) throw new Error('Data after final catalog page');
        const frame = JSON.parse(line);
        if (typeof frame?.done !== 'boolean' || !Array.isArray(frame.metas)) {
          throw new Error('Invalid catalog snapshot');
        }
        if (frame.done) {
          final = { items: validate(frame) };
          continue;
        }
        if (provisional) throw new Error('Unexpected extra catalog preview');
        provisional = true;
        await preview(validate(frame));
      }
    }
  } catch (error) {
    void reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
}
