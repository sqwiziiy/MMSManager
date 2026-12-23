// Display-only projection. This module cannot authorize reads, downloads or writes.
import type {ServerFileEntry} from '@mmsmanager/shared'
import {join} from 'node:path'
import {lstatSync} from './scoped-filesystem.js'
import {classifyFilePath,portableFileName} from './file-policy.js'
import {decideScopedFileAccess,type FileAccessContext} from '../auth/file-access.js'

type View=NonNullable<ServerFileEntry['nodeView']>
const runtimeTrees = new Set(['libraries','versions'])
const knownFolders = new Map<string, View>([
  ['mods','mods'],['plugins','plugins'],['backups','backups'],['backup','backups'],['worlds','worlds'],
  ['defaultconfigs','locked'],['configurations','locked'],['cache','locked'],['bundler','locked'],
  ['easyauth','locked'],['datapacks','locked'],['.fabric','locked'],['.forge','locked'],['.neoforge','locked'],
])
const privateSegment=/(?:password|passwd|secret|credential|token|keychain|keystore|session\.lock|\.sqlite|\.db(?:$|[-.])|\.(?:pem|pfx|p12|key|bak|zip|gz|tar)$)/i
const clean=(s:string)=>s===s.normalize('NFKC')&&!s.startsWith('.')&&!privateSegment.test(s)&&!/[\p{C}]/u.test(s)
const worldMarkers=['level.dat','level.dat_old','region','dimensions','session.lock']

function runtimeDirsSafe(c:FileAccessContext,parts:string[]):boolean {
  if(!c.remoteRoot || !runtimeTrees.has(parts[0]??'') || parts.length>16)return false
  return parts.every((segment,i)=>{
    const name=portableFileName(segment)
    if(!clean(segment)||!/^[-a-zA-Z0-9._+]+$/.test(segment)||c.worlds.has(name)||c.worlds.has(parts.slice(0,i+1).map(portableFileName).join('/')))return false
    if(i && (knownFolders.has(name)||classifyFilePath([segment],c.worlds)!=='ordinary'||['world','auth','users','keys','tokens','identities'].includes(name)))return false
    for(const marker of worldMarkers){
      try{lstatSync(join(c.remoteRoot!,...parts.slice(0,i+1),marker));return false}
      catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')return false}
    }
    return true
  })
}

export function browseNodeInventory(c:FileAccessContext,parts:string[]):boolean {
  return c.actor==='administrator' && runtimeDirsSafe(c,parts)
}

export function protectedNodeView(c:FileAccessContext,parts:string[],dir:boolean): View|undefined {
  const name=parts.at(-1)!, key=portableFileName(name)
  if(name!==name.normalize('NFKC') || /[\p{C}]/u.test(name))return undefined
  if(parts.length===1 && dir && knownFolders.has(key)) return knownFolders.get(key)
  if(!parts.every(clean))return undefined
  if(classifyFilePath(parts,c.worlds)==='private')return undefined
  if(parts.length===1) {
    if(dir && (c.worlds.has(key)||decideScopedFileAccess(c,parts,'list').reason==='World directories are not available remotely.'))return 'worlds'
    if(dir && runtimeTrees.has(name))return runtimeDirsSafe(c,parts)?'browse':'locked'
    if(!dir && key==='server.properties')return 'properties'
    if(!dir && ['ops.json','banned-ips.json','banned-players.json','whitelist.json','usercache.json'].includes(key))return 'players'
    if(!dir && (classifyFilePath(parts,c.worlds)==='runtime'||['eula.txt','bukkit.yml','spigot.yml','paper.yml','commands.yml','permissions.yml'].includes(key)))return 'locked'
    return undefined
  }
  if(!runtimeDirsSafe(c,parts.slice(0,-1)))return undefined
  if(dir)return runtimeDirsSafe(c,parts)?'browse':undefined
  // Only runtime artifacts, no bytes, archive contents, settings or private store names.
  if(/^[a-z0-9_+.-]+\.(?:jar|pom|sha1|sha256|sha512)$/i.test(name)
     &&classifyFilePath([name],c.worlds)!=='private')return 'locked'
  return undefined
}

export function metadataState(nodeView:View) {
  return {nodeView, contentState:'protected' as const, reason:'Metadata only; file operations are not available here.',
    canRead:false,canDownload:false,canEdit:false,canRename:false,canTrash:false}
}
