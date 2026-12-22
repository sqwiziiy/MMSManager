import {nodeRuntimeSettings,nodeSoftwareInfo,nodeTaskList,serverRuntimeSettingsResultSchema,serverSoftwareChangeResultSchema,type NodeTaskDefinition,type ServerRuntimeSettingsUpdate,type ServerSoftwareChangeRequest} from '@mmsmanager/shared'
import {apiRequest} from './client'
import {remoteDataMutation} from './remote-data-operations'
import type { DelegatedLaunchPatch } from './delegation'
const base=(n:string,s:string)=>'/api/v1/admin/nodes/'+encodeURIComponent(n)+'/servers/'+encodeURIComponent(s)
export const nodeRuntime=(n:string,s:string,signal?:AbortSignal)=>apiRequest(base(n,s)+'/runtime-settings',nodeRuntimeSettings,{signal})
export const saveNodeRuntime=(n:string,s:string,input:ServerRuntimeSettingsUpdate)=>remoteDataMutation(base(n,s),'/runtime-settings',serverRuntimeSettingsResultSchema,{method:'PUT',body:JSON.stringify(input)})
export const saveScopedNodeRuntime=(n:string,s:string,input:DelegatedLaunchPatch)=>remoteDataMutation(base(n,s),'/runtime-settings',serverRuntimeSettingsResultSchema,{method:'PATCH',body:JSON.stringify(input)})
export const nodeSoftware=(n:string,s:string,signal?:AbortSignal)=>apiRequest(base(n,s)+'/software/detection',nodeSoftwareInfo,{signal})
export const setNodeSoftware=(n:string,s:string,input:ServerSoftwareChangeRequest)=>remoteDataMutation(base(n,s),'/software/replace',serverSoftwareChangeResultSchema,{method:'POST',body:JSON.stringify(input)})
export const cancelNodeSoftware=(n:string,s:string,key:string)=>apiRequest(base(n,s)+'/software/'+encodeURIComponent(key)+'/cancel',{parse:(v:unknown)=>{if((v as {cancelled?:unknown})?.cancelled!==true)throw Error('Invalid response');return true}},{method:'POST',body:'{}'})
export const nodeTasks=(n:string,s:string,signal?:AbortSignal)=>apiRequest(base(n,s)+'/scheduled-tasks',nodeTaskList,{signal})
export const changeNodeTask=(n:string,s:string,id:string|null,value:NodeTaskDefinition|null)=>remoteDataMutation(base(n,s),'/scheduled-tasks'+(id?'/'+encodeURIComponent(id):''),nodeTaskList,{method:!value?'DELETE':id?'PUT':'POST',body:JSON.stringify(value??{})})
