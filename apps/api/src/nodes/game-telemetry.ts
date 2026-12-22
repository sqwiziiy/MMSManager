import type { ServerRuntime, ServerPlayerList } from '@mmsmanager/shared'
import type { TelemetrySample, TelemetrySettings } from '@mmsmanager/shared/telemetry'

type Registered = { id: string; name: string; managed: boolean }
type Result = TelemetrySample['servers'][number] & { startedAt: string | null }
type Probe = { generation: string; attempted: number; sampledAt: number | null; count: number | null; pending: boolean }

/** Samples only the local provider's verified process handle and authoritative console.
 * A single unreadable registration or slow Minecraft console is not a host-wide failure.
 */
export class GameTelemetry {
  private readonly counts = new Map<string, Probe>()
  private registered: Registered[] = []
  private pending = 0
  constructor(
    private readonly list: () => Promise<Registered[]>,
    private readonly runtime: (id: string) => Promise<ServerRuntime>,
    private readonly players: (id: string) => Promise<ServerPlayerList>,
    private readonly record: (id: string, at: number, count: number) => void,
    private readonly now = Date.now,
  ) {}
  async read(settings: TelemetrySettings): Promise<Result[]> {
    let inventoryKnown = true
    try {
      this.registered = (await this.list()).map(({ id, name, managed }) => ({ id, name, managed }))
    } catch {
      inventoryKnown = false
    }
    const ids = new Set(this.registered.map((s) => s.id))
    for (const id of this.counts.keys()) if (!ids.has(id)) this.counts.delete(id)
    const observed = await Promise.all(
      this.registered.map(async (s) => ({ s, r: inventoryKnown ? await this.runtime(s.id).catch(() => null) : null })),
    )
    const due: { id: string; generation: string; attempted: number }[] = []
    for (const { s, r } of observed) {
      const old = this.counts.get(s.id),
        generation = r?.startedAt ?? ''
      if (!s.managed || r?.status !== 'running' || r.uptimeSeconds === null || !generation) {
        this.counts.delete(s.id)
        continue
      }
      if (!old || old.generation !== generation) {
        // An old request still occupies a slot until settled, but is no longer
        // authorized to publish a console reply under the new JVM's identity.
        this.counts.delete(s.id)
        due.push({ id: s.id, generation, attempted: -Infinity })
      } else if (!old.pending && this.now() - old.attempted >= settings.statusPollMs) {
        due.push({ id: s.id, generation, attempted: old.attempted })
      }
    }
    // Serve never-sampled and least-recently-attempted games first when probes time out.
    due.sort((a, b) => a.attempted - b.attempted || a.id.localeCompare(b.id))
    for (const candidate of due.slice(0, Math.max(0, 4 - this.pending))) this.probe(candidate.id, candidate.generation)
    return observed.map(({ s, r }) => {
      const previous = this.counts.get(s.id),
        sampledAt = previous?.generation === r?.startedAt ? previous?.sampledAt : null
      const fresh =
        sampledAt != null &&
        this.now() >= sampledAt &&
        this.now() - sampledAt <= settings.statusPollMs + 2500 &&
        previous?.count != null
      return {
        id: s.id,
        name: s.name,
        state: !r || (r.status === 'running' && r.uptimeSeconds === null) ? 'unavailable' : r.status,
        cpuPercent: r?.cpuPercent ?? null,
        memoryRssBytes: r?.memoryRssBytes ?? null,
        uptimeSeconds: r?.status === 'external/unmanaged' ? null : (r?.uptimeSeconds ?? null),
        startedAt: r?.startedAt ?? null,
        lastExitCode: r?.lastExitCode ?? null,
        playersOnline: fresh ? previous.count : null,
        playersSampledAt: fresh ? sampledAt : null,
        tps: null,
        mspt: null,
      }
    })
  }
  private probe(id: string, generation: string) {
    const old = this.counts.get(id),
      probe: Probe = {
        generation,
        attempted: this.now(),
        sampledAt: old?.generation === generation ? old.sampledAt : null,
        count: old?.generation === generation ? old.count : null,
        pending: true,
      }
    this.counts.set(id, probe)
    this.pending++
    void this.players(id)
      .then(
        (value) => {
          const at = value.sampledAt ? Date.parse(value.sampledAt) : NaN
          if (
            this.counts.get(id) !== probe ||
            value.state !== 'authoritative' ||
            value.source !== 'owned-console-list' ||
            !Number.isSafeInteger(at)
          ) {
            probe.count = null
            probe.sampledAt = null
            return
          }
          probe.count = value.names.length
          probe.sampledAt = at
          try {
            this.record(id, at, probe.count)
          } catch {
            /* Unknown history is preferable to a fabricated observation. */
          }
        },
        () => {
          probe.count = null
          probe.sampledAt = null
        },
      )
      .finally(() => {
        probe.pending = false
        probe.attempted = this.now()
        this.pending--
      })
  }
}
