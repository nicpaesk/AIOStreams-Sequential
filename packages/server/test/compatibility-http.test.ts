import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MediaSourceRecord, PlaybackMemo } from '@aiostreams/core';
import {
  isRepairMediaRead,
  rememberSelection,
  selectionFor,
} from '../src/routes/jellyfin/compatibility/sources';

describe('compatibility media access', () => {
  afterEach(() => {
    vi.useRealTimers();
  });
  const media = '/Videos/Compatibility/' + 'e'.repeat(64);
  it('accepts only playlist and segment reads without a Jellyfin token', () => {
    for (const method of ['GET', 'HEAD']) {
      expect(isRepairMediaRead(method, media + '/index.m3u8')).toBe(true);
      expect(isRepairMediaRead(method, media + '/0.ts')).toBe(true);
      expect(isRepairMediaRead(method, media + '/1200.ts')).toBe(true);
      for (const path of [
        media,
        media + '/foo.ts',
        media + '/000.ts',
        media + '/../index.m3u8',
        media + '/index.m3u8/other',
        '/Items/source/Compatibility',
        media.slice(0, -1) + '/0.ts',
      ])
        expect(isRepairMediaRead(method, path)).toBe(false);
    }
    for (const method of ['POST', 'PUT', 'DELETE', undefined])
      expect(isRepairMediaRead(method, media + '/0.ts')).toBe(false);
  });
  it('pins the exact selection per play, scopes it and expires it', () => {
    vi.useFakeTimers();
    const source = { msid: 'sample1', url: 'first' } as MediaSourceRecord;
    const memo = { psid: 'psid', sources: [source] } as PlaybackMemo;
    const first = rememberSelection('owner', 'profile', 'movie', memo, source);
    source.url = 'second';
    const second = rememberSelection('owner', 'profile', 'movie', memo, source);
    const resolve = (key: string) =>
      selectionFor('owner', 'profile', 'movie', 'sample1', key);
    expect(resolve(first)?.source.url).toBe('first');
    expect(resolve(second)?.source.url).toBe('second');
    expect(resolve('unknown')).toBeUndefined();
    expect(
      selectionFor('other', 'profile', 'movie', 'sample1', first)
    ).toBeUndefined();
    expect(
      selectionFor('owner', 'other', 'movie', 'sample1', first)
    ).toBeUndefined();
    expect(
      selectionFor('owner', 'profile', 'other', 'sample1', first)
    ).toBeUndefined();
    expect(
      selectionFor('owner', 'profile', 'movie', 'other', first)
    ).toBeUndefined();
    const watching = resolve(second)!;
    vi.advanceTimersByTime(3 * 60 * 60 * 1000);
    watching.renew();
    vi.advanceTimersByTime(2 * 60 * 60 * 1000);
    expect(resolve(first)).toBeUndefined();
    expect(resolve(second)?.source.url).toBe('second');
    vi.advanceTimersByTime(2 * 60 * 60 * 1000);
    watching.renew();
    expect(resolve(second)).toBeUndefined();
  });
});
