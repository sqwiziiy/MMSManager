import { describe, expect, it } from 'vitest'
import type { TelemetrySample } from '@mmsmanager/shared/telemetry'
import type { TelemetryHistory } from '../api/remote-telemetry'
import { normalizeChartPoints, splitChartSegments } from './resource-points'
import { appendNodeLive, chooseDashboardNode, dashboardHistoryDays, nodeChartPoints } from './node-dashboard'

const now = Date.parse('2026-01-02T00:10:00Z')
const minute = 60_000
const observation=(at:number,cpu:number|null,ram:number|null)=>({at,samples:2,cpuAvg:cpu,cpuPeak:cpu,ramAvg:ram,ramPeak:ram,playersAvg:null,playersPeak:null,observedRunningMs:0})
const fixture:TelemetryHistory={date:'2026-01-02',timeZone:'UTC',from:now-86400000,to:now,summary:observation(now,0,0),events:[],outages:[],
  points:[observation(now-90*minute,90,8e9),observation(now-22*minute,4,null),observation(now-21*minute,0,0),observation(now-minute,null,6e9)]}
const sample=(at:number):TelemetrySample=>({at,intervalMs:1000,host:{cpuPercent:12,cpuModel:null,coreCount:null,memoryUsedBytes:10e9,memoryTotalBytes:null,swapUsedBytes:null,swapTotalBytes:null,rxBytesPerSecond:null,txBytesPerSecond:null,uptimeSeconds:null,loadAverage:null,temperatures:[],disks:[]},servers:[]})

describe('selected node dashboard',()=>{
  it('prefers an explicit authorized node even offline; otherwise picks a stable online node without changing inventory order',()=>{
    const nodes=[{id:'b',online:true},{id:'a',online:false},{id:'c',online:true}]
    expect(chooseDashboardNode(nodes,'')).toBe('b')
    expect(chooseDashboardNode(nodes,'a')).toBe('a')
    expect(chooseDashboardNode([...nodes].reverse(),'deleted')).toBe('b')
    expect(chooseDashboardNode(nodes.map(n=>({...n,online:false})),'deleted')).toBe('a')
    expect(chooseDashboardNode([],'all')).toBe('')
  })
  it('requests only real UTC days intersecting the visible hour even across midnight',()=>{
    expect(dashboardHistoryDays(now)).toEqual(['2026-01-01','2026-01-02'])
    expect(dashboardHistoryDays(now+3600000)).toEqual(['2026-01-02'])
  })
  it('does not convert historic RAM bytes to percentages or invent missing samples',()=>{
    const points=nodeChartPoints([fixture],appendNodeLive([],sample(now),now),now)
    expect(points.map(p=>p.memoryUsedBytes)).toEqual([null,0,6e9,10e9])
    expect(points.every(p=>p.memoryPercent===null)).toBe(true)
    expect(normalizeChartPoints(points,'cpuPercent').map(p=>p.value)).toEqual([4,0,null,12])
    expect(splitChartSegments(normalizeChartPoints(points,'memoryUsedBytes'),60).map(s=>s.length)).toEqual([2])
  })
  it('breaks chart segments at observed disconnections and lost heartbeats without appending stale or duplicate values',()=>{
    const source=appendNodeLive([],sample(now-minute),now-minute)
    expect(appendNodeLive(source,sample(now-minute),now)).toBe(source)
    const disconnected=appendNodeLive(source,null,now-minute+4000)
    expect(appendNodeLive(disconnected,null,now-minute+6000)).toBe(disconnected)
    expect(appendNodeLive(source,sample(now),now).map(p=>p.cpuPercent)).toEqual([12,null,12])
    const points=nodeChartPoints([{...fixture,outages:[{from:now-21*minute,to:now-20*minute}]}],[],now)
    expect(points.find(p=>p.observedAt===new Date(now-21*minute+1).toISOString())?.cpuPercent).toBeNull()
  })
})
