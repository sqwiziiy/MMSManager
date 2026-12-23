import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { expect, test, type Page } from '@playwright/test'

const data = process.env['MMSMANAGER_DATA_DIR']!
const storage = resolve(data, 'browser-session.json')
test.use({ storageState: async ({ browser: _browser }, use) => { void _browser; await use(existsSync(storage) ? storage : undefined) } })

async function signIn(page: Page) {
  await page.goto('/')
  const setup = page.getByRole('heading', { name: 'Create your administrator' })
  const login = page.getByRole('heading', { name: 'Sign in to MMSManager' })
  await expect(page.locator('.profile-trigger').or(setup).or(login)).toBeVisible()
  const changed = resolve(data, 'admin-password.txt')
  const password = existsSync(changed) ? readFileSync(changed, 'utf8') : process.env['MMSMANAGER_E2E_ADMIN_PASSWORD']!
  if (await setup.isVisible()) {
    await page.getByLabel('One-time setup key').fill(readFileSync(resolve(data, 'bootstrap-token'), 'utf8').trim())
    await page.getByLabel('Username').fill('stage-admin')
    await page.getByLabel('Display name').fill('Browser fixture')
    await page.locator('input[name="password"]').fill(password)
    await page.getByLabel('Confirm password').fill(password)
    await page.getByRole('button', { name: 'Create administrator' }).click()
  } else if (await login.isVisible()) {
    await page.getByLabel('Username').fill('stage-admin')
    await page.locator('input[name="password"]').fill(password)
    await page.getByRole('button', { name: 'Sign in' }).click()
  }
  await expect(page.locator('.profile-trigger')).toBeVisible()
}

const keys=['viewServer','viewLogs','sendConsoleCommands','controlLifecycle','startServer','stopServer','restartServer','viewPlayers','moderatePlayers','viewMods','manageMods','viewFiles','manageFiles','viewSettings','manageSettings','viewWorlds','viewBackups','createBackups','viewStatistics','viewAutomation','manageAutomation','manageWorlds','downloadBackups']
const grants=(...selected:string[])=>Object.fromEntries(keys.map(key=>[key,selected.includes(key)]))
function receipt(id:string,kind:string,result:unknown) {
  return {operation:{id,kind,state:'succeeded',result,error:null,updatedAt:new Date().toISOString(),processedBytes:0}}
}
async function scopedFixture(page:Page) {
  const node=randomUUID(),server=randomUUID(),member=randomUUID()
  const base='/servers/nodes/'+node+'/'+server,api='/api/v1/admin/nodes/'+node+'/servers/'+server
  const state={name:'Alpha fixture',lifecycle:'active',permissions:grants('viewServer','viewLogs'),visible:true,online:true,runtime:'stopped' as 'stopped'|'running'}
  await page.route('**/api/v1/admin/nodes/runtime',route=>route.fulfill({json:{nodes:state.visible?[{
    id:node,name:'QA node',online:state.online,worldsOnline:state.online,filesOnline:state.online,workspaceOnline:state.online,workspaceSupported:true,lifecycleOnline:state.online,lifecycleSupported:true,
    servers:[{id:server,name:state.name,version:'1.21.4',software:'vanilla',managed:true,state:state.runtime,port:25565,lifecycleState:state.lifecycle,lastExitCode:0,permissions:state.permissions,accessRevision:1}],
  }]:[]}}))
  return {node,server,member,base,api,state}
}

test('Remote Access requires explicit save, shares Local policy UI, and surfaces a stale revision', async({page})=>{
  await signIn(page)
  const {base,api,member}=await scopedFixture(page)
  let revision=1,updates=0,permissions=grants('viewServer')
  const view=()=>({revision,users:[{userId:member,username:'alpha-member',displayName:'Alpha Member',role:'member',enabled:true,permissions}]})
  await page.route('**'+api+'/access',route=>{
    if(route.request().method()==='GET')return route.fulfill({json:view()})
    updates++
    const body=route.request().postDataJSON()
    expect(body.userId).toBe(member)
    if(updates===1){
      expect(body.revision).toBe(1)
      revision=2
      return route.fulfill({status:409,json:{error:{code:'ACCESS_CHANGED'}}})
    }
    expect(body.revision).toBe(2)
    expect(body.permissions).toMatchObject({viewServer:true,viewLogs:true,sendConsoleCommands:false,manageMods:false,downloadBackups:false})
    permissions=body.permissions;revision++
    return route.fulfill({json:view()})
  })
  await page.goto(base+'/access?member='+member)
  const policy=page.locator('.local-access-card')
  await expect(policy.getByText('Alpha Member',{exact:true}).last()).toBeVisible()
  await policy.getByRole('button',{name:'Advanced',exact:true}).click()
  const logs=policy.getByText('View console and process logs',{exact:true}).locator('..').locator('..').locator('input')
  await logs.check()
  expect(updates).toBe(0)
  page.once('dialog',dialog=>void dialog.accept())
  await policy.getByRole('button',{name:'Save permissions'}).click()
  await expect(policy.getByText('The policy changed.',{exact:false})).toBeVisible()
  await logs.check()
  page.once('dialog',dialog=>void dialog.accept())
  await policy.getByRole('button',{name:'Save permissions'}).click()
  await expect(policy.getByText('Permissions saved and active immediately.')).toBeVisible()
  expect(updates).toBe(2)
})

