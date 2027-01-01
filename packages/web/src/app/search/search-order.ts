import type { BaseItemDto } from '@/lib/jellyfin/types';

export type SearchGroup =
  | 'titles'
  | 'movies'
  | 'shows'
  | 'collections'
  | 'episodes'
  | 'people'
  | 'channels';

export interface SearchRow {
  group: SearchGroup;
  items: BaseItemDto[];
  loading?: boolean;
  landscape?: boolean;
}

/**
 * After navigation, every drawn row and card keeps its slot. A late provider
 * can replace a top hit or even push it beyond the response limit, so retain
 * the actual cards, not just a sort order over the latest response.
 */
export function appendResults(
  pinned: SearchRow[],
  ranked: SearchRow[],
  limit: number
): SearchRow[] {
  const result = pinned.slice();
  let changed = false;
  for (const row of ranked) {
    if (!row.items.length) continue;
    const fresh = new Map(row.items.map((item) => [item.Id, item]));
    let count = 0;
    let last = -1;
    for (const [index, section] of result.entries()) {
      if (section.group !== row.group) continue;
      last = index;
      count += section.items.length;
      const items = section.items.map((item) => {
        const update = fresh.get(item.Id);
        fresh.delete(item.Id);
        // Keep the title and artwork stable while watch state can still change.
        return update && update.UserData !== item.UserData
          ? { ...item, UserData: update.UserData }
          : item;
      });
      if (items.some((item, i) => item !== section.items[i])) {
        result[index] = { ...section, items };
        changed = true;
      }
    }
    const extra = Array.from(fresh.values()).slice(
      0,
      Math.max(0, limit - count)
    );
    if (!extra.length) continue;
    changed = true;
    // Growing a grid vertically would move a row already below it. Continue
    // the grid at the bottom instead. A horizontal row can always grow right.
    if (last < 0 || (row.group === 'titles' && last < result.length - 1))
      result.push({ ...row, items: extra });
    else
      result[last] = {
        ...result[last],
        items: [...result[last].items, ...extra],
      };
  }
  return changed ? result : pinned;
}
