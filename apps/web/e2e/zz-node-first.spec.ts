import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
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


const shots = resolve(process.env['MMSMANAGER_E2E_SCREENSHOT_DIR'] ?? '../../reports/screenshots')
const fixtureName = 'Node North'
async function controller(page:Page) {
  // A real authenticated panel serves the application. Only the topology and
  // its samples are fixtures (legacy regression CI and controller CI share this test).
  if (process.env['MMSMANAGER_E2E_PANEL_MODE'] !== 'controller') await page.route('**/api/v1/deployment', route=>route.fulfill({json:{mode:'controller',localRuntime:false}}))
  const id = randomUUID()
  const records = Array.from({length:6}, (_, i)=>({id:randomUUID(),name:'Survival '+(i+1),software:'vanilla',version:'1.21.4',port:25565+i,state:i===0?'running':'stopped',managed:true,lastExitCode:null}))
  const state = {online:true,member:false}
  await page.route('**/api/v1/admin/nodes/runtime',route=>route.fulfill({json:{nodes:[{id,name:fixtureName,online:state.online,servers:state.member?records.slice(0,1):records}]}}))
  await page.route(/\/api\/v1\/admin\/nodes\/telemetry(?:\?|$)/,route=>route.fulfill({json:{nodes:[{id,name:fixtureName,online:state.online,lastSampleAt:Date.now(),sample:{at:Date.now(),intervalMs:1000,host:{cpuPercent:26,cpuModel:'Fixture CPU',coreCount:4,memoryUsedBytes:2**30,memoryTotalBytes:4*2**30,swapUsedBytes:null,swapTotalBytes:null,rxBytesPerSecond:null,txBytesPerSecond:null,uptimeSeconds:null,loadAverage:null,temperatures:[],disks:[]},servers:records.map(({id,name,state})=>({id,name,state,cpuPercent:null,memoryRssBytes:null,playersOnline:state==='running'?2:0,uptimeSeconds:null,lastExitCode:null,tps:null,mspt:null}))}}]}}))
  await page.route('**/api/v1/admin/nodes/'+id+'/telemetry/calendar?*',route=>route.fulfill({json:{days:[]}}))
  await page.route('**/api/v1/admin/nodes/'+id+'/telemetry/history?*',route=>{
    const params=new URL(route.request().url()).searchParams
    const from=Date.parse(params.get('date')+'T00:00:00Z')
    return route.fulfill({json:{date:params.get('date'),timeZone:params.get('timeZone'),from,to:from+86400000,
      summary:{samples:0,cpuAvg:null,cpuPeak:null,ramAvg:null,ramPeak:null,playersAvg:null,playersPeak:null,observedRunningMs:0},points:[],events:[],outages:[]}})
  })
  return {id,state}
}

function observeLocalCalls(page:Page) {
  const localCalls:string[]=[]
  page.on('request',req=>{
    const path=new URL(req.url()).pathname
    if (['/api/v1/servers','/api/v1/admin/servers','/api/v1/admin/java','/api/v1/admin/java/scan','/api/v1/machine/current','/api/v1/machine/storage','/api/v1/dashboard/players'].includes(path)) localCalls.push(path)
  })
  return localCalls
}

