import {useEffect,useRef,useState} from 'react'
import {observationDeadline} from './observation-deadline'
import {parseInstallPort,preflightInstallPort,type PortCheck} from './install-port'

// The response belongs to a particular edit, node, and preflight generation. A
// debounced old response must never enable Continue for a newer field value.
export function useInstallPort(raw:string,node:string,revision:number,enabled:boolean,online:boolean,supported:boolean,knownConflict:boolean) {
  const port=parseInstallPort(raw,node),scope=JSON.stringify([node,raw,revision])
  const [checked,setChecked]=useState<{scope:string;state:PortCheck}|null>(null)
  const generation=useRef(0)
  useEffect(()=>{
    const seq=++generation.current
    setChecked(null)
    if(!enabled||port===null||!online||!supported)return
    const controller=new AbortController()
    const timer=setTimeout(()=>{
      void preflightInstallPort(node,port,observationDeadline(controller.signal)).then(state=>{
        if(!controller.signal.aborted&&seq===generation.current)setChecked({scope,state})
      })
    },300)
    return ()=>{clearTimeout(timer);controller.abort()}
  },[enabled,scope,node,port,online,supported,knownConflict])
  const state:PortCheck=port===null?'invalid':!online?'offline':!supported?'unsupported':
    checked?.scope===scope?checked.state:knownConflict?'registered':'checking'
  return {port,state}
}
