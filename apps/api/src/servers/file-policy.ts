import { extname } from 'node:path'
import type { FileAccessOperation } from '@mmsmanager/shared'

export type FileOperation = FileAccessOperation
export type FileActor = 'administrator' | 'member'
type FileClass = 'private' | 'dedicated' | 'runtime' | 'world' | 'world-config' | 'ordinary'
export type FileDecision = { allowed: boolean; reason: string | null }

export const portableFileName = (value: string) => value.normalize('NFKC').toLowerCase()
const executable = new Set(['.sh', '.bash', '.zsh', '.fish', '.bat', '.cmd', '.ps1', '.exe', '.dll', '.so', '.dylib', '.jar', '.class', '.py', '.js', '.ts', '.mjs', '.cjs', '.mcfunction', '.lua', '.wasm', '.groovy', '.kts'])
const runtimeDirectories = new Set(['versions', 'libraries', '.fabric', '.forge', '.neoforge'])
const runtimeFiles = new Set(['fabric-server-launcher.properties', 'fabric-server-launcher.json', 'user_jvm_args.txt', 'unix_args.txt', 'win_args.txt'])
const dedicatedFiles = new Set(['server.properties', 'eula.txt', 'ops.json', 'whitelist.json', 'usercache.json', 'banned-ips.json', 'banned-players.json'])
const worldDirectories = new Set(['region', 'entities', 'poi', 'playerdata', 'advancements', 'stats', 'dim-1', 'dim1', 'dimensions'])
const executionDirectories = new Set(['datapacks', 'kubejs', 'scripts', 'crafttweaker'])
const credentialName = /(?:password|passwd|secret|credential|token|private[._-]?key)|\.(?:pem|key|p12|pfx|jks|keystore)$/i
const privateName = /^(?:\.env(?:\.|$)|\.npmrc$|\.netrc$|\.pypirc$|authorized_keys$|auth(?:\.|$)|id_(?:rsa|ed25519|ecdsa|dsa)(?:\.|$)|mmsmanager\.sqlite(?:-|$))/i
const privateDirectories = new Set(['.mmsmanager', '.git', '.ssh', '.config', '.aws', '.azure', '.gnupg', '.kube', '.docker', 'backups'])
const worldDataFile = /\.(?:mca|mcr|mcc|dat|nbt)(?:_old)?$/

export function classifyFilePath(parts: string[], worlds: ReadonlySet<string>): FileClass {
  const lower = parts.map(portableFileName)
  const name = lower.at(-1) ?? ''
  if (lower.some((part) => privateDirectories.has(part) || part.startsWith('.mms') || privateName.test(part) || credentialName.test(part))) return 'private'
  if (lower.some((part) => dedicatedFiles.has(part))) return 'dedicated'
  if (runtimeDirectories.has(lower[0] ?? '') || (lower.length === 1 && runtimeFiles.has(name))
    || lower.some((part) => executionDirectories.has(part)) || executable.has(extname(name)) || /\.so(?:\.\d+)+$/.test(name)
    || (lower.length === 1 && /^(?:start|run|launch)(?:[._-]|$)/.test(name))
    || lower.some((part, index) => ['mods', 'plugins'].includes(part)
      && (index === lower.length - 1 || index === lower.length - 2 || Boolean(extname(lower[index + 1] ?? ''))))) return 'runtime'
  const inWorld = lower.some((part, index) => worlds.has(part) || worlds.has(lower.slice(0, index + 1).join('/')) || worldDirectories.has(part)) || worldDataFile.test(name)
  if (inWorld || lower.includes('serverconfig')) return lower.includes('serverconfig') && !lower.some((part) => worldDirectories.has(part))
    && !worldDataFile.test(name) ? 'world-config' : 'world'
  return 'ordinary'
}

/** Paths have already passed the service's relative-path and filesystem checks. */
export function decideFileOperation(parts: string[], operation: FileOperation, actor: FileActor, worlds: ReadonlySet<string>): FileDecision {
  const kind = classifyFilePath(parts, worlds)
  const deny = (reason: string): FileDecision => ({ allowed: false, reason })
  const allow: FileDecision = { allowed: true, reason: null }
  if (kind === 'private') return deny('Private files are unavailable through the file manager.')
  if (actor === 'member' && (kind === 'runtime' || kind === 'dedicated' || kind === 'world' || kind === 'world-config'
    || parts.some((part) => ['mods', 'plugins'].includes(portableFileName(part))))) {
    return deny('This path is available only to Administrators.')
  }
  if (operation === 'list') return allow
  if (kind === 'dedicated') return deny('Use the dedicated server settings or access controls for this file.')
  if (operation === 'read' || operation === 'download') return allow
  if (actor !== 'administrator') return deny('File changes require an Administrator.')
  if (kind === 'runtime') return deny('Runtime and executable files must use their dedicated management workflow.')
  if (kind === 'world') return deny('World data changes require a stopped server and a full safety snapshot. Use Backups.')
  if (kind === 'world-config' && !['edit', 'create', 'upload'].includes(operation)) {
    return deny('Moving or deleting world configuration requires a full safety snapshot.')
  }
  return allow
}
