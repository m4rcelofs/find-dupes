/**
 * Per-file memo shared by every strategy that analyzes the same file during a scan.
 *
 * Several strategies need the same expensive tool output (ffprobe JSON, the keyframe pass,
 * the full Chromaprint fingerprint). The scanner creates one context per file and passes it
 * to each strategy, so a file is probed and decoded once no matter how many strategies use it.
 * Rejections are memoized too: a corrupt file fails once, not once per strategy.
 */
export type MediaContext = {
  memo: <T>(key: string, fn: () => Promise<T>) => Promise<T>;
};

export const createMediaContext = (): MediaContext => {
  const cache = new Map<string, Promise<unknown>>();
  return {
    memo: <T>(key: string, fn: () => Promise<T>): Promise<T> => {
      let p = cache.get(key) as Promise<T> | undefined;
      if (!p) {
        p = fn();
        cache.set(key, p);
      }
      return p;
    },
  };
};

/** Memoize through `ctx` when there is one; otherwise just run `fn`. */
export const memo = <T>(ctx: MediaContext | undefined, key: string, fn: () => Promise<T>): Promise<T> =>
  ctx ? ctx.memo(key, fn) : fn();
