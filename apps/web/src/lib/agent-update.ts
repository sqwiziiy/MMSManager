type Version = { core: bigint[]; pre: string[] | null }

function parseVersion(value: string): Version | null {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(value)
  if (!match || value.length > 64) return null
  const pre = match[4]?.split('.') ?? null
  if (pre?.some((part) => /^0\d+$/.test(part))) return null
  return { core: [BigInt(match[1]!), BigInt(match[2]!), BigInt(match[3]!)], pre }
}

/** Build metadata does not make an older or equal version a safer upgrade. */
export function compareAgentVersions(installed: string, candidate: string): -1 | 0 | 1 | null {
  const a = parseVersion(installed), b = parseVersion(candidate)
  if (!a || !b) return null
  for (const [i, x] of a.core.entries()) {
    const y = b.core[i]!
    if (x !== y) return x < y ? -1 : 1
  }
  if (!a.pre || !b.pre) return a.pre === b.pre ? 0 : a.pre ? -1 : 1
  for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i++) {
    const x = a.pre[i], y = b.pre[i]
    if (x === y) continue
    if (x === undefined || y === undefined) return x === undefined ? -1 : 1
    const xn = /^\d+$/.test(x), yn = /^\d+$/.test(y)
    if (xn && yn) return BigInt(x) < BigInt(y) ? -1 : 1
    if (xn !== yn) return xn ? -1 : 1
    return x < y ? -1 : 1
  }
  return 0
}

export function releaseArchitecture(value: string) {
  if (value === 'x64' || value === 'x86_64') return 'x86_64'
  if (value === 'arm64' || value === 'aarch64') return 'aarch64'
  return null
}