test('Remote Rename preserves the URL and permanent removal requires a verified preview and separate confirmation',async({page})=>{
  await signIn(page)
  const {base,api,state}=await scopedFixture(page)
  const previewId=randomUUID(),backupId=randomUUID()
  let deletes=0,prepares=0
  await page.route('**'+api+'/data-operations/ticket',route=>{
    const id=randomUUID()
    return route.fulfill({json:{id,ticket:randomUUID()+'.19.'+'A'.repeat(43)}})
  })
  await page.route(new RegExp(api+'/lifecycle(?:/[^/]+)?$'),route=>{
    const req=route.request(),operation=new URL(req.url()).pathname.split('/').at(-1)
    if(req.method()==='GET')return route.fulfill({json:{name:state.name,managed:true,state:state.lifecycle,canDelete:true,records:[]}})
    let result:unknown={ok:true}
    if(operation==='rename'){state.name=req.postDataJSON().name;expect(state.name).toBe('Alpha renamed')}
    if(operation==='prepare'){prepares++;result={previewId,backupId,paths:['server.properties','world/level.dat'],bytes:12000}}
    if(operation==='delete'){deletes++;expect(req.postDataJSON()).toEqual({previewId,confirmation:'Alpha renamed'});state.lifecycle='deleted'}
    return route.fulfill({status:202,json:receipt(req.headers()['idempotency-key']!,'lifecycle-'+operation,result)})
  })
  await page.goto(base+'/overview')
  await page.getByRole('button',{name:'Edit name'}).click()
  await page.getByRole('dialog').getByLabel('Server name').fill('Alpha renamed')
  await page.getByRole('button',{name:'Save name'}).click()
  await expect(page.getByRole('heading',{name:'Alpha renamed',exact:true})).toBeVisible()
  await expect(page).toHaveURL(new RegExp(base+'/overview'))
  await page.getByTestId('server-workspace-tabs').getByRole('link',{name:'Danger zone'}).click()
  await page.getByRole('button',{name:'Delete server permanently'}).click()
  const dialog=page.getByRole('dialog')
  await expect(dialog.getByText('world/level.dat')).toBeVisible()
  await expect(dialog.getByRole('button',{name:'Permanently delete',exact:true})).toBeDisabled()
  await dialog.getByLabel('Type the exact server name to confirm: Alpha renamed').fill('Alpha renamed')
  await expect(dialog.getByRole('button',{name:'Permanently delete',exact:true})).toBeDisabled()
  await dialog.getByRole('checkbox').check()
  await dialog.getByRole('button',{name:'Permanently delete',exact:true}).click()
  await expect(page).toHaveURL(/\/servers$/)
  expect(prepares).toBe(1);expect(deletes).toBe(1)
})

test('Member workspace offers only the granted navigation and removes stale views on inventory revocation',async({page})=>{
  await signIn(page)
  const {base,state}=await scopedFixture(page)
  await page.route('**/api/v1/auth/me',async route=>{
    const original=await route.fetch()
    const json=await original.json()
    if(json.user)json.user.role='member'
    return route.fulfill({response:original,json})
  })
  await page.goto(base+'/overview')
  const ws=page.getByTestId('server-workspace'), tabs=page.getByTestId('server-workspace-tabs')
  await expect(ws.getByRole('heading',{name:'Alpha fixture',exact:true})).toBeVisible()
  // The granted live section remains visible, but is deliberately not a link
  // until the owned server is running. Then original grant/revocation checks apply.
  await expect(tabs.locator('[aria-disabled="true"]').filter({hasText:'Console'})).toBeVisible()
  await expect(tabs.getByRole('link',{name:'Console',exact:true})).toHaveCount(0)
  state.runtime='running'
  await page.reload()
  await expect(tabs.getByRole('link',{name:'Console',exact:true})).toBeVisible()
  await expect(tabs.getByRole('link',{name:'Files',exact:true})).toHaveCount(0)
  await expect(tabs.getByRole('link',{name:'Danger zone',exact:true})).toHaveCount(0)
  await expect(ws.getByRole('button',{name:'Edit name'})).toHaveCount(0)
  await page.setViewportSize({width:390,height:844})
  await tabs.getByRole('link',{name:'Access',exact:true}).click()
  await expect(ws.getByRole('heading',{name:'Your server permissions'})).toBeVisible()
  await expect(ws.getByRole('button',{name:'Save permissions'})).toHaveCount(0)
  state.visible=false
  await expect(ws.getByText('Remote server unavailable',{exact:true})).toBeVisible({timeout:11000})
  await expect(ws.getByText('Alpha fixture',{exact:true})).toHaveCount(0)
  expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)
})