test('node-first: six games on one node; separate controller, live/offline inventory and explicit target',async({page})=>{
  const {id,state}=await controller(page)
  const localCalls=observeLocalCalls(page)
  await signIn(page)
  await expect(page.locator('.overview-machine-number')).toContainText('Node North')
  await expect(page.locator('.overview-machine-number')).toContainText('26%')
  await expect(page.locator('.overview-strip')).not.toContainText('Local CPU')
  await expect(page.getByLabel('Show node').locator('option[value="local"]')).toHaveCount(0)
  await page.setViewportSize({width:1280,height:800})
  mkdirSync(shots,{recursive:true})
  await page.screenshot({path:resolve(shots,'node-first-dashboard-desktop.png'),animations:'disabled',fullPage:true})
  await expect(page.locator('.sidebar a[href="/servers"] .nav-count')).toHaveText('6')
  await page.keyboard.press('Control+k')
  const search = page.getByRole('dialog',{name:'Search pages'})
  await search.getByPlaceholder('Search pages and servers').fill('Survival')
  await expect(search.getByRole('option')).toHaveCount(6)
  await expect(search.getByRole('option').first()).toContainText(fixtureName)
  await page.keyboard.press('Escape')
  await page.goto('/machine')
  await expect(page).toHaveURL(/\/machine\/history/)
  await expect(page.getByLabel('History source')).toHaveValue('node:'+id)
  await expect(page.getByRole('heading',{name:'Node history',exact:true})).toBeVisible()
  await page.setViewportSize({width:768,height:960})
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true)
  await page.screenshot({path:resolve(shots,'node-first-history-tablet.png'),animations:'disabled',fullPage:true})
  await page.setViewportSize({width:1920,height:1080})

  await page.goto('/servers')
  await expect(page.locator('.local-server-card-link')).toHaveCount(6)
  await expect(page.getByText('6 registered',{exact:true})).toBeVisible()
  await page.locator('.servers-page-actions').getByRole('button',{name:'Create server'}).click()
  const wizard=page.getByRole('dialog',{name:'Create server'})
  const select=wizard.getByLabel('Install on')
  await expect(select.locator('option')).toHaveText(['Select an online game node',fixtureName])
  await expect(wizard.getByRole('button',{name:'Continue'})).toBeDisabled()
  await select.selectOption(id)
  await expect(wizard.getByRole('button',{name:'Continue'})).toBeEnabled()
  await page.screenshot({path:resolve(shots,'node-first-create-target-wide.png'),animations:'disabled',fullPage:true})
  await wizard.getByRole('button',{name:'Cancel'}).click()
  await page.setViewportSize({width:390,height:844})
  await page.screenshot({path:resolve(shots,'node-first-six-servers-mobile.png'),animations:'disabled',fullPage:true})
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true)
  state.online=false
  await expect(page.getByRole('button',{name:'Import from node'})).toBeDisabled({timeout:8000})
  await expect(page.locator('.local-server-card-link').first()).toContainText('Offline')
  await expect(page.getByRole('tab',{name:/Running/})).not.toContainText('0')
  await expect(page.getByText('0 registered',{exact:true})).toHaveCount(0)

  expect(localCalls).toEqual([])
})

test('node-first: Russian empty-state banner uses the available width on mobile and desktop',async({page})=>{
  const {state}=await controller(page)
  const localCalls=observeLocalCalls(page)
  await signIn(page)
  await page.setViewportSize({width:390,height:844})
  await page.route('**/api/v1/auth/me',async route=>{
    const res=await route.fetch(); const account=await res.json()
    account.user.preferences={...account.user.preferences,language:'ru',theme:'light'}
    await route.fulfill({response:res,json:account})
  })
  state.online=true
  await page.goto('/servers')
  await expect(page.getByRole('heading',{name:'Серверы',exact:true})).toBeVisible()
  await expect(page.locator('.local-server-card-link')).toHaveCount(6)
  await expect(page.locator('.app-frame')).toHaveClass(/theme-light/)
  await expect(page.getByText('6 зарегистрировано',{exact:true})).toBeVisible()
  await expect(page.getByRole('button',{name:'Импорт с узла'})).toBeEnabled()
  await page.screenshot({path:resolve(shots,'node-first-six-servers-mobile-ru-light.png'),animations:'disabled',fullPage:true})
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true)
  await page.route('**/api/v1/admin/nodes/runtime',route=>route.fulfill({json:{nodes:[]}}))
  await page.goto('/')
  await expect(page.getByText('Нет зарегистрированных игровых узлов.', {exact:false})).toBeVisible()
  await expect(page.locator('.overview-machine-number')).toHaveCount(0)
  const banner = page.locator('.dashboard-empty-nodes')
  const copy = banner.locator('strong')
  expect((await copy.boundingBox())!.width).toBeGreaterThan(170)
  expect((await copy.boundingBox())!.height).toBeLessThan(140)
  await page.screenshot({path:resolve(shots,'node-first-no-nodes-ru.png'),animations:'disabled',fullPage:true})
  await page.setViewportSize({width:2048,height:1152})
  await expect(page.locator('.top-demo')).toBeVisible()
  await expect(page.locator('.top-demo')).toHaveText('Нет активных узлов')
  await expect(page.locator('.sidebar .local-node')).toContainText('Нет активных узлов')
  expect((await copy.boundingBox())!.width).toBeGreaterThan(600)
  expect((await copy.boundingBox())!.height).toBeLessThan(42)
  await page.screenshot({path:resolve(shots,'no-active-nodes-ru-2048.png'),animations:'disabled',fullPage:true})
  expect(localCalls).toEqual([])
})

