import { generateKeyPairSync, sign } from 'node:crypto'
import { chmod, mkdtemp, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { getAgentReleaseStatus } from './releases.js'

const origin = 'https://panel.example.org'
const item = { file: 'mms-agent.tar.gz', bytes: 42, sha256: 'a'.repeat(64) }
const manifest = { format: 1, product: 'mmsmanager-agent', version: '0.1.0', revision: 3, nodeMajor: 24,
  protocol: 1, schema: 40, targets: { aarch64: { transport: item, runtime: { ...item, file: 'mms-runtime.tar.gz' } } } }
const { privateKey, publicKey } = generateKeyPairSync('ed25519')

describe('read-only signed agent release metadata', () => {
  let directory: string, key: string, signature: string, info: string
  const env = () => ({ MMSMANAGER_AGENT_RELEASE_KEY: key, MMSMANAGER_AGENT_RELEASE_SIGNATURE: signature, MMSMANAGER_AGENT_RELEASE_MANIFEST: info })
  const publish = async (data: unknown) => {
    const bytes = Buffer.from(JSON.stringify(data))
    await writeFile(info, bytes)
    await writeFile(signature, sign(null, bytes, privateKey))
  }
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'agent-release-check-'))
    info = join(directory, 'release.json')
    signature = join(directory, 'release.sig')
    key = join(directory, 'trust.pem')
    await writeFile(key, publicKey.export({ type: 'spki', format: 'pem' }))
  })
  afterEach(async () => { await rm(directory, { recursive: true, force: true }) })

  it('distinguishes no configuration from an invalid signature', async () => {
    expect(await getAgentReleaseStatus('http://127.0.0.1:4174', {})).toEqual({ panel: null, state: 'unconfigured', release: null })
    await publish(manifest)
    await writeFile(signature, Buffer.alloc(64))
    expect(await getAgentReleaseStatus(origin, env())).toEqual({ panel: origin, state: 'invalid', release: null })
  })
  it('returns a capability summary without paths, keys or archive contents', async () => {
    await publish(manifest)
    expect(await getAgentReleaseStatus(origin, env())).toEqual({ panel: origin, state: 'verified',
      release: { version: '0.1.0', revision: 3, compatible: true, targets: ['aarch64'] } })
    await publish({ ...manifest, schema: 41 })
    expect((await getAgentReleaseStatus(origin, env())).release?.compatible).toBe(false)
  })
  it('does not advertise a signed manifest with an ambiguous repeated field', async () => {
    const bytes = Buffer.from('{"revision":2,' + JSON.stringify(manifest).slice(1))
    await writeFile(info, bytes)
    await writeFile(signature, sign(null, bytes, privateKey))
    expect((await getAgentReleaseStatus(origin, env())).state).toBe('invalid')
  })
  it('rejects unsafe configuration files and signed malformed metadata', async () => {
    await publish(manifest)
    await chmod(info, 0o666)
    expect((await getAgentReleaseStatus(origin, env())).state).toBe('invalid')
    await unlink(info)
    await symlink(key, info)
    expect((await getAgentReleaseStatus(origin, env())).state).toBe('invalid')
    await unlink(info)
    await publish({ ...manifest, targets: { aarch64: { transport: { ...item, file: '../not-release.tar.gz' }, runtime: item } } })
    expect((await getAgentReleaseStatus(origin, env())).state).toBe('invalid')
  })
})
