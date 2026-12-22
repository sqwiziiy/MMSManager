import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Compass, ChevronLeft, ChevronRight } from 'lucide-react'
import { useGuide } from './context'
import { tours } from './progress'
import { stepsFor, type Step } from './steps'
import { positionCard } from './position'
import { Button } from '../components/ui'
import { useUiPreferences } from '../i18n/locale-context'
import { translateText } from '../i18n/catalog'

function find(step: Step | undefined): HTMLElement | null {
  for (const id of step?.targets ?? []) {
    for (const el of document.querySelectorAll<HTMLElement>('[data-guide-target="'+id+'"]')) {
      const box = el.getBoundingClientRect()
      if (el.isConnected && box.width && box.height && getComputedStyle(el).visibility !== 'hidden' && !el.closest('[hidden],[aria-hidden="true"]') &&
        !el.matches(':disabled,[aria-disabled="true"]')) return el
    }
  }
  return null
}
type Box = { left:number; top:number; right:number; bottom:number; width:number; height:number }
export default function Overlay() {
  const { active, admin, advance, save } = useGuide()
  const { language } = useUiPreferences()
  const t = (s: string) => translateText(s, language)
  const tour = active!.tour
  const layer = document.querySelector<HTMLElement>('[data-guide-layer]')
  const all = stepsFor(tour,admin)
  // Snapshot *keys*, not DOM elements or permission data. Every step rechecks its actual target.
  const [present] = useState(() => new Set(all.filter(s => s.route || find(s)).map(s=>s.targets[0])))
  const steps = all.filter(s => present.has(s.targets[0]))
  const index = Math.min(active!.step, Math.max(0, steps.length - 1))
  const step = steps[index]
  const key = step?.targets.join(' ') ?? ''
  const card = useRef<HTMLDivElement>(null)
  const [geometry,setGeometry] = useState<{ key:string; box:Box|null; unavailable:boolean; height:number; width:number }>({key:'',box:null,unavailable:false,height:185,width:322})
  const box = geometry.key === key ? geometry.box : null
  const unavailable = !step || geometry.key === key && geometry.unavailable
  useLayoutEffect(() => {
    if (!layer) return
    const siblings = Array.from(layer.parentElement?.children ?? []).filter((el):el is HTMLElement => el instanceof HTMLElement && el !== layer && !el.inert)
    siblings.forEach(el=>{el.inert=true})
    card.current?.focus({preventScroll:true})
    return () => { siblings.forEach(el=>{el.inert=false}) }
  }, [layer])
  useLayoutEffect(() => {
    let frame = 0, destroyed = false, missingSince = 0, deadline = 0
    let element: HTMLElement | null = null
    const observe = new ResizeObserver(() => schedule())
    const measure = () => {
      if (destroyed) return
      const next = find(step)
      if (next !== element) {
        if (element) observe.unobserve(element)
        element = next
        if (element) {
          observe.observe(element)
          element.scrollIntoView({behavior:'instant',block:'nearest',inline:'nearest'})
        }
      }
      window.clearTimeout(deadline)
      if (!element && step) {
        if (!missingSince) missingSince = Date.now()
        const remaining = 1200 - (Date.now() - missingSince)
        if (remaining > 0) deadline = window.setTimeout(measure, remaining + 1)
      } else missingSince = 0
      const r = element?.getBoundingClientRect()
      let b: Box | null = null
      if (r) {
        let left=Math.max(2,r.left),top=Math.max(2,r.top),right=Math.min(innerWidth-2,r.right),bottom=Math.min(innerHeight-2,r.bottom)
        for(let p=element!.parentElement;p&&p!==document.body;p=p.parentElement){
          const style=getComputedStyle(p),bounds=p.getBoundingClientRect()
          if(/auto|scroll|hidden|clip/.test(style.overflowX)){left=Math.max(left,bounds.left);right=Math.min(right,bounds.right)}
          if(/auto|scroll|hidden|clip/.test(style.overflowY)){top=Math.max(top,bounds.top);bottom=Math.min(bottom,bounds.bottom)}
        }
        if(right>left&&bottom>top)b={left,top,right,bottom,width:right-left,height:bottom-top}
      }
      const c=card.current?.getBoundingClientRect()
      const nextState={key,box:b,unavailable:!step || (!!element&&!b) || Boolean(missingSince&&Date.now()-missingSince>=1200),width:c?.width??322,height:c?.height??185}
      setGeometry(old=>JSON.stringify(old)===JSON.stringify(nextState)?old:nextState)
    }
    function schedule(){ if (!frame && !destroyed) frame=requestAnimationFrame(()=>{frame=0;measure()}) }
    if (card.current) observe.observe(card.current)
    const changes=new MutationObserver(records=>{
      if((!element && records.some(r=>!layer?.contains(r.target))) || (element && !element.isConnected) || records.some(r=>r.type==='attributes' && r.target instanceof Element && (r.target===element || r.target.contains(element))))schedule()
    })
    if (layer?.parentElement) changes.observe(layer.parentElement,{childList:true,subtree:true,attributes:true,attributeFilter:['hidden','disabled','aria-disabled','data-guide-target','aria-hidden']})
    window.addEventListener('scroll',schedule,true); window.addEventListener('resize',schedule)
    measure()
    return ()=>{destroyed=true;cancelAnimationFrame(frame);clearTimeout(deadline);changes.disconnect();observe.disconnect();window.removeEventListener('scroll',schedule,true);window.removeEventListener('resize',schedule)}
    // The target keys are static for the step; a locale change resizes the card via ResizeObserver.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, active!.path, layer])
  useEffect(()=>{
    const keyDown=(event:KeyboardEvent)=>{
      if(event.key==='Escape'){ event.preventDefault();event.stopImmediatePropagation();save(tour,'skipped');return }
      if((event.ctrlKey||event.metaKey)&&event.key.toLowerCase()==='k'){event.preventDefault();event.stopImmediatePropagation();return}
      if(event.key!=='Tab')return
      const buttons=Array.from(card.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')??[])
      const first=buttons[0],last=buttons[buttons.length-1]
      if(event.shiftKey && (document.activeElement===first||document.activeElement===card.current)){event.preventDefault();last?.focus()}
      else if(!event.shiftKey && document.activeElement===last){event.preventDefault();first?.focus()}
    }
    window.addEventListener('keydown',keyDown,true)
    return ()=>window.removeEventListener('keydown',keyDown,true)
  },[save,tour])
  if(!layer || !active)return null
  const last = index >= steps.length - 1
  function go(i:number){ advance(i,steps[i]?.route??active!.path) }
  const placement=positionCard(box,geometry.width,geometry.height,{width:innerWidth,height:innerHeight})
  return createPortal(<div className={'guided-mask'+(box?'':' guided-waiting')} data-no-translate>
    {box&&<div className="guided-ring" aria-hidden="true" style={{left:box.left-2,top:box.top-2,width:box.width+4,height:box.height+4}}/>}
    <div ref={card} className="guided-dialog" role="dialog" aria-modal="true" aria-labelledby="guided-title" aria-describedby="guided-description" tabIndex={-1} data-guide-dialog={tour} style={placement}>
      <div className="guided-kicker"><Compass size={15} aria-hidden="true"/>{t(tours[tour])}<span>{t('Step')} {steps.length?index+1:0}/{steps.length}</span></div>
      <div aria-live="polite" aria-atomic="true"><h2 id="guided-title">{box && step?t(step.title):t(unavailable?'This step is unavailable here.':'Looking for the next control…')}</h2><p id="guided-description">{box&&step?t(step.hint):unavailable?t('Continue to another step or finish the tour.'):' '}</p></div>
      <div className="guided-controls"><Button type="button" kind="quiet" onClick={()=>save(tour,'skipped')}>{t('Skip tour')}</Button><div>
        <Button type="button" icon={ChevronLeft} disabled={!index} onClick={()=>go(index-1)}>{t('Back')}</Button>
        <Button type="button" kind="primary" icon={last?undefined:ChevronRight} iconSide="right" onClick={()=>last?save(tour,'done'):go(index+1)}>{t(last?'Finish':'Next')}</Button>
      </div></div>
    </div>
  </div>,layer)
}
