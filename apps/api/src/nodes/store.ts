import { createHash, createPublicKey, randomBytes, randomUUID, verify } from 'node:crypto'
import { and, eq, gt, isNull, sql } from 'drizzle-orm'
import {
  AGENT_PROTOCOL,
  CLOCK_WINDOW_MS,
  OFFLINE_MS,
  agentEnrollSchema,
  agentEnvelopeSchema,
  agentSnapshotSchema,
  heartbeatMessage,
  nodeSummarySchema,
  type AgentNode,
} from '@mmsmanager/shared/agent'
import type { AppDatabase } from '../db/client.js'
import { agentNodes as nodes, auditEvents } from '../db/schema.js'

const randomToken = () => randomBytes(32).toString('base64url')
const digest = (v: string) => createHash('sha256').update(v).digest('hex')
export class NodeError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code)
  }
}
function denied(): never {
  throw new NodeError(401, 'AGENT_AUTH_REJECTED')
}
function checked<T>(
  schema: { safeParse: (input: unknown) => { success: true; data: T } | { success: false } },
  value: unknown,
): T {
  const result = schema.safeParse(value)
  if (!result.success) throw new NodeError(400, 'AGENT_INVALID_REQUEST')
  return result.data
}
export class NodeStore {
  constructor(
    private readonly db: AppDatabase,
    private readonly now: () => number = Date.now,
  ) {}
  ids() {
    return this.db
      .select({ id: nodes.id })
      .from(nodes)
      .orderBy(nodes.name, nodes.id)
      .all()
      .map((row) => row.id)
  }
  has(id: string) {
    return !!this.db.select({ id: nodes.id }).from(nodes).where(eq(nodes.id, id)).get()
  }
  runtimeKey(id: string) {
    const row = this.db.select({ key: nodes.publicKey, last: nodes.lastSeen, protocol: nodes.reportedProtocol }).from(nodes).where(and(eq(nodes.id, id), eq(nodes.revoked, false))).get()
    return row?.last !== null && row?.protocol === AGENT_PROTOCOL && this.now() - row.last <= OFFLINE_MS ? row.key : null
  }
  describe(id: string): AgentNode {
    const row = this.db.select().from(nodes).where(eq(nodes.id, id)).get()
    if (!row) throw new NodeError(404, 'NODE_NOT_FOUND')
    const stale = row.lastSeen === null || this.now() - row.lastSeen > OFFLINE_MS
    const status = row.revoked
      ? 'offline'
      : row.ticketHash
        ? row.ticketUntil! > this.now()
          ? 'connecting'
          : 'offline'
        : row.reportedProtocol === null
          ? row.enrolledAt !== null && this.now() - row.enrolledAt <= OFFLINE_MS
            ? 'connecting'
            : 'offline'
          : stale
            ? 'offline'
            : row.reportedProtocol === AGENT_PROTOCOL
              ? 'online'
              : 'incompatible'
    return nodeSummarySchema.parse({
      id: row.id,
      name: row.name,
      status,
      revoked: row.revoked,
      lastSeenAt: row.lastSeen === null ? null : new Date(row.lastSeen).toISOString(),
      host: row.hostJson ? JSON.parse(row.hostJson) : null,
      servers: JSON.parse(row.serversJson),
      inventoryState: row.inventoryState,
    })
  }
  issue(actor: string, operation: { name: string } | { id: string }) {
    const now = this.now(),
      token = randomToken(),
      until = now + 600_000,
      rotating = 'id' in operation
    const id = rotating ? operation.id : randomUUID()
    this.db.transaction(
      (tx) => {
        const ticket = {
          ticketHash: digest(token),
          ticketUntil: until,
          enrolledAt: null,
          publicKey: null,
          nonce: null,
          reportedProtocol: null,
          revoked: false,
        }
        if (rotating) {
          if (tx.update(nodes).set(ticket).where(eq(nodes.id, id)).run().changes !== 1)
            throw new NodeError(404, 'NODE_NOT_FOUND')
        } else {
          if (tx.select({ id: nodes.id }).from(nodes).limit(128).all().length >= 128)
            throw new NodeError(409, 'NODE_LIMIT_REACHED')
          tx.insert(nodes)
            .values({ id, name: operation.name, ...ticket })
            .run()
        }
        tx.insert(auditEvents)
          .values({
            actorUserId: actor,
            action: `node.${rotating ? 'rotate' : 'create'}:${id}`,
            outcome: 'success',
            occurredAt: new Date(now).toISOString(),
          })
          .run()
      },
      { behavior: 'immediate' },
    )
    return { nodeId: id, token, expiresAt: new Date(until).toISOString() }
  }
  revoke(id: string, actor: string) {
    this.db.transaction((tx) => {
      if (
        !tx
          .update(nodes)
          .set({ revoked: true, publicKey: null, nonce: null, ticketHash: null, ticketUntil: null })
          .where(eq(nodes.id, id))
          .run().changes
      )
        throw new NodeError(404, 'NODE_NOT_FOUND')
      // Revoking node credentials also ends delegated authority. Rotation does not revoke healthy grants.
      tx.run(sql`DELETE FROM remote_access_grants WHERE node=${id}`)
      tx.run(sql`UPDATE remote_access_revisions SET revision=revision+1 WHERE node=${id}`)
      tx.run(sql`DELETE FROM server_delegation WHERE node=${id}`)
      tx.run(sql`DELETE FROM schedule_proposals WHERE node=${id}`)
      tx.run(sql`DELETE FROM delegated_transfers WHERE node=${id}`)
      tx.run(sql`DELETE FROM retained_delegation WHERE node=${id}`)
      tx.run(sql`UPDATE server_delegation_revision SET revision=revision+1 WHERE node=${id}`)
      tx.insert(auditEvents)
        .values({
          actorUserId: actor,
          action: `node.revoke:${id}`,
          outcome: 'success',
          occurredAt: new Date(this.now()).toISOString(),
        })
        .run()
    })
  }
  removeRevoked(id: string, actor: string) {
    this.db.transaction((tx) => {
      // Revocation already cleared credentials and live access. Preserve the node identity
      // referenced by a verified Local handoff; deleting it would invalidate the archive on reboot.
      if (tx.get(sql`SELECT 1 FROM sqlite_master WHERE type='table' AND name='node_first_local_handoff_v1'`)
        && tx.get(sql`SELECT 1 FROM node_first_local_handoff_v1 WHERE destination_node=${id} LIMIT 1`))
        throw new NodeError(409, 'NODE_ARCHIVE_REFERENCE')
      if (
        !tx
          .delete(nodes)
          .where(and(eq(nodes.id, id), eq(nodes.revoked, true)))
          .run().changes
      )
        throw new NodeError(409, 'REVOKE_NODE_FIRST')
      tx.insert(auditEvents)
        .values({
          actorUserId: actor,
          action: `node.remove:${id}`,
          outcome: 'success',
          occurredAt: new Date(this.now()).toISOString(),
        })
        .run()
    })
  }
  enroll(value: unknown) {
    const input = checked(agentEnrollSchema, value),
      now = this.now()
    const der = Buffer.from(input.publicKey, 'base64url')
    try {
      const key = createPublicKey({ key: der, format: 'der', type: 'spki' })
      if (
        key.asymmetricKeyType !== 'ed25519' ||
        key.export({ format: 'der', type: 'spki' }).toString('base64url') !== input.publicKey
      )
        return denied()
    } catch {
      return denied()
    }
    // One writer consumes one ticket. No plaintext ticket or private key enters the database.
    try {
      const updated = this.db
        .update(nodes)
        .set({ publicKey: input.publicKey, enrolledAt: now, nonce: randomToken(), ticketHash: null, ticketUntil: null })
        .where(
          and(
            eq(nodes.id, input.nodeId),
            eq(nodes.revoked, false),
            eq(nodes.ticketHash, digest(input.token)),
            gt(nodes.ticketUntil, now),
            isNull(nodes.publicKey),
          ),
        )
        .run()
      if (updated.changes !== 1) return denied()
    } catch (e) {
      if (typeof e === 'object' && e !== null && 'code' in e && e.code === 'SQLITE_CONSTRAINT_UNIQUE') return denied()
      throw e
    }
    return { ok: true }
  }
  challenge(id: string) {
    const row = this.db
      .select({ nonce: nodes.nonce })
      .from(nodes)
      .where(and(eq(nodes.id, id), eq(nodes.revoked, false)))
      .get()
    if (!row?.nonce) return denied()
    return { nonce: row.nonce }
  }
  heartbeat(value: unknown) {
    const msg = checked(agentEnvelopeSchema, value)
    const row = this.db
      .select({ key: nodes.publicKey, nonce: nodes.nonce })
      .from(nodes)
      .where(and(eq(nodes.id, msg.nodeId), eq(nodes.revoked, false)))
      .get()
    const now = this.now()
    if (!row?.key || msg.nonce !== row.nonce || Math.abs(now - msg.at) > CLOCK_WINDOW_MS) return denied()
    const valid = verify(
      null,
      Buffer.from(heartbeatMessage(msg)),
      createPublicKey({ key: Buffer.from(row.key, 'base64url'), format: 'der', type: 'spki' }),
      Buffer.from(msg.signature, 'base64url'),
    )
    if (!valid) return denied()
    let observation = {}
    if (msg.protocol === AGENT_PROTOCOL) {
      let payload: unknown
      try {
        payload = JSON.parse(Buffer.from(msg.payload, 'base64url').toString('utf8'))
      } catch {
        throw new NodeError(400, 'AGENT_INVALID_REQUEST')
      }
      const snap = checked(agentSnapshotSchema, payload)
      observation = {
        hostJson: JSON.stringify(snap.host),
        inventoryState: snap.inventoryState,
        ...(snap.inventoryState === 'ready' ? { serversJson: JSON.stringify(snap.servers) } : {}),
      }
    }
    const nonce = randomToken()
    // Compare-and-swap is durable across panel restarts; a retry cannot reapply an observation.
    if (
      !this.db
        .update(nodes)
        .set({ nonce, lastSeen: now, reportedProtocol: msg.protocol, ...observation })
        .where(
          and(
            eq(nodes.id, msg.nodeId),
            eq(nodes.nonce, msg.nonce),
            eq(nodes.publicKey, row.key),
            eq(nodes.revoked, false),
          ),
        )
        .run().changes
    )
      return denied()
    if (msg.protocol !== AGENT_PROTOCOL) throw new NodeError(426, 'AGENT_INCOMPATIBLE')
    return { nonce }
  }
}
