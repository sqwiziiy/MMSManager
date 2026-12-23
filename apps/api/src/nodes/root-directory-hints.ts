import {constants} from 'node:fs'
import {join} from 'node:path'
import {nodeProtectedRootNames, type NodeProtectedRootName} from '@mmsmanager/shared'
import {open,remoteFileScope} from '../servers/scoped-filesystem.js'
import {boundedFileEntries} from '../servers/files.js'

// Strictly display-only. The response alphabet is fixed: no paths, contents, case-
// variant collisions, links, nested mounts or unknown/private names leave the node.
export async function nodeRootHints(root:string):Promise<NodeProtectedRootName[]>{
  if(!remoteFileScope())return []
  const known=new Map(nodeProtectedRootNames.map(name=>[name.toLowerCase(),name]))
  const matches=new Map<NodeProtectedRootName,string|null>()
  for await(const entry of boundedFileEntries(root)){
    const name=known.get(entry.name.normalize('NFKC').toLowerCase())
    if(!name)continue
    matches.set(name,matches.has(name)||entry.name.normalize('NFKC')!==entry.name||!entry.isDirectory()?null:entry.name)
  }
  const visible:NodeProtectedRootName[]=[]
  for(const name of nodeProtectedRootNames){
    const original=matches.get(name)
    if(!original)continue
    // Scoped open pins ancestors, rejects symbolic links, verifies mount identity.
    let fd
    try {fd=await open(join(root,original),constants.O_RDONLY|constants.O_DIRECTORY);if((await fd.stat()).isDirectory())visible.push(name)}
    catch { /* not verifiably safe: no hint */ }
    finally {await fd?.close()}
  }
  return visible
}
