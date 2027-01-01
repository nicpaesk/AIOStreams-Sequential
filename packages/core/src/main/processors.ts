import type { UserData } from '../db/schemas.js';
import Proxifier from '../streams/proxifier.js';
import StreamLimiter from '../streams/limiter.js';
import {
  StreamFetcher,
  StreamFilterer,
  StreamSorter,
  StreamDeduplicator,
  StreamPrecomputer,
} from '../streams/index.js';

/** Processors retain their configuration and per-request timing state. */
export function streamProcessors(userData: UserData) {
  const filterer = new StreamFilterer(userData);
  const precomputer = new StreamPrecomputer(userData);
  return {
    filterer,
    precomputer,
    proxifier: new Proxifier(userData),
    limiter: new StreamLimiter(userData),
    fetcher: new StreamFetcher(userData, filterer, precomputer),
    deduplicator: new StreamDeduplicator(userData),
    sorter: new StreamSorter(userData),
    streamContext: null,
  };
}
