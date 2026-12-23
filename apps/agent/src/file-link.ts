import { randomUUID, sign } from 'node:crypto'
import { DatabaseSync } from './sqlite.js'
import { setTimeout as sleep } from 'node:timers/promises'
import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { WebSocket } from 'ws'
import { FILE_FRAME, fileProof, fileRequest } from '@mmsmanager/shared/file-link'
import { panelOrigin } from './transport.js'
import type { Identity } from './state.js'
const OWNER_TTL_MS = 3500
const PROBE_EVERY_MS = 2500
type Mailbox = InstanceType<typeof DatabaseSync>

function readOwner(mailbox: Mailbox, node: string) {
  const owner = mailbox
    .prepare('SELECT generation FROM owner WHERE id=1 AND node=? AND seen>?')
    .get(node, Date.now() - OWNER_TTL_MS)
  if (!owner || typeof owner['generation'] !== 'string' || !owner['generation']) return undefined
  // Older supervisors have no capability table. A busy/failed query is not capability evidence.
  const table = mailbox.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='data_capability'").get()
  return {
    generation: owner['generation'],
    portPreflight: !!mailbox.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='port_preflight_capability'").get() && !!mailbox.prepare('SELECT 1 FROM port_preflight_capability WHERE generation=?').get(owner['generation']),
    inventoryV2: !!mailbox.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='inventory_v2_capability'").get() && !!mailbox.prepare('SELECT 1 FROM inventory_v2_capability WHERE generation=?').get(owner['generation']),
    rootHints: !!mailbox.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='root_hints_capability'").get() && !!mailbox.prepare('SELECT 1 FROM root_hints_capability WHERE generation=?').get(owner['generation']),
    delegatedLaunch: !!mailbox.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='delegated_launch_capability'").get() && !!mailbox.prepare('SELECT 1 FROM delegated_launch_capability WHERE generation=?').get(owner['generation']),
    lifecycle: !!mailbox.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='lifecycle_capability'").get() && !!mailbox.prepare('SELECT 1 FROM lifecycle_capability WHERE generation=?').get(owner['generation']),
    config: !!mailbox.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='config_capability'").get() && !!mailbox.prepare('SELECT 1 FROM config_capability WHERE generation=?').get(owner['generation']),
    workspace: !!mailbox.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workspace_capability'").get() && !!mailbox.prepare('SELECT 1 FROM workspace_capability WHERE version=1 LIMIT 1').get(),
    worlds: !!table && !!mailbox.prepare('SELECT 1 FROM data_capability WHERE version=1 LIMIT 1').get(),
  }
}

/** Only the existing authenticated control session can introduce this separate,
 * outbound connection. Never interpret a panel-supplied path, URL, or executable. */
