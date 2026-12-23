import { apiRequest } from './client'
import { isRemoteIdentifier } from './remote-servers'

export type ArchivedServerIdentity = { id: string; name: string }
const archivePage = {
  parse(value: unknown): { servers: ArchivedServerIdentity[]; nextOffset: number | null } {
    if (!value || typeof value !== 'object') throw new TypeError('Invalid archive page')
    const page=value as {servers?:unknown;nextOffset?:unknown}
    if (!Array.isArray(page.servers) || page.servers.length>500 || !(page.nextOffset===null || (typeof page.nextOffset==='number' && Number.isSafeInteger(page.nextOffset) && page.nextOffset>=0))) throw new TypeError('Invalid archive page')
    const servers=page.servers.map(row=>{
      if(!row||typeof row!=='object'||!isRemoteIdentifier(row.id)||typeof row.name!=='string'||row.name.length>96)throw new TypeError('Invalid archived server')
      return {id:row.id,name:row.name}
    })
    return {servers,nextOffset:page.nextOffset}
  },
}
export async function getLegacyArchiveServers(signal?:AbortSignal):Promise<ArchivedServerIdentity[]> {
  const all:ArchivedServerIdentity[]=[]
  let offset=0
  for(let page=0;page<20;page++){
    const data=await apiRequest(`/api/v1/admin/legacy-archive/servers?offset=${offset}&limit=500`,archivePage,{signal})
    all.push(...data.servers)
    if(data.nextOffset===null)return all
    if(data.nextOffset<=offset)throw new TypeError('Invalid archive cursor')
    offset=data.nextOffset
  }
  throw new TypeError('Archive inventory exceeds the safe display limit')
}