test('node-first: member sees only granted games and cannot create or import',async({page})=>{
  const {state}=await controller(page)
  await signIn(page)
  state.member=true
  await page.route('**/api/v1/auth/me',async route=>{
    const res=await route.fetch();const data=await res.json()
    data.user.role='member'
    await route.fulfill({response:res,json:data})
  })
  await page.goto('/servers')
  await expect(page.getByText('1 registered',{exact:true})).toBeVisible()
  await expect(page.locator('.sidebar a[href="/servers"] .nav-count')).toHaveText('1')
  await expect(page.locator('.local-server-card-link')).toHaveCount(1)
  await expect(page.locator('.local-server-card-link')).toContainText('Survival 1')
  await expect(page.getByText('Survival 2',{exact:true})).toHaveCount(0)
  await expect(page.locator('.servers-page-actions')).toHaveCount(0)
  await expect(page.getByRole('button',{name:'Import from node'})).toHaveCount(0)
  const hostHistory:string[]=[]
  page.on('request',req=>{if(req.url().includes('/telemetry/history?'))hostHistory.push(req.url())})
  await page.goto('/')
  await expect(page.getByLabel('Show node')).toBeVisible()
  await expect(page.locator('.dashboard-node-resources')).toHaveCount(0)
  expect(hostHistory).toEqual([])
})

test('node-first: dashboard changes host charts and keeps unavailable measurements separate',async({page})=>{
  const {id:first}=await controller(page)
  const second=randomUUID()
  const requested:string[]=[]
  const state={secondOnline:false}
  const name='Node South'
  const value=(id:string)=>id===first?26:64
  await page.route('**/api/v1/admin/nodes/runtime',route=>route.fulfill({json:{nodes:[
    {id:second,name,online:state.secondOnline,servers:[]},{id:first,name:fixtureName,online:true,servers:[]}]}}))
  await page.route(/\/api\/v1\/admin\/nodes\/telemetry(?:\?|$)/,route=>{
    const id=new URL(route.request().url()).searchParams.get('nodeId')!
    requested.push(id)
    return route.fulfill({json:{nodes:[{id,name:id===first?fixtureName:name,online:id===first||state.secondOnline,lastSampleAt:Date.now(),sample:{
      at:Date.now(),intervalMs:1000,host:{cpuPercent:value(id),cpuModel:'Test CPU',coreCount:4,memoryUsedBytes:(id===first?1:3)*2**30,memoryTotalBytes:4*2**30,
        swapUsedBytes:null,swapTotalBytes:null,rxBytesPerSecond:null,txBytesPerSecond:null,uptimeSeconds:null,loadAverage:null,temperatures:[{name:'Private sensor',celsius:80}],
        disks:[{id:'disk',name:'Private volume',totalBytes:null,usedBytes:null,availableBytes:null}]},servers:[]}}]}})
  })
  const at=Math.floor(Date.now()/60000)*60000-120000
  await page.route(/\/api\/v1\/admin\/nodes\/[^/]+\/telemetry\/history\?/,route=>{
    const url=new URL(route.request().url()),id=url.pathname.split('/')[5]!,date=url.searchParams.get('date')!
    const summary={samples:4,cpuAvg:value(id),cpuPeak:value(id),ramAvg:(id===first?1:3)*2**30,ramPeak:(id===first?1:3)*2**30,playersAvg:null,playersPeak:null,observedRunningMs:0}
    const from=Date.parse(date+'T00:00:00Z'),to=from+86400000
    const points=Array.from({length:48},(_,i)=>({...summary,at:at-(46-i)*60000,
      cpuAvg:value(id)-8+(i*7%16),ramAvg:Math.round(summary.ramAvg*(0.78+(i%6)*0.035)),index:i}))
      .filter(p=>p.at>=from&&p.at<to&&(p.index<19||p.index>24))
      .map(({index:_index,...point})=>{void _index;return point})
    return route.fulfill({json:{date,timeZone:'UTC',from,to,summary,points,events:[],outages:[]}})
  })
  await signIn(page)
  const filter=page.getByLabel('Show node'), graphs=page.locator('.node-resource-charts')
  await expect(filter).toHaveValue(first)
  await expect(filter.locator('option')).toHaveCount(2)
  await expect(graphs.getByRole('img')).toHaveCount(2)
  await expect(graphs).toContainText('1.0 GiB')
  await expect(page.getByText('Private sensor',{exact:false})).toHaveCount(0)
  await expect(page.getByText('Private volume',{exact:true})).toHaveCount(0)
  await page.setViewportSize({width:1280,height:900})
  mkdirSync(shots,{recursive:true})
  await page.screenshot({path:resolve(shots,'selected-node-resources-en-desktop.png'),animations:'disabled',fullPage:true})
  await filter.selectOption(second)
  await expect(page.locator('.dashboard-node-resources')).toContainText('No live readings')
  await expect(graphs.getByRole('img')).toHaveCount(2)
  await expect(page.locator('.remote-telemetry-facts')).toContainText('3.0 GiB')
  await expect(graphs).not.toContainText('1.0 GiB')
  await expect(page.locator('.overview-machine-number')).toContainText(name)
  expect(requested.every(id=>id===first||id===second)).toBe(true)
  await page.reload()
  await expect(filter).toHaveValue(second)
  await expect(graphs.getByRole('img')).toHaveCount(2)
  await expect(page.locator('.remote-telemetry-facts')).toContainText('3.0 GiB')
  state.secondOnline=true
  await page.setViewportSize({width:390,height:844})
  await expect(page.locator('.dashboard-node-resources')).toContainText('Current')
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true)
  await page.screenshot({path:resolve(shots,'selected-node-resources-en-mobile.png'),animations:'disabled',fullPage:true})
})

