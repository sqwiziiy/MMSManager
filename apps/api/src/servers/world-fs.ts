import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { WorldOperationError } from './world-operations.js'
const fail = (code:string, message:string):never => { throw new WorldOperationError(code,message) }
const unsafe = ():never => fail('WORLD_PATH_UNSAFE','The directory or filesystem identity could not be verified.')
const conflict = ():never => fail('WORLD_CONFLICT','The destination already exists. Nothing was overwritten.')
const helper = fileURLToPath(new URL('./world-trash-fs.py', import.meta.url))

/** One descriptor-relative Linux syscall worker. Never expose OS errors/paths to clients. */
export async function fsop<T = string>(action: string, args: Record<string, unknown>): Promise<T> {
  const result = await new Promise<{ value?: T; error?: string }>((done) => {
    const child = spawn('python3', ['-I', helper], { stdio: ['pipe', 'pipe', 'ignore'], timeout: 1_800_000, killSignal: 'SIGKILL' })
    let output = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (data: string) => { if (output.length < 65536) output += data })
    child.stdin.on('error', () => { /* handled by close/error */ })
    child.once('error', () => done({ error: 'HELPER' }))
    child.once('close', (code) => {
      try { const reply = JSON.parse(output); done(code === 0 ? reply : { error: reply.error ?? 'UNSAFE' }) }
      catch { done({ error: 'HELPER' }) }
    })
    child.stdin.end(JSON.stringify({ ...args, action, parent: process.pid }))
  })
  if (!result.error && result.value !== undefined) return result.value
  if (result.error === 'ENOSPC' || result.error === 'EDQUOT') fail('WORLD_NO_SPACE', 'There is not enough free space for a verified copy. No unverified data was discarded.')
  if (result.error === 'EEXIST') conflict()
  if (['HELPER', 'ENOSYS', 'EOPNOTSUPP'].includes(result.error ?? '')) fail('WORLD_FS_UNAVAILABLE', 'World trash requires Linux, Python 3 and filesystem support for safe, non-replacing renames.')
  return unsafe()
}
