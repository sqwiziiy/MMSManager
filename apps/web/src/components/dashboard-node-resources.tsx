import { useEffect, useMemo, useState } from 'react'
import { Activity, ArrowRight } from 'lucide-react'
import { Link } from 'react-router-dom'
import type { MachineResourcePoint } from '@mmsmanager/shared'
import { ApiRequestError } from '../api/client'
import { getTelemetryHistory, type TelemetryHistory, type TelemetryNode } from '../api/remote-telemetry'
import type { RuntimeNode } from '../api/remote-servers'
import { appendNodeLive, dashboardHistoryDays, nodeChartPoints } from '../lib/node-dashboard'
import { observationDeadline } from '../lib/observation-deadline'
import { useRemoteText } from '../lib/use-remote-servers'
import { Card } from './ui'
import { LiveResourceChart } from './live-chart'
import { RemoteHostReadings } from './remote-telemetry'
import './dashboard-node-resources.css'

/** One authenticated admin, one selected node. The parent remounts on node change. */
export function DashboardNodeResources({node, reading, failed}:{
  node:RuntimeNode; reading:TelemetryNode|undefined|null; failed:boolean
}) {
  const t=useRemoteText()
  const [history,setHistory]=useState<TelemetryHistory[]>([])
  const [denied,setDenied]=useState(false)
  const [unavailable,setUnavailable]=useState(false)
  const [live,setLive]=useState<MachineResourcePoint[]>([])
  const zone=useMemo(()=>Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',[])
  const online=node.online && !!reading?.online && !failed
  const sample=reading?.sample
  useEffect(()=>{
    if(online && sample) setLive(last=>appendNodeLive(last,sample,Date.now()))
    else if(reading || failed || !node.online) setLive(last=>last.length ? appendNodeLive(last,null,Date.now()) : last)
  },[online,sample,reading,failed,node.online])
  useEffect(()=>{
    const abort=new AbortController()
    let timer:ReturnType<typeof setTimeout>
    const load=async()=>{
      try {
        if(document.visibilityState === 'visible'){
          const signal=observationDeadline(abort.signal)
          const days=await Promise.all(dashboardHistoryDays(Date.now()).map(date=>getTelemetryHistory(node.id,date,'UTC',null,signal)))
          if(!abort.signal.aborted){ setHistory(days);setDenied(false);setUnavailable(false) }
        }
      } catch (issue) {
        if(!abort.signal.aborted) {
          if(issue instanceof ApiRequestError && [401,403,404].includes(issue.status)) {
            setHistory([]); setLive([]); setDenied(true)
          }
          setUnavailable(true)
        }
      } finally {
        if(!abort.signal.aborted) timer=setTimeout(()=>void load(),60_000)
      }
    }
    void load()
    return()=>{abort.abort();clearTimeout(timer)}
  },[node.id])
  const points=useMemo(()=>nodeChartPoints(history,live,Date.now()),[history,live])
  if(denied) return <p role="status">{t('Node resources unavailable.','Ресурсы узла недоступны.')}</p>
  const now=Date.now()
  const displayWindow={from:now-3600000,to:now}
  const title=t('Node resources','Ресурсы узла')
  const range=t('Last hour','Последний час')
  return <Card className="dashboard-node-resources">
    <div className="card-heading-row"><div><div className="card-kicker"><Activity size={15}/>{t('Resource activity','Нагрузка')}</div><h2>{title}</h2></div>
      <Link to="/nodes" className="text-link">{t('Node details','Подробнее об узле')} <ArrowRight size={14}/></Link>
    </div>
    <RemoteHostReadings node={reading ?? {id:node.id,name:node.name,online:false,lastSampleAt:null,sample:null}} failed={failed || !node.online}/>
    {unavailable && <p role="status">{t('Saved node history could not be refreshed.','Не удалось обновить сохранённую историю узла.')}</p>}
    <div className="node-resource-charts">
      <section><h3>{t('CPU usage','Загрузка CPU')}</h3><LiveResourceChart points={points} metric="cpuPercent" label="CPU utilization" timeZone={zone} bucketSeconds={60} rangeLabel={range} displayWindow={displayWindow}/></section>
      <section><h3>{t('Memory in use','Использование памяти')}</h3><LiveResourceChart points={points} metric="memoryUsedBytes" label={t('RAM','Память')} timeZone={zone} bucketSeconds={60} rangeLabel={range} displayWindow={displayWindow}/></section>
    </div>
  </Card>
}
