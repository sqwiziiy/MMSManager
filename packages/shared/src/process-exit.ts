import { z } from 'zod'

// Deliberately small public projection. Never send host PIDs, cgroup paths,
// account IDs, raw crash reports or privileged resources over inventory.
export const processExitSummary = z.object({
  reason: z.enum(['graceful-stop','clean-exit','signal','jvm-fatal-report','nonzero-exit','disappeared','unknown']),
  signal: z.string().regex(/^SIG[A-Z0-9]{1,14}$/).nullable(),
  endedAt: z.string().datetime({offset:true}),
}).strict()
export type ProcessExitSummary = z.infer<typeof processExitSummary>
export function readExitSummary(detail:unknown):ProcessExitSummary|undefined {
  try {
    if(typeof detail!=='string'||detail.length>2048)return
    const result=processExitSummary.safeParse(JSON.parse(detail)?.exit)
    return result.success?result.data:undefined
  } catch {return undefined}
}