for(const mode of ['controller','legacy-local'] as const) {
  test('dashboard waits for confirmed deployment before reading host history: '+mode,async({page})=>{
    await signIn(page)
    await page.goto('/settings')
    const {id}=await controller(page)
    let release!:()=>void
    const pending=new Promise<void>(resolve=>{release=resolve})
    const requested:string[]=[]
    await page.route('**/api/v1/deployment',async route=>{
      await pending
      await route.fulfill({json:{mode,localRuntime:mode==='legacy-local'}})
    })
    page.on('request',req=>{
      const url=new URL(req.url())
      if(url.pathname.includes('/telemetry/history')&&!url.searchParams.has('serverId')) requested.push(url.pathname)
    })
    try {
      await page.goto('/')
      await expect(page.getByRole('heading',{name:'Dashboard',exact:true})).toBeVisible()
      // The authenticated inventory is available while deployment is still pending.
      await expect(page.locator('.top-demo')).toHaveText('1 / 1 nodes online')
      await expect(page.getByLabel('Show node')).toHaveCount(0)
      await expect(page.locator('.dashboard-node-resources')).toHaveCount(0)
      expect(requested).toEqual([])
    } finally {release()}
    if(mode==='controller') {
      await expect(page.getByLabel('Show node')).toHaveValue(id)
      await expect(page.locator('.dashboard-node-resources')).toBeVisible()
      await expect.poll(()=>requested.length).toBeGreaterThan(0)
      expect(requested.every(path=>path==='/api/v1/admin/nodes/'+id+'/telemetry/history')).toBe(true)
    } else {
      await expect(page.getByLabel('Show node')).toHaveValue('all')
      await expect(page.locator('.remote-dashboard-hosts')).toBeVisible()
      await expect(page.locator('.dashboard-node-resources')).toHaveCount(0)
      expect(requested).toEqual([])
    }
  })
}

async function liveTabsFixture(page:Page) {
  const node=randomUUID(),server=randomUUID(),worldSession=randomUUID()
  const state={ online:true, process:'stopped', reads:0, inventoryFails:false }
  const base=`/servers/nodes/${node}/${server}`
  const api=`/api/v1/admin/nodes/${node}/servers/${server}/workspace`
  await page.route('**/api/v1/deployment',route=>route.fulfill({json:{mode:'controller',localRuntime:false}}))
  await page.route('**/api/v1/admin/nodes/runtime',route=>state.inventoryFails?
    route.fulfill({status:503,json:{error:{code:'TEST_OFFLINE'}}}):route.fulfill({json:{nodes:[{id:node,name:'QA node',online:state.online,workspaceOnline:state.online,workspaceSupported:true,servers:[
      {id:server,name:'Tab transitions',software:'vanilla',version:'1.21.4',port:25565,state:state.process,managed:true,lastExitCode:0,generation:'running:'+worldSession}]}]}}))
  await page.route('**'+api+'/**',route=>{
    state.reads++
    const path=new URL(route.request().url()).pathname
    if(path.endsWith('/sessions'))return route.fulfill({json:{sessions:[]}})
    if(path.endsWith('/players'))return route.fulfill({json:{players:{serverId:server,state:'authoritative',source:'owned-console-list',names:['QAPlayer'],sampledAt:new Date().toISOString(),reason:null}}})
    if(path.endsWith('/lists'))return route.fulfill({json:{onlineMode:true,ops:[],bans:[],whitelist:[]}})
    return route.fulfill({status:404,json:{error:{code:'NOT_FOUND'}}})
  })
  return {state,base}
}

