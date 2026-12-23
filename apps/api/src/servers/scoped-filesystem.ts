// Local calls go directly to fs. Remote operations keep Linux directory descriptors pinned
// until the entire logical operation finishes: no check-then-follow of parent symlinks.
import { AsyncLocalStorage } from 'node:async_hooks'
import * as fs from 'node:fs'
import * as fsp from 'node:fs/promises'
import { basename, dirname, join, resolve, sep } from 'node:path'
const { O_NOFOLLOW, O_NONBLOCK, O_DIRECTORY, O_RDONLY, O_WRONLY, O_RDWR, O_CREAT, O_EXCL, O_TRUNC } = fs.constants
const ctx = new AsyncLocalStorage<{ dirs: Map<string, number>; roots: string[]; limit:number }>()
export const remoteFileScope = () => !!ctx.getStore()
export async function inFileScope<T>(roots: string[], fn: () => Promise<T>, limit=192): Promise<T> {
  if (process.platform !== 'linux') throw denied()
  const c = { roots: roots.map((r) => resolve(r)), dirs: new Map<string, number>(), limit }
  try {
    return await ctx.run(c, fn)
  } finally {
    for (const fd of c.dirs.values()) fs.closeSync(fd)
  }
}
// A read-only directory listing never needs sibling directories pinned together.
// Inherit the current ancestor identities; discard only handles opened while examining this entry.
// Never use this short-lived scope for an operation that will mutate a path later.
export function inspectFileEntry<T>(inspect: () => T): T {
  const parent = ctx.getStore()
  if (!parent) return inspect()
  const child = { ...parent, dirs: new Map(parent.dirs) }
  try {
    return ctx.run(child, inspect)
  } finally {
    for (const [path, fd] of child.dirs) if (!parent.dirs.has(path)) fs.closeSync(fd)
  }
}
function denied() {
  return Object.assign(new Error('File scope changed or unavailable.'), { code: 'FILE_UNSAFE' })
}
function fdName(fd: number) {
  return '/proc/self/fd/' + fd
}
function mount(fd: number) {
  const result = /^mnt_id:\s*(\d+)$/m.exec(fs.readFileSync('/proc/self/fdinfo/' + fd, 'utf8'))
  if (!result) throw denied()
  return result[1]!
}
function sameVolume(path: string, parent: number, child: number) {
  if (
    ctx.getStore()!.roots.some((root) => path === root || path.startsWith(root + sep)) &&
    mount(parent) !== mount(child)
  )
    throw denied()
}
function pin(path: string): number {
  const c = ctx.getStore()!,
    stored = c.dirs.get(path)
  const parent = path === '/' ? undefined : pin(dirname(path))
  const src = parent === undefined ? '/' : join(fdName(parent), basename(path))
  if (stored !== undefined) {
    const a = fs.fstatSync(stored),
      b = fs.lstatSync(src)
    if (!b.isDirectory() || a.dev !== b.dev || a.ino !== b.ino) throw denied()
    return stored
  }
  if (c.dirs.size >= c.limit) throw Object.assign(new Error('Directory scan budget reached.'), { code: 'FILE_TREE_LIMIT' })
  const fd = fs.openSync(src, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_NONBLOCK)
  try {
    if (parent !== undefined) sameVolume(path, parent, fd)
  } catch (e) {
    fs.closeSync(fd)
    throw e
  }
  c.dirs.set(path, fd)
  return fd
}
function checked(path: string) {
  const c = ctx.getStore()!
  if (path !== resolve(path) || !c.roots.some((r) => path === r || path.startsWith(r + sep))) throw denied()
}
function target(path: string) {
  checked(path)
  return join(fdName(pin(dirname(path))), basename(path))
}
function directory(path: string) {
  checked(path)
  return fdName(pin(path))
}
function flags(f: string | number) {
  if (typeof f === 'number') return f | O_NOFOLLOW | O_NONBLOCK
  const table: Record<string, number> = {
    r: O_RDONLY,
    'r+': O_RDWR,
    wx: O_WRONLY | O_CREAT | O_EXCL | O_TRUNC,
    'wx+': O_RDWR | O_CREAT | O_EXCL | O_TRUNC,
  }
  if (!(f in table)) throw denied()
  return table[f]! | O_NOFOLLOW | O_NONBLOCK
}
export const open: typeof fsp.open = (async (p: string, f: string | number, mode?: number) => {
  if (!ctx.getStore()) return fsp.open(p, f, mode)
  const fd = await fsp.open(target(p), flags(f), mode)
  try {
    sameVolume(p, pin(dirname(p)), fd.fd)
    return fd
  } catch (e) {
    await fd.close()
    throw e
  }
}) as typeof fsp.open
export const openSync: typeof fs.openSync = ((p: string, f: string | number, mode?: number) => {
  if (!ctx.getStore()) return fs.openSync(p, f, mode)
  const fd = fs.openSync(target(p), flags(f), mode)
  try {
    sameVolume(p, pin(dirname(p)), fd)
    return fd
  } catch (e) {
    fs.closeSync(fd)
    throw e
  }
}) as typeof fs.openSync
export const lstat: typeof fsp.lstat = ((p: string) => fsp.lstat(ctx.getStore() ? target(p) : p)) as typeof fsp.lstat
export const lstatSync: typeof fs.lstatSync = ((p: string) =>
  fs.lstatSync(ctx.getStore() ? target(p) : p)) as typeof fs.lstatSync
