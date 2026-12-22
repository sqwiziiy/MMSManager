import { telemetryOverviewSchema, telemetryHistorySchema, telemetryCalendarSchema } from '@mmsmanager/shared/telemetry'
import { apiRequest } from './client'

const base = '/api/v1/admin/nodes'
export type TelemetryNode = ReturnType<typeof telemetryOverviewSchema.parse>['nodes'][number]
export type TelemetryHistory = ReturnType<typeof telemetryHistorySchema.parse>
export type TelemetryCalendar = ReturnType<typeof telemetryCalendarSchema.parse>

export async function getTelemetry(signal?: AbortSignal, nodeId?: string): Promise<TelemetryNode[]> {
  const result = await apiRequest(base + '/telemetry' + (nodeId ? '?' + new URLSearchParams({ nodeId }) : ''), telemetryOverviewSchema, { signal })
  return result.nodes
}

export function getTelemetryHistory(nodeId: string, date: string, timeZone: string, serverId: string | null, signal?: AbortSignal) {
  const query = new URLSearchParams({ date, timeZone })
  if (serverId) query.set('serverId', serverId)
  return apiRequest(`${base}/${encodeURIComponent(nodeId)}/telemetry/history?${query}`, telemetryHistorySchema, { signal })
}

export function getTelemetryCalendar(nodeId: string, month: string, timeZone: string, serverId: string | null, signal?: AbortSignal) {
  const query = new URLSearchParams({ month, timeZone })
  if (serverId) query.set('serverId', serverId)
  return apiRequest(`${base}/${encodeURIComponent(nodeId)}/telemetry/calendar?${query}`, telemetryCalendarSchema, { signal })
}

export type ScopedRemoteEvent={id:string;at:number;type:string}
const scopedEvents={parse(value:unknown): ScopedRemoteEvent[]{
  const events=(value as {events?:unknown}|null)?.events
  if(!Array.isArray(events)||events.length>100)throw new TypeError('Invalid remote activity')
  return events.map(item=>{
    if(!item||typeof item.id!=='string'||!Number.isSafeInteger(item.at)||item.at<0||
        !['server_started','server_stopped','server_crashed','server_session_interrupted'].includes(item.type))throw new TypeError('Invalid remote event')
    return {id:item.id,at:item.at,type:item.type}
  })
}}
export function getRemoteServerActivity(nodeId:string,serverId:string,from?:string,to?:string,signal?:AbortSignal){
  const query=new URLSearchParams()
  if(from)query.set('from',from)
  if(to)query.set('to',to)
  return apiRequest(base+'/'+encodeURIComponent(nodeId)+'/servers/'+encodeURIComponent(serverId)+'/activity?'+query,scopedEvents,{signal})
}