test('live Agent tabs: stopped and transitioning processes cannot enter Console or Players, Logs stays available',async({page})=>{
  const {state,base}=await liveTabsFixture(page)
  await signIn(page)
  const tabs=page.getByTestId('server-workspace-tabs')
  for(const [section,status] of [['console','stopped'],['players','starting'],['console','stopping']] as const){
    state.process=status
    await page.goto(base+'/'+section)
    await expect(tabs.locator('[aria-disabled="true"]')).toHaveText(['Console','Players'])
    await expect(tabs.getByRole('link',{name:/^(Console|Players)$/})).toHaveCount(0)
    await expect(page.getByText('Available when the Minecraft server is running.',{exact:true})).toBeVisible()
    await expect(page.getByRole('textbox',{name:'Minecraft server command'})).toHaveCount(0)
    await expect(tabs.getByRole('link',{name:'Logs',exact:true})).toBeVisible()
    expect(state.reads).toBe(0)
  }
  state.process='stopped'
  await tabs.getByRole('link',{name:'Logs',exact:true}).click()
  await expect(page).toHaveURL(base+'/logs')
  await expect.poll(()=>state.reads).toBeGreaterThan(0)
})

test('live Agent tabs: running players close on stop and an open console closes on loss of connection',async({page})=>{
  const {state,base}=await liveTabsFixture(page)
  state.process='running'
  await signIn(page)
  await page.goto(base+'/players')
  await expect(page.getByText('QAPlayer',{exact:true})).toBeVisible()
  const tabs=page.getByTestId('server-workspace-tabs')
  await expect(tabs.getByRole('link',{name:'Console',exact:true})).toBeVisible()
  state.process='stopped'
  await expect(page.getByText('Available when the Minecraft server is running.',{exact:true})).toBeVisible({timeout:8000})
  await expect(page.getByText('QAPlayer',{exact:true})).toHaveCount(0)
  state.process='running'
  await tabs.getByRole('link',{name:'Console',exact:true}).click({timeout:8000})
  await expect(page.locator('.local-console-layout')).toBeVisible()
  state.online=false
  await expect(tabs.locator('[aria-disabled="true"]')).toHaveText(['Console','Players'],{timeout:8000})
  await expect(page.locator('.local-console-layout')).toHaveCount(0)
  await expect(tabs.getByRole('link',{name:'Logs',exact:true})).toHaveCount(1)
})

test('live Agent tabs: offline direct link has a readable disabled reason on Russian mobile',async({page})=>{
  const {state,base}=await liveTabsFixture(page)
  state.online=false
  state.process='running' // last-known state is not a live process
  await signIn(page)
  await page.route('**/api/v1/auth/me',async route=>{
    const response=await route.fetch(),account=await response.json()
    account.user.preferences={...account.user.preferences,language:'ru',theme:'light'}
    await route.fulfill({response,json:account})
  })
  await page.setViewportSize({width:390,height:844})
  await page.goto(base+'/players')
  const tabs=page.getByTestId('server-workspace-tabs')
  await expect(tabs.locator('[aria-disabled="true"]')).toHaveText(['Консоль','Игроки'])
  await expect(page.getByText('Узел не в сети: текущая консоль и игроки недоступны.',{exact:true})).toBeVisible()
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true)
  expect(state.reads).toBe(0)
  const shots=process.env.MMSMANAGER_E2E_SCREENSHOT_DIR
  if(shots){mkdirSync(shots,{recursive:true});await page.screenshot({path:resolve(shots,'disabled-live-tabs-ru-mobile.png'),fullPage:true,animations:'disabled'})}
})