export const readdir: typeof fsp.readdir = ((p: string, o?: object) =>
  fsp.readdir(ctx.getStore() ? directory(p) : p, o)) as typeof fsp.readdir
export const opendir: typeof fsp.opendir = ((p: string) =>
  fsp.opendir(ctx.getStore() ? directory(p) : p)) as typeof fsp.opendir
export const link: typeof fsp.link = ((a: string, b: string) =>
  ctx.getStore() ? fsp.link(target(a), target(b)) : fsp.link(a, b)) as typeof fsp.link
export const linkSync: typeof fs.linkSync = ((a: string, b: string) =>
  ctx.getStore() ? fs.linkSync(target(a), target(b)) : fs.linkSync(a, b)) as typeof fs.linkSync
function forget(path:string) {
  const c=ctx.getStore()
  if(c)for(const [p,fd] of c.dirs)if(p===path||p.startsWith(path+sep)){c.dirs.delete(p);fs.closeSync(fd)}
}
export const rename: typeof fsp.rename = (async (a: string, b: string) => {
  if(!ctx.getStore())return fsp.rename(a,b)
  await fsp.rename(target(a),target(b));forget(a);forget(b)
}) as typeof fsp.rename
export const renameSync: typeof fs.renameSync = ((a: string, b: string) =>
  ctx.getStore() ? fs.renameSync(target(a), target(b)) : fs.renameSync(a, b)) as typeof fs.renameSync
export const unlink: typeof fsp.unlink = ((p: string) =>
  fsp.unlink(ctx.getStore() ? target(p) : p)) as typeof fsp.unlink
export const unlinkSync: typeof fs.unlinkSync = ((p: string) =>
  fs.unlinkSync(ctx.getStore() ? target(p) : p)) as typeof fs.unlinkSync
export const rmdir: typeof fsp.rmdir = ((p: string) => fsp.rmdir(ctx.getStore() ? target(p) : p)) as typeof fsp.rmdir
export const rm: typeof fsp.rm = ((p: string, o?: fs.RmOptions) => {
  if (ctx.getStore() && o?.recursive) throw denied()
  return fsp.rm(ctx.getStore() ? target(p) : p, o)
}) as typeof fsp.rm
export const chmod: typeof fsp.chmod = (async (p: string, mode: number) => {
  if (!ctx.getStore()) return fsp.chmod(p, mode)
  const fd = await open(p, O_RDONLY)
  try {
    const st = await fd.stat()
    if (st.isDirectory() || st.nlink === 1) await fd.chmod(mode)
  } finally {
    await fd.close()
  }
}) as typeof fsp.chmod
// Never use recursive mkdir through a symlink; create each missing component only under a pinned directory.
export const mkdir: typeof fsp.mkdir = (async (p: string, o?: { recursive?: boolean; mode?: number }) => {
  if (!ctx.getStore()) return fsp.mkdir(p, o)
  if (!o?.recursive) return fsp.mkdir(target(p), o)
  const parts: string[] = []
  let d = p
  checked(p)
  while (!fs.existsSync(d)) {
    checked(d)
    parts.unshift(d)
    d = dirname(d)
  }
  pin(d)
  for (const x of parts) {
    try {
      await fsp.mkdir(target(x), { mode: o.mode })
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
    }
    pin(x)
  }
  return parts[0]
}) as typeof fsp.mkdir

export const utimes:typeof fsp.utimes=(async(p:string,a:Date,m:Date)=>{
  if(!ctx.getStore())return fsp.utimes(p,a,m)
  const fd=await open(p,O_RDONLY)
  try {
    const st=await fd.stat()
    if(!st.isDirectory() && (!st.isFile()||st.nlink!==1))throw denied()
    await fd.utimes(a,m)
  } finally {await fd.close()}
}) as typeof fsp.utimes
