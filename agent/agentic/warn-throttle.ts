/**
 * F-456 (the member's warn spam, 7 Dec 2026): says whether a line is to be warned now. The same key is warned once per `everyMs`; a key that is new, or one whose hour is over, is; a clock that was
 * set back never keeps a key quiet for the skew. The memory is bounded: above 500 keys the ones whose time is over (or ahead of the clock) are dropped, and above 1000 the oldest, so a PC with
 * thousands of chats that fail differently never grows it without limit.
 */
export interface WarnThrottle {
  (key: string): boolean
  size(): number
}

export function createWarnThrottle(everyMs: number, now: () => number = Date.now): WarnThrottle {
  const warned = new Map<string, number>()
  const throttle = (key: string): boolean => {
    const t = now()
    const at = warned.get(key)
    if (at !== undefined && t - at < everyMs && t >= at) return false
    warned.set(key, t)
    if (warned.size > 500) {
      for (const [k, v] of warned) if (t - v >= everyMs || t < v) warned.delete(k)
      while (warned.size > 1000) warned.delete(warned.keys().next().value as string)
    }
    return true
  }
  throttle.size = () => warned.size
  return throttle
}
