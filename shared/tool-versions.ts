/**
 * F-467 (Shubham, 8 Dec 2026: "Codex and Claude should be an internal dependency for each application that is being installed."), slice S1: the app's OWN pinned copy of
 * the Codex CLI. This file is the manifest: which version, where it is fetched from, and what the unpacked program must look like. It ships WITH THE BUILD, so an Update
 * brings a new manifest and nothing else; nothing is downloaded by an Update (an owner presses Install on the Dependencies page, or runs agent/scripts/install-codex.ts).
 *
 * - The program is fetched at install time from the public npm registry (the platform package of @openai/codex: Apache-2.0 in its package metadata, no install
 *   scripts, no dependencies) and checked against the registry's own sha512 integrity pinned here. It is NOT kept in our repo (about 0.5 GB per version).
 * - What is checked after unpacking: the program's size and sha256 (pinned here) and `--version` (must say the pinned version).
 * - Claude Code is not here: it is proprietary (never mirrored) and plain chats keep using the PC's own copy (the Codex-in-Claude bridge keeps its own, codex-claude/claude-binary.ts).
 */

export type PinnedTool = 'codex'

/** The route of the Install button (agent/tools/routes.ts): POST /agent-api/pc-tools/codex/install on the PC the page is open on. */
export const PC_TOOLS_PREFIX = '/pc-tools'

export interface PlatformPin {
  /** The package file: https on an allowed host, a .tgz. */
  url: string
  /** The registry's own sha512 of that file, as npm writes it ("sha512-" and base64). */
  integrity: string
  /** The largest download that is accepted (bytes). */
  maxBytes: number
  /** The package unpacked, in bytes (the free space the install needs, about). */
  unpackedBytes: number
  /** The program inside the unpacked package (forward slashes, no leading slash, no "..") and what it must be. */
  exePath: string
  exeSize: number
  exeSha256: string
}

export interface ToolPin {
  tool: PinnedTool
  version: string
  /** Per system ("win32-x64", "linux-x64"). */
  platforms: Readonly<Record<string, PlatformPin>>
}

/** The hosts a pinned package may come from. */
export const PIN_HOSTS: readonly string[] = Object.freeze(['registry.npmjs.org'])

/** The key into ToolPin.platforms for this PC's system, or null when no pinned copy exists for it. */
export function platformKey(platform: string, arch: string): string | null {
  if (arch !== 'x64') return null
  if (platform === 'win32') return 'win32-x64'
  if (platform === 'linux') return 'linux-x64'
  return null
}

/** Codex 0.174.0 (8 Dec 2026, Lead: the newest, already on the Z800 and V4). It is a version the app is proved with: agent/codex/versions.ts and the bridge's list name it (wt/codex-versions, Agent 18),
 *  and a test keeps the pin inside them. Read from the registry's own packages (Apache-2.0, no install scripts, no dependencies): the package checksums are the registry's, the program's size and sha256 were
 *  computed from the downloaded packages. To change the pin: read the two platform packages again (sha512, the program's path, size, sha256) and the version in both lists. */
export const CODEX_PIN: ToolPin = Object.freeze({
  tool: 'codex' as const,
  version: '0.174.0',
  platforms: Object.freeze({
    'win32-x64': Object.freeze({
      url: 'https://registry.npmjs.org/@openai/codex/-/codex-0.174.0-win32-x64.tgz',
      integrity: 'sha512-mtEih+wFTZwiWqY+zpuf7PIknEDUUAob5s3Cr5uRu4YeNYUZr9kJrNEZGLmYLs23gUj4Xu4kja1MpKiEr7DlEQ==',
      // The package file is 162,219,372 bytes (read 8 Dec 2026); a little room, not more.
      maxBytes: 180_000_000,
      unpackedBytes: 480_141_439,
      exePath: 'vendor/x86_64-pc-windows-msvc/bin/codex.exe',
      exeSize: 377_832_240,
      exeSha256: '943ad74573ce3d54e8d052600ce1a43e2aeeba8b9622743915ec4505c94409c4',
    }),
    'linux-x64': Object.freeze({
      url: 'https://registry.npmjs.org/@openai/codex/-/codex-0.174.0-linux-x64.tgz',
      integrity: 'sha512-QLkH+KleMFfkEZpVojdhbJkjSKpVi01CHu43KM8aeQ/prbp+6q1184cs061kFRdpSVI94xnKG85+iVfXAj0L8Q==',
      // The package file is 152,999,284 bytes (read 8 Dec 2026).
      maxBytes: 170_000_000,
      unpackedBytes: 409_548_050,
      exePath: 'vendor/x86_64-unknown-linux-musl/bin/codex',
      exeSize: 292_071_096,
      exeSha256: '3ad531ae35b6619a9a6545d8d337aefb6efe9a63c7595da813a2c1e837944c1f',
    }),
  }),
})

export const PINS: Readonly<Record<PinnedTool, ToolPin>> = Object.freeze({ codex: CODEX_PIN })

const SEMVER = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/
export const isVersion = (v: unknown): v is string => typeof v === 'string' && v.length <= 40 && SEMVER.test(v)
export const isSha256 = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v)
export const isIntegrity = (v: unknown): v is string => typeof v === 'string' && /^sha512-[A-Za-z0-9+/]{86}==$/.test(v)
/** A path inside an unpacked package: relative, forward slashes only, no empty or dot part. */
export const isInnerPath = (v: unknown): v is string =>
  typeof v === 'string' && v.length > 0 && v.length <= 300 && !v.startsWith('/') && !v.includes('\\') && !v.includes('\0') && v.split('/').every(p => p !== '' && p !== '.' && p !== '..')

/** What is wrong with a pin for one system, in words ([] when it is complete). Install refuses a pin that is not. */
export function pinProblems(pin: ToolPin, key: string): string[] {
  const out: string[] = []
  const p = pin.platforms[key]
  if (!isVersion(pin.version)) out.push('the version is not a version')
  if (!p) return [...out, `there is no pinned copy for ${key}`]
  let host = ''
  try {
    const u = new URL(p.url)
    host = u.protocol === 'https:' ? u.hostname : ''
    if (!u.pathname.endsWith('.tgz')) out.push('the address is not a .tgz')
  } catch {
    out.push('the address is not an address')
  }
  if (!PIN_HOSTS.includes(host)) out.push('the address is not https on an allowed host')
  if (!isIntegrity(p.integrity)) out.push('the package checksum is missing or not a sha512')
  if (!Number.isSafeInteger(p.maxBytes) || p.maxBytes <= 0) out.push('the download limit is missing')
  if (!Number.isSafeInteger(p.unpackedBytes) || p.unpackedBytes <= 0) out.push('the unpacked size is missing')
  if (!isInnerPath(p.exePath)) out.push('the program path is missing or not a plain relative path')
  if (!Number.isSafeInteger(p.exeSize) || p.exeSize <= 0) out.push('the program size is missing')
  if (!isSha256(p.exeSha256)) out.push('the program checksum is missing or not a sha256')
  return out
}
