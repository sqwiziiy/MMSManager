import { spawn } from 'node:child_process'
import { createHash, sign } from 'node:crypto'
import { mkdir, lstat, realpath } from 'node:fs/promises'
import { DatabaseSync } from './sqlite.js'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { WebSocket } from 'ws'
import {
  fromPanel,freshWorkspaceId,
  lines,
  proof,
  receipt,
  runtimeInventory,
  type Receipt,
  type Delivery,
} from '@mmsmanager/shared/remote'
import type { Identity } from './state.js'
import { readExitSummary,type ProcessExitSummary } from '@mmsmanager/shared'
import { FileLink } from './file-link.js'
import { TelemetryLink } from './telemetry-link.js'
import { panelOrigin } from './transport.js'

export class PrivateRuntime {
  readonly db
  constructor(
    path: string,
    private node: string,
  ) {
    this.db = new DatabaseSync(path, { allowExtension: false })
    this.db.exec('PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL; PRAGMA busy_timeout=1000')
  }
  status() {
    const row = this.db
      .prepare('SELECT * FROM runtime_status WHERE id=1 AND node=? AND seen>?')
      .get(this.node, Date.now() - 4000)
    if (!row) throw Error('SUPERVISOR_UNAVAILABLE')
    return row
  }
  lease(session: string) {
    this.db
      .prepare(
        'INSERT INTO runtime_link VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET session=excluded.session,seen=excluded.seen',
      )
      .run(session, Date.now())
  }
  abandon(session: string) {
    this.db.prepare('DELETE FROM runtime_link WHERE session=?').run(session)
  }
  get(id: string) {
    return this.db.prepare('SELECT id,status,error,serverId FROM runtime_inbox WHERE id=?').get(id)
  }
  accept(d: Delivery) {
    const row = this.status(),
      bytes = JSON.stringify(d),
      digest = createHash('sha256').update(bytes).digest('hex')
    if (d.nodeId !== this.node) throw Error('NODE_SCOPE_MISMATCH')
    const existing = this.db.prepare('SELECT digest FROM runtime_inbox WHERE id=?').get(d.id)
    if (existing) {
      if (existing['digest'] !== digest) throw Error('IDENTITY_CONFLICT')
      return this.get(d.id)
    }
    const now = Date.now()
    if((d.action.type==='minecraft'||d.action.type==='player')&&!freshWorkspaceId(d.id,now))throw Error('STALE_WORKSPACE_ID')
    if (
      d.deadline < now ||
      d.deadline > now + 30_000 ||
      !this.db.prepare('SELECT 1 FROM runtime_link WHERE session=? AND seen>?').get(d.session, now - 3000)
    )
      throw Error('STALE_DELIVERY')
    this.db
      .prepare(
        "INSERT INTO runtime_inbox(id,digest,envelope,status,serverId,created,boot) VALUES(?,?,?,'received',?,?,?)",
      )
      .run(d.id, digest, bytes, 'serverId' in d.action ? d.action.serverId : null, Date.now(), String(row['boot']))
    return this.get(d.id)
  }
  private readonly exits=new Map<string,{generation:string;lastExit:ProcessExitSummary|undefined}>()
  inventory(diagnostics=false) {
    const servers=runtimeInventory.parse(JSON.parse(String(this.status()['inventory'])))
    if(!diagnostics)return servers
    // Older supervisors never write an exit summary. Keep their strict inventory
    // and mailbox unchanged. Do not incur an event scan on every heartbeat.
    const live=new Set(servers.map(s=>s.id))
    for(const id of this.exits.keys())if(!live.has(id))this.exits.delete(id)
    return servers.map(s=>{
      let known=this.exits.get(s.id)
      if(!known||known.generation!==s.generation){
        let lastExit:ProcessExitSummary|undefined
        try{
          const row=this.db.prepare("SELECT detail FROM local_server_events WHERE server_id=? AND action IN ('server-stopped','server-crashed','server-process-recovery','server-unmanaged-process-cleared') ORDER BY occurred_at DESC,id DESC LIMIT 1").get(s.id)
          lastExit=readExitSummary(row?.['detail'])
        }catch{return s} // old/minimal/read-only supervisor
        known={generation:s.generation,lastExit};this.exits.set(s.id,known)
      }
      return known.lastExit?{...s,lastExit:known.lastExit}:s
    })
  }
  logs(id: string, after: number, tail = false) {
    this.status()
    const rows =
      after || tail
        ? this.db
            .prepare(
              'SELECT id AS seq,substr(message,1,512) AS text FROM local_server_console_entries WHERE server_id=? AND id>? ORDER BY id LIMIT 24',
            )
            .all(id, after)
        : this.db
            .prepare(
              'SELECT id AS seq,substr(message,1,512) AS text FROM local_server_console_entries WHERE server_id=? ORDER BY id DESC LIMIT 24',
            )
            .all(id)
            .reverse()
    return lines.parse(rows.map((r) => ({ ...r, text: String(r['text']).slice(0, 512) })))
  }
}
export class RuntimeLink {
  private socket: WebSocket | null = null
  private retry = 0
  private lastSpawn = 0
  private connecting = false
  private identity = ''
  async ensure(origin: string, state: string, id: Identity, ca?: Buffer) {
    if (this.identity !== id.publicKey) {
      this.socket?.terminate()
      this.socket = null
      this.identity = id.publicKey
    }
    if (this.socket || this.connecting || Date.now() < this.retry) return
    this.connecting = true
    try {
      const dir = resolve(state, 'runtime')
      await mkdir(dir, { recursive: true, mode: 0o700 })
      const st = await lstat(dir)
      if (
        !st.isDirectory() ||
        st.isSymbolicLink() ||
        st.mode & 0o077 ||
        (process.getuid && st.uid !== process.getuid()) ||
        (await realpath(dir)) !== dir
      )
        throw Error('UNSAFE_RUNTIME_DIRECTORY')
      let control: PrivateRuntime | undefined
      try {
        const dbPath = join(dir, 'registry.sqlite')
        const ds = await lstat(dbPath)
        if (!ds.isFile() || ds.isSymbolicLink() || ds.nlink !== 1 || ds.mode & 0o077 || ds.uid !== st.uid)
          throw Error('UNSAFE_RUNTIME_DATABASE')
        control = new PrivateRuntime(dbPath, id.nodeId)
        control.status()
      } catch {
        control?.db.close()
        if (process.env['MMS_AGENT_EXTERNAL_SUPERVISOR'] !== '1' && Date.now() - this.lastSpawn > 10_000) {
          this.lastSpawn = Date.now()
          const program = fileURLToPath(new URL('../../api/dist/nodes/runtime-supervisor.js', import.meta.url))
          // Only fixed node-owned entrypoint, no user-supplied executable or launch arguments.
          const env = {
            PATH: process.env['PATH'],
            HOME: process.env['HOME'],
            JAVA_HOME: process.env['JAVA_HOME'],
            LANG: 'C.UTF-8',
            MMSMANAGER_DATA_DIR: dir,
          }
          const child = spawn(process.execPath, [program, dir, id.nodeId], { detached: true, stdio: 'ignore', env })
          child.on('error', () => {})
          child.unref()
        }
        throw Error('SUPERVISOR_UNAVAILABLE')
      }
      const host = control!
      const url = new URL('/api/v1/agent/runtime', panelOrigin(origin))
      url.protocol = 'wss:'
      // A transport upgrade may precede the supervisor upgrade; keep existing runtime operations.
      const supported = !!host.db
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='telemetry_live'")
        .get()
      const workspace = !!host.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='runtime_workspace_boot'").get() &&
        !!host.db.prepare('SELECT 1 FROM runtime_workspace_boot w JOIN runtime_status s ON s.boot=w.boot WHERE s.id=1 AND w.singleton=1').get()
      const ws = new WebSocket(url, {
        ca,
        headers: { 'X-MMS-Process-Exit':'1', ...(supported ? { 'X-MMS-Telemetry': '1' } : {}), ...(workspace ? {'X-MMS-Workspace':'1'} : {}) },
        rejectUnauthorized: true,
        minVersion: 'TLSv1.2',
        followRedirects: false,
        handshakeTimeout: 5000,
        perMessageDeflate: false,
        maxPayload: 192 * 1024,
      })
      let diagnostics=false,workspaceNegotiated=false,metrics = false,
        historySaveMs = 10000
      const telemetry = new TelemetryLink(host.db)
      const files = new FileLink(origin,dir,id,ca)
      ws.on('upgrade', (res) => {
        diagnostics=res.headers['x-mms-process-exit']==='1'
        workspaceNegotiated=workspace && res.headers['x-mms-workspace']==='1'
        metrics = supported && res.headers['x-mms-telemetry'] === '1'
        telemetry.historyV2 = res.headers['x-mms-history'] === '2'
      })
      this.socket = ws
      let session = '',
        sending = false,
        checks = false,
        inflight = 0,
        lastPanel = Date.now()
      const send = (v: unknown) => {
        if (ws.readyState !== WebSocket.OPEN) return
        if (ws.bufferedAmount > 192 * 1024) {
          ws.terminate()
          return
        }
        ws.send(JSON.stringify(v))
      }
      // Per active console view, push appended lines without waiting for another HTTP request.
      // The cursor always refers to the durable node log, never a transport packet number.
      const watches = new Map<string, { id: string; after: number; until: number }>()
      const stream = setInterval(() => {
        try {
          for (const [serverId, w] of watches) {
            if (w.until < Date.now()) {
              watches.delete(serverId)
              continue
            }
            const batch = host.logs(serverId, w.after, true)
            if (batch.length) {
              w.after = batch.at(-1)!.seq
              send({ type: 'tail', id: w.id, serverId, lines: batch })
            }
          }
        } catch {
          ws.terminate()
        }
      }, 350)
      stream.unref()
      const inventory = async () => {
        if (sending || !session) return
        sending = true
        try {
          files.tick(session)
          send({ type: 'inventory', servers: (host.lease(session), host.inventory(diagnostics)) })
          if (metrics)
            try {
              telemetry.tick(send, historySaveMs)
            } catch {
              /* Retain the spool; telemetry failure must not stop runtime I/O. */
            }
        } catch {
          ws.terminate()
        } finally {
          sending = false
        }
      }
      ws.on('ping', () => {
        lastPanel = Date.now()
      })
      const timer = setInterval(() => {
        if (Date.now() - lastPanel > 6500) {
          ws.terminate()
          return
        }
        void inventory()
      }, 1000)
      timer.unref()
      ws.on('error', () => ws.terminate())
      ws.on('close', () => {
        clearInterval(timer)
        clearInterval(stream)
        files.stop()
        try {
          host.abandon(session)
        } catch {
          /* The lease also expires if SQLite becomes unavailable. */
        } finally {
          host.db.close()
        }
        if (this.socket === ws) this.socket = null
        this.retry = Date.now() + 1000
      })
      ws.on('message', async (buf, binary) => {
        try {
          if (binary || inflight > 12) throw Error('WIRE_LIMIT')
          const m = fromPanel.parse(JSON.parse(buf.toString()))
          lastPanel = Date.now()
          if (m.type === 'challenge' && !session) {
            send({
              type: 'auth',
              nodeId: id.nodeId,
              signature: sign(null, Buffer.from(proof(id.nodeId, m.nonce)), id.key).toString('base64url'),
            })
            return
          }
          if (m.type === 'ready' && !session) {
            session = m.session
            host.lease(session)
            void inventory()
            return
          }
          if (!session) throw Error('NO_SESSION')
          if (m.type === 'telemetrySettings' && metrics) {
            historySaveMs = m.settings.historySaveMs
            try {
              telemetry.configure(m.settings)
            } catch {
              /* The last durable sampling configuration remains active. */
            }
          } else if (m.type === 'telemetryAck' && metrics) {
            try {
              telemetry.ack(m.id)
            } catch {
              /* Keep the in-flight batch; its retry is idempotent. */
            }
          } else if (m.type === 'run') {
            const d = m.delivery
            if ((d.action.type==='minecraft'||d.action.type==='player')&&!workspaceNegotiated)throw Error('WORKSPACE_NOT_NEGOTIATED')
            if (d.nodeId !== id.nodeId || d.session !== session) throw Error('SCOPE_MISMATCH')
            const fallback = (status: Receipt['status'], error: string) => ({
              id: d.id,
              status,
              error,
              serverId: 'serverId' in d.action ? d.action.serverId : null,
            })
            if (Date.now() > d.deadline || d.deadline > Date.now() + 30_000) {
              send({ type: 'receipt', receipt: fallback('expired', 'DELIVERY_EXPIRED') })
              return
            }
            inflight++
            try {
              send({ type: 'receipt', receipt: receipt.parse(host.accept(d)) })
            } catch {
              send({ type: 'receipt', receipt: fallback('unknown', 'LOCAL_RECEIPT_UNAVAILABLE') })
            } finally {
              inflight--
            }
          } else if (m.type === 'check') {
            if (checks) return
            checks = true
            try {
              for (const key of m.ids) {
                const result = host.get(key)
                if (result) send({ type: 'receipt', receipt: receipt.parse(result) })
              }
            } finally {
              checks = false
            }
          } else if (m.type === 'logs') {
            inflight++
            try {
              const first = host.logs(m.serverId, m.after)
              send({ type: 'logs', id: m.id, serverId: m.serverId, lines: first })
              if (watches.has(m.serverId) || watches.size < 8)
                watches.set(m.serverId, { id: m.id, after: first.at(-1)?.seq ?? m.after, until: Date.now() + 6500 })
            } finally {
              inflight--
            }
          } else throw Error('UNEXPECTED_FRAME')
        } catch {
          ws.terminate()
        }
      })
    } catch {
      this.retry = Date.now() + 1000
    } finally {
      this.connecting = false
    }
  }
}
