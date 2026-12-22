import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { createPublicKey, verify } from 'node:crypto'
import { AGENT_PROTOCOL, AGENT_RUNTIME_SCHEMA, agentReleaseManifestSchema, type AgentReleaseStatus } from '@mmsmanager/shared/agent'

type ReleaseEnv = Partial<Pick<NodeJS.ProcessEnv, 'MMSMANAGER_AGENT_RELEASE_MANIFEST' | 'MMSMANAGER_AGENT_RELEASE_SIGNATURE' | 'MMSMANAGER_AGENT_RELEASE_KEY'>>
async function readFileBounded(path: string, limit: number) {
  if (!isAbsolute(path)) throw new Error('Unconfigured path')
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const before = await file.stat()
    if (!before.isFile() || before.nlink !== 1 || (before.mode & 0o022) || before.size > limit || before.size === 0) throw new Error('Invalid release input')
    const data = Buffer.alloc(limit + 1)
    let offset = 0
    while (offset < data.length) {
      const { bytesRead } = await file.read(data, offset, data.length - offset, offset)
      if (!bytesRead) break
      offset += bytesRead
    }
    const after = await file.stat()
    if (offset > limit || offset !== before.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs || after.nlink !== 1)
      throw new Error('Release input changed')
    return data.subarray(0, offset)
  } finally { await file.close() }
}

function parseReleaseJson(text: string): unknown {
  // JSON.parse validates syntax first. A bounded lexical pass also rejects duplicates,
  // including escaped aliases, matching the installer instead of using "last key wins".
  const input: unknown = JSON.parse(text)
  const stack: (Set<string> | null)[] = []
  for (const match of text.matchAll(/"(?:[^"\\]|\\.)*"|[{}[\]]/gs)) {
    const token = match[0]
    if (token === '{') stack.push(new Set())
    else if (token === '[') stack.push(null)
    else if (token === '}' || token === ']') stack.pop()
    else if (/^\s*:/.test(text.slice(match.index + token.length))) {
      const current = stack.at(-1), key = JSON.parse(token) as string
      if (!current || current.has(key)) throw new Error('Duplicate release field')
      current.add(key)
    }
  }
  return input
}

/** Panel only advertises metadata from a local operator's pinned trust configuration.
 * Requests cannot choose inputs or fetch a URL, and this never installs anything. */
export async function getAgentReleaseStatus(origin: string, env: ReleaseEnv = process.env): Promise<AgentReleaseStatus> {
  const panel = origin.startsWith('https://') ? origin : null
  const manifestPath = env.MMSMANAGER_AGENT_RELEASE_MANIFEST
  const signaturePath = env.MMSMANAGER_AGENT_RELEASE_SIGNATURE
  const keyPath = env.MMSMANAGER_AGENT_RELEASE_KEY
  if (!manifestPath && !signaturePath && !keyPath) return { panel, state: 'unconfigured', release: null }
  try {
    if (!manifestPath || !signaturePath || !keyPath) throw new Error('Incomplete trust configuration')
    const [bytes, signature, pem] = await Promise.all([
      readFileBounded(manifestPath, 64 * 1024), readFileBounded(signaturePath, 64), readFileBounded(keyPath, 4096),
    ])
    if (signature.length !== 64 || !/^-----BEGIN PUBLIC KEY-----\r?\n/.test(pem.toString('ascii'))) throw new Error('Invalid signing material')
    const key = createPublicKey(pem)
    if (key.asymmetricKeyType !== 'ed25519' || !verify(null, bytes, key, signature)) throw new Error('Invalid signature')
    const raw = parseReleaseJson(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
    const { version, revision, targets, protocol, schema, nodeMajor } = agentReleaseManifestSchema.parse(raw)
    const offered = (['x86_64', 'aarch64'] as const).filter(arch => targets[arch] !== undefined)
    return { panel, state: 'verified', release: { version, revision, targets: offered,
      compatible: protocol === AGENT_PROTOCOL && schema === AGENT_RUNTIME_SCHEMA && nodeMajor === 24 } }
  } catch {
    return { panel, state: 'invalid', release: null }
  }
}
