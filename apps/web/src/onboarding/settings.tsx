import { useEffect, useState } from 'react'
import { Compass, RotateCcw } from 'lucide-react'
import { useDeployment } from '../state/deployment'
import { getLocalServers } from '../api/servers'
import { useRuntimeNodes } from '../lib/use-remote-servers'
import { useUiPreferences } from '../i18n/locale-context'
import { translateText } from '../i18n/catalog'
import { Button } from '../components/ui'
import { useGuide } from './context'
import { adminOnly, tours, type Tour } from './progress'
export default function TourSettings() {
  const { localRuntime } = useDeployment()
  const { admin, progress, replay, reset } = useGuide()
  const { language } = useUiPreferences()
  const t = (value:string)=>translateText(value,language)
  const [confirm,setConfirm]=useState(false)
  const [local,setLocal]=useState(false)
  const remote=useRuntimeNodes(!admin)
  useEffect(()=>{
    if(admin || !localRuntime)return
    const controller=new AbortController()
    void getLocalServers(controller.signal).then(result=>{if(!controller.signal.aborted)setLocal(result.length>0)}).catch(()=>{})
    return ()=>controller.abort()
  },[admin,localRuntime])
  const servers=remote.failed?[]:remote.nodes.flatMap(node=>node.servers)
  const eligible=(id:Tour)=>admin || !adminOnly(id) && (id!=='workspace'||(localRuntime && local)||servers.some(s=>s.permissions?.viewServer)) && (id!=='worlds'||servers.some(s=>s.managed&&s.permissions?.viewBackups))
  return <section className="guided-settings" data-no-translate aria-label={t('Guided tours')}>
    {(Object.keys(tours) as Tour[]).filter(eligible).map(id=><div className="guided-settings-row" key={id}><div><strong>{t(tours[id])}</strong>
      <small>{t(progress[id]?.status==='done'?'Completed':progress[id]?.status==='skipped'?'Skipped':progress[id]?.status==='started'?'In progress':'Not started')}</small></div>
      <Button type="button" icon={Compass} data-guide-replay={id} onClick={e=>replay(id,e.currentTarget)}>{t(progress[id]?'Restart tour':'Start tour')}</Button></div>)}
    {confirm?<div role="group" aria-label={t('Reset tour progress')}><p>{t('Reset progress for this account in this browser?')}</p><Button type="button" onClick={()=>setConfirm(false)}>{t('Cancel')}</Button>{' '}<Button type="button" kind="danger" onClick={()=>{reset();setConfirm(false)}}>{t('Reset progress')}</Button></div>
      :<Button type="button" className="guided-reset" icon={RotateCcw} onClick={()=>setConfirm(true)}>{t('Reset tour progress')}</Button>}
  </section>
}
