import type { BaseItemDtoQueryResult } from './types';

export type SearchSnapshot = BaseItemDtoQueryResult & { Done?: boolean };

export const SEARCH_STREAM = 'application/x-ndjson';

/** Older servers answer this same GET with one ordinary Jellyfin JSON page. */
export async function readSearch(
  response: Response,
  update: (page: SearchSnapshot) => void
): Promise<SearchSnapshot> {
  const format = response.headers.get('Content-Type')?.split(';')[0].trim();
  if (format?.toLowerCase() !== SEARCH_STREAM) return response.json();
  if (!response.body) throw new Error('Empty search response');

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let remainder = '';
  let final: SearchSnapshot | undefined;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      const lines = (
        remainder + decoder.decode(value, { stream: !done })
      ).split('\n');
      remainder = done ? '' : lines.pop()!;
      for (const line of lines) {
        if (!line.trim()) continue;
        const page: SearchSnapshot = JSON.parse(line);
        if (!Array.isArray(page?.Items) || typeof page.Done !== 'boolean')
          throw new Error('Invalid search snapshot');
        if (final) throw new Error('Unexpected snapshot after final result');
        if (page.Done) final = page;
        else if (page.Items.length) update(page);
      }
      // A complete response needs both the final marker and a clean EOF.
      // Cancelling on the marker can reset a still-open server connection.
      if (done) {
        if (!final) throw new Error('Incomplete search response');
        return final;
      }
    }
  } catch (error) {
    void reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
}
