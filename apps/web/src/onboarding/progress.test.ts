import { describe,expect,it } from 'vitest'
import { adminOnly,decodeProgress,encodeProgress,progressStore,storageKey,tours,type Tour } from './progress'
import { positionCard } from './position'
import { stepsFor } from './steps'
import { translateText } from '../i18n/catalog-ru'
import { welcomeRoutes } from './routes'

describe('account-scoped guided tours',()=>{
  it('uses independent records per account without storing names, roles or server IDs',()=>{
    const db=new Map<string,string>()
    const storage=()=>({getItem:(k:string)=>db.get(k)??null,setItem:(k:string,v:string)=>{db.set(k,v)}})
    const a=progressStore(storageKey('alice'),storage), b=progressStore(storageKey('bob'),storage)
    a.write('nodes',{status:'done',step:0}); b.write('welcome',{status:'skipped',step:0})
    expect(a.read()).toEqual({nodes:{status:'done',step:0}})
    expect(b.read()).toEqual({welcome:{status:'skipped',step:0}})
    b.write(); expect(b.read()).toEqual({}); expect(a.read().nodes?.status).toBe('done')
  })
  it('retains skipped and completed tours in memory when writing fails but reading still works',()=>{
    const stale=encodeProgress({welcome:{status:'done',step:0}})
    const state=progressStore('key',()=>({getItem:()=>stale,setItem:()=>{throw new Error('quota')}}))
    state.write('nodes',{status:'skipped',step:0});state.write('workspace',{status:'started',step:3})
    expect(state.read()).toEqual({welcome:{status:'done',step:0}, nodes:{status:'skipped',step:0}, workspace:{status:'started',step:3}})
  })
  it('ignores unknown versions, oversized data, unrecognized tours and forged step indexes',()=>{
    expect(decodeProgress('xyz')).toEqual({});expect(decodeProgress(' '.repeat(4000))).toEqual({})
    expect(decodeProgress('{"version":2,"tours":{"welcome":{"status":"done","step":0}}}')).toEqual({})
    expect(decodeProgress('{"version":1,"tours":{"shell":{"status":"done","step":0},"wizard":{"status":"started","step":500}}}')).toEqual({})
  })
  it('does not expose administrator-only tours to members, and orientation routes agree with steps',()=>{
    expect((Object.keys(tours) as Tour[]).filter(adminOnly)).toEqual(['wizard','nodes','users'])
    for(const admin of [true,false])expect(stepsFor('welcome',admin).map(s=>s.route)).toEqual(welcomeRoutes(admin))
  })
  it('localizes every tour title and explanation while keeping target IDs independent of language',()=>{
    for(const tour of Object.keys(tours) as Tour[]){
      for(const value of [tours[tour],...stepsFor(tour,true).flatMap(s=>[s.title,s.hint])]){
        expect(translateText(value,'en')).toBe(value);expect(translateText(value,'ru'),value).not.toBe(value)
      }
    }
  })
  it('places cards inside all supported viewports and away from ordinary targets at the top/bottom',()=>{
    for(const width of [320,390,768,1280,1920]){
      const height=720,w=Math.min(width-20,326),h=180
      for(const top of [12,620]){
        const target={left:32,top,right:140,bottom:top+40,width:108,height:40},p=positionCard(target,w,h,{width,height})
        expect(p.left).toBeGreaterThanOrEqual(10);expect(p.left+w).toBeLessThanOrEqual(width-10)
        expect(p.top).toBeGreaterThanOrEqual(10);expect(p.top+h).toBeLessThanOrEqual(height-10)
        expect(p.top>=target.bottom||p.top+h<=target.top).toBe(true)
      }
    }
  })
})
