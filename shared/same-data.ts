// Agent 5, 6 Dec 2026 (Shubham: "now the sidebar also keeps glitching"): whether two pieces of what the hub sent say the same thing. Plain JSON: objects by their keys (in any order), arrays by their order.
export function sameData(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false
  if (Array.isArray(a) !== Array.isArray(b)) return false
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => sameData(x, b[i]))
  const ra = a as Record<string, unknown>, rb = b as Record<string, unknown>
  const ka = Object.keys(ra)
  return ka.length === Object.keys(rb).length && ka.every(k => k in rb && sameData(ra[k], rb[k]))
}
