import { apiRequest } from './client'
import { remoteDataMutation } from './remote-data-operations'
import { remoteServerPrefix } from './remote-access'

export type LifecycleState='active'|'retained'|'deleting'|'deleted'|'ambiguous'
export type SoftwareRecord={id:string;bytes:number;eligible:boolean}
export type RemoteLifecycle={name:string;managed:boolean;state:LifecycleState;canDelete:boolean;records:SoftwareRecord[]}
const states=new Set<LifecycleState>(['active','retained','deleting','deleted','ambiguous'])
const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
function object(x:unknown) {
  if(!x||typeof x!=='object'||Array.isArray(x))throw new TypeError('Invalid lifecycle receipt')
  return x as Record<string,unknown>
}
const lifecycle={
  parse(value:unknown):RemoteLifecycle {
    const {name,managed,state,canDelete,records}=object(value)
    if(typeof name!=='string'||typeof managed!=='boolean'||typeof canDelete!=='boolean'||typeof state!=='string'||!states.has(state as LifecycleState)||!Array.isArray(records)||records.length>32)throw new TypeError('Invalid lifecycle state')
    return {name,managed,state:state as LifecycleState,canDelete,records:records.map(x=>{
      const {id,bytes,eligible}=object(x)
      if(typeof id!=='string'||!uuid.test(id)||typeof bytes!=='number'||!Number.isSafeInteger(bytes)||bytes<0||typeof eligible!=='boolean')throw new TypeError('Invalid recovery record')
      return {id,bytes,eligible}
    })}
  },
}
const preview={
  parse(value:unknown) {
    const {previewId,backupId,paths,bytes}=object(value)
    if(typeof previewId!=='string'||!uuid.test(previewId)||typeof backupId!=='string'||!uuid.test(backupId)||typeof bytes!=='number'||!Number.isSafeInteger(bytes)||bytes<0||!Array.isArray(paths)||paths.length<1||paths.length>3000)throw new TypeError('Invalid deletion preview')
    const safePaths=paths.map(path=>{
      if(typeof path!=='string'||path.length>2048||path.startsWith('/')||path.includes('\\')||path.split('/').includes('..')||/\p{Cc}/u.test(path))throw new TypeError('Invalid deletion path')
      return path
    })
    return {previewId,backupId,paths:safePaths,bytes}
  },
}
const acknowledgment={parse:()=>undefined}
export const getRemoteLifecycle=(node:string,server:string,signal?:AbortSignal)=>
  apiRequest(remoteServerPrefix(node,server)+'/lifecycle',lifecycle,{signal})
export const prepareRemoteDeletion=(node:string,server:string,signal?:AbortSignal)=>
  remoteDataMutation(remoteServerPrefix(node,server),'/lifecycle/prepare',preview,{method:'POST',body:'{}',signal})
const change=(node:string,server:string,kind:string,body:object)=>
  remoteDataMutation(remoteServerPrefix(node,server),'/lifecycle/'+kind,acknowledgment,{method:'POST',body:JSON.stringify(body)})
export const renameRemoteServer=(node:string,server:string,name:string)=>change(node,server,'rename',{name})
export const unregisterRemoteServer=(node:string,server:string,confirmation:string)=>change(node,server,'unregister',{confirmation})
export const restoreRemoteServer=(node:string,server:string,confirmation:string)=>change(node,server,'restore',{confirmation})
export const deleteRemoteServer=(node:string,server:string,previewId:string,confirmation:string)=>change(node,server,'delete',{previewId,confirmation})
export const cleanupRemoteSoftwareRecord=(node:string,server:string,id:string,confirmation:string)=>change(node,server,'cleanup',{id,confirmation})
