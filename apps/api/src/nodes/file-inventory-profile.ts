import {serverFileListSchema, type ServerFileList} from '@mmsmanager/shared'

type Channel = {rootHints:boolean;inventoryV2:boolean}
export function fileInventoryProfile(path:string, member:boolean, accept:string|undefined, channel?:Channel): 'v2'|'v1'|'ordinary' {
  if(member || !channel)return 'ordinary'
  const inventory=accept==='application/json; profile=mms-node-file-inventory-v2'
  if(inventory && channel.inventoryV2)return 'v2'
  return !path && channel.rootHints && (inventory || accept==='application/json; profile=mms-node-file-hints-v1')?'v1':'ordinary'
}

// Strip unsolicited projection fields before an old client or a Member receives a list.
export function projectFileList(raw:unknown,profile:ReturnType<typeof fileInventoryProfile>):ServerFileList {
  const list=serverFileListSchema.parse(raw)
  if(profile!=='v1') delete list.protectedRoots
  if(profile!=='v2') {
    delete list.inventoryVersion
    list.entries=list.entries.filter(entry=>!entry.nodeView)
  }
  return list
}
