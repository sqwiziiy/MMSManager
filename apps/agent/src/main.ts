import { sign, randomInt } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { AGENT_PROTOCOL, HEARTBEAT_MS, agentChallengeSchema, heartbeatMessage } from '@mmsmanager/shared/agent'
import { identity, readTicket } from './state.js'
import { panelOrigin, post, WireError } from './transport.js'
import { RuntimeLink } from './runtime.js'
import { snapshot } from './inventory.js'

async function run() {
  process.umask(0o077)
  const origin = panelOrigin(process.env['MMS_AGENT_PANEL'] ?? '')
  const directory = process.env['MMS_AGENT_STATE_DIR'] ?? join(homedir(), '.local', 'state', 'mmsmanager-agent')
  const ticketPath = process.env['MMS_AGENT_ENROLLMENT_FILE']
  let ticket = ticketPath ? await readTicket(ticketPath) : null
  let preferPending = false
  let id = await identity(directory, origin, ticket)
  if (id.active) ticket = null
  const caPath = process.env['MMS_AGENT_CA_FILE']
  const ca = caPath ? await readFile(caPath) : undefined
  const link = new RuntimeLink()
  const legacy = process.env['MMS_AGENT_REGISTRY_DB']
  let nonce = '',
    failures = 0
  for (;;) {
    try {
      if (ticket) {
        try {
          await post(origin, 'enroll', { nodeId: id.nodeId, token: ticket.token, publicKey: id.publicKey }, ca)
        } catch (e) {
          if (!(e instanceof WireError && e.status === 401)) throw e
        }
        // If enrollment committed but its reply was lost, prove possession below before discarding the ticket.
      }
      if (!nonce) nonce = agentChallengeSchema.parse(await post(origin, 'challenge', { nodeId: id.nodeId }, ca)).nonce
      const msg = {
        nodeId: id.nodeId,
        nonce,
        protocol: AGENT_PROTOCOL,
        at: Date.now(),
        payload: Buffer.from(JSON.stringify(snapshot(legacy ?? join(directory,'runtime','registry.sqlite')))).toString('base64url'),
      }
      const signature = sign(null, Buffer.from(heartbeatMessage(msg)), id.key).toString('base64url')
      nonce = agentChallengeSchema.parse(await post(origin, 'heartbeat', { ...msg, signature }, ca)).nonce
      if (!id.active) {
        id.activate()
        id.active = true
      }
      ticket = null
      if (!legacy) void link.ensure(origin,directory,id,ca)
      if (failures) console.info('Agent reconnected')
      failures = 0
      await sleep(HEARTBEAT_MS)
    } catch (e) {
      nonce = ''
      if (!ticket && e instanceof WireError && e.status === 401) {
        // The panel may have committed a rotation just before an unclean shutdown.
        // Only try locally provisioned keys for this same node and pinned origin.
        preferPending = !preferPending
        id = await identity(directory, origin, null, preferPending)
      }
      if (!failures)
        console.warn(
          e instanceof WireError
            ? 'Panel rejected the agent request (' + e.status + '); retrying.'
            : 'Cannot verify or reach the panel; retrying.',
        )
      failures = Math.min(failures + 1, 6)
      const delay = e instanceof WireError && e.status === 426 ? 10_000 : Math.min(30_000, 1000 * 2 ** (failures - 1))
      await sleep(delay + randomInt(500))
    }
  }
}
run().catch(() => {
  console.error('Agent startup failed. Check HTTPS origin, state ownership, CA and enrollment file.')
  process.exitCode = 1
})