export class FileLink {
  private connection?: { ws: WebSocket; session: string; healthy: () => boolean }
  private next = 0
  private enabled = true
  constructor(
    private origin: string,
    private dir: string,
    private id: Identity,
    private ca?: Buffer,
  ) {}
  stop() {
    this.enabled = false
    this.connection?.ws.terminate()
  }
  tick(session: string) {
    if (!this.enabled || !session) return
    const previous = this.connection
    if (previous && previous.session !== session) {
      this.invalidate(previous.ws)
      return
    }
    const now = Date.now()
    if (now < this.next) return
    this.next = now + PROBE_EVERY_MS
    if (previous) {
      if (!previous.healthy()) this.invalidate(previous.ws)
      return
    }
    const root = join(this.dir, 'file-transfers'),
      path = join(root, 'ipc.sqlite')
    const privateMailboxStat = () => {
      const d = lstatSync(root),
        f = lstatSync(path)
      return d.isDirectory() &&
        !(d.mode & 0o077) &&
        d.uid === process.getuid?.() &&
        f.isFile() &&
        f.nlink === 1 &&
        !(f.mode & 0o077) &&
        f.uid === d.uid
        ? f
        : undefined
    }
    let ipc: Mailbox | undefined
    let stat: ReturnType<typeof privateMailboxStat>
    let owner: ReturnType<typeof readOwner>
    try {
      stat = privateMailboxStat()
      if (!stat) return
      ipc = new DatabaseSync(path, { allowExtension: false })
      ipc.exec(
        'PRAGMA trusted_schema=OFF;PRAGMA busy_timeout=100;PRAGMA wal_autocheckpoint=32;PRAGMA journal_size_limit=1048576;PRAGMA max_page_count=8192;PRAGMA synchronous=NORMAL',
      )
      owner = readOwner(ipc, this.id.nodeId)
      if (!owner) throw Error('offline')
    } catch {
      ipc?.close()
      return
    }
    const { generation: gen, worlds,workspace,config,lifecycle,delegatedLaunch,rootHints,inventoryV2,portPreflight } = owner
    const mailbox = ipc,
      callbacks = new Set<string>()
    const url = new URL('/api/v1/agent/files', panelOrigin(this.origin))
    url.protocol = 'wss:'
    const nonce = Date.now() + ':' + randomUUID(),
      node = this.id.nodeId
    const proof = sign(null, Buffer.from(fileProof(node, session, nonce)), this.id.key).toString('base64url')
    const ws = new WebSocket(url, {
      ca: this.ca,
      rejectUnauthorized: true,
      minVersion: 'TLSv1.2',
      followRedirects: false,
      handshakeTimeout: 5000,
      perMessageDeflate: false,
      maxPayload: FILE_FRAME,
      headers: {
        ...(portPreflight ? {'x-mms-port-preflight':'1'} : {}),
        ...(inventoryV2 ? {'x-mms-file-inventory':'2'} : {}),
        ...(rootHints ? {'x-mms-file-root-hints':'1'} : {}),
        ...(delegatedLaunch ? {'x-mms-delegated-launch':'1'} : {}),
        ...(lifecycle ? {'x-mms-lifecycle':'1'} : {}),
        ...(config ? {'x-mms-configuration':'1'} : {}),
        ...(workspace ? {'x-mms-workspace':'1'} : {}),
        ...(worlds ? { 'x-mms-worlds': '1' } : {}),
        'x-mms-node': node,
        'x-mms-runtime': session,
        'x-mms-file-nonce': nonce,
        'x-mms-file-proof': proof,
      },
    })
    this.connection = {
      ws,
      session,
      healthy: () => {
        try {
          const current = privateMailboxStat()
          if (!current || current.dev !== stat.dev || current.ino !== stat.ino) return false
          const live = readOwner(mailbox, node)
          return live?.generation === gen && live.worlds === worlds && live.workspace===workspace && live.config===config && live.lifecycle===lifecycle && live.delegatedLaunch===delegatedLaunch && live.rootHints===rootHints && live.inventoryV2===inventoryV2 && live.portPreflight===portPreflight
        } catch {
          return false
        }
      },
    }
    const abort = new AbortController()
    let active = 0
    ws.on('error', () => ws.terminate())
    ws.on('close', () => {
      abort.abort()
      for (const id of callbacks)
        try {
          mailbox.prepare('DELETE FROM frames WHERE id=? AND generation=?').run(id, gen)
        } catch {
          /* TTL will expire it */
        }
      mailbox.close()
      if (this.connection?.ws === ws) this.connection = undefined
    })
    ws.on('message', async (buf, binary) => {
      let id = ''
      try {
        if (binary || active >= 6) throw Error('limit')
        const text = buf.toString(),
          r = fileRequest.parse(JSON.parse(text))
        id = r.id
        if (r.node !== node || r.session !== session || r.deadline < Date.now() || r.deadline > Date.now() + 120000)
          throw Error('scope')
        if (r.method === 'portPreflight' && (!portPreflight || r.server !== node)) throw Error('scope')
        active++
        try {
          const put = mailbox.prepare(
            'INSERT INTO frames SELECT ?,generation,?,0,? FROM owner WHERE id=1 AND node=? AND generation=? AND seen>?',
          )
          if (!put.run(id, r.deadline, text, node, gen, Date.now() - OWNER_TTL_MS).changes) {
            // The supervisor may restart between probes. Don't repeat this RPC on
            // another socket; close and let the caller reconcile its durable receipt.
            this.invalidate(ws)
            return
          }
          callbacks.add(id)
          let result = ''
          while (!abort.signal.aborted && Date.now() < r.deadline) {
            await sleep(8, undefined, { signal: abort.signal })
            const frame = mailbox
              .prepare('SELECT body FROM frames WHERE id=? AND generation=? AND phase=2')
              .get(id, gen)
            if (frame) {
              result = String(frame['body'])
              break
            }
          }
          if (!result) throw Error('timeout')
          const res = JSON.parse(result) as { ok?: boolean; id?: string; code?: string }
          if (ws.readyState !== WebSocket.OPEN) return
          if (ws.bufferedAmount > FILE_FRAME) throw Error('limit')
          if (res.ok === true && res.id === id) ws.send(result)
          else
            ws.send(
              JSON.stringify({
                id,
                ok: false,
                code:
                  typeof res.code === 'string' && /^[A-Z_0-9]{1,80}$/.test(res.code) ? res.code : 'REMOTE_FILE_FAILED',
              }),
            )
        } finally {
          active--
          callbacks.delete(id)
          if (!abort.signal.aborted)
            try {
              mailbox.prepare('DELETE FROM frames WHERE id=? AND generation=?').run(id, gen)
            } catch {
              /* TTL */
            }
        }
      } catch {
        if (id && ws.readyState === WebSocket.OPEN)
          ws.send(JSON.stringify({ id, ok: false, code: 'FILE_OPERATION_UNCONFIRMED' }))
        else ws.terminate()
      }
    })
  }
  private invalidate(ws: WebSocket) {
    if (this.connection?.ws !== ws) return
    // No tight retry loop: the runtime invokes tick on its regular one-second clock.
    this.next = 0
    ws.terminate()
  }
}
