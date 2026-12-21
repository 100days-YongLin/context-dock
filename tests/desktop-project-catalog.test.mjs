import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import {pathToFileURL} from 'node:url'
import {desktopProjects} from '../context-dock-plugin/src/desktop-project-catalog.mjs'

function fixture(t) {
  const home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'pc-catalog-')))
  const old=process.env.HOME
  process.env.HOME=home
  t.after(()=>{
    if (old===undefined) delete process.env.HOME
    else process.env.HOME=old
    fs.rmSync(home,{recursive:true,force:true})
  })
  const root=home+'/.mindflow-catalog-v1',file=root+'/desktop-projects.json'
  const workDir=home+'/项目',other=home+'/分支'
  for (const dir of [root,workDir,other]) fs.mkdirSync(dir,{mode:0o700})
  const row={hostId:'pc',workDir,id:'old',title:'原项目',fullName:'完整名称',
    groupName:'工作组',groupId:'group',groupOrder:0,projectOrder:2}
  const write=rows=>fs.writeFileSync(file,JSON.stringify(rows),{mode:0o600})
  return {home,root,file,workDir,other,row,write}
}

test('match host and directory, preserve live routing, whitelist display fields and append once',t=>{
  const {row,workDir,other,write}=fixture(t)
  const live=Object.freeze({hostId:'pc',id:'mf-'+'a'.repeat(24),workDir,title:'opaque',hostOnline:true})
  const peer={...live,hostId:'mini'}
  const projects=Object.freeze([live,peer])
  const extra={...row,id:'branch',workDir:other,title:'分支'}
  write([{...row,hostId:'mini',title:'其他设备'},{...row,workDir:workDir+'/',hostOnline:false,canRun:true},
    {...extra,token:'fixture',canRun:true},{...extra,id:'duplicate'}])
  const display=desktopProjects(projects,'pc')
  assert.deepEqual(display,[{...row,id:live.id,hostOnline:true},peer,{...extra,desktopOnly:true}])
  assert.equal(display[1],peer)
  assert.equal(live.title,'opaque')
  assert.equal(desktopProjects(projects,''),projects)
  write([])
  assert.equal(desktopProjects(projects,'pc'),projects)
})

test('merged directories stay hidden after restoring local rows, scoped by host and normalized path',t=>{
  const {home,row,write}=fixture(t)
  const workDir=home+'/Café'
  fs.mkdirSync(workDir)
  const branch={...row,id:'branch',workDir}
  const peer={...branch,hostId:'mini'}
  const pages=[{mergedProjects:['bad','null']},{mergedProjects:[JSON.stringify(['pc',workDir.normalize('NFD')+'//'])]}]
  write([branch,row])
  assert.deepEqual(desktopProjects([peer],'pc',pages),[peer,{...row,desktopOnly:true}])
  const live=[peer,{...branch,workDir:workDir+'/'}]
  assert.deepEqual(desktopProjects(live,'pc',pages),[peer,{...row,desktopOnly:true}])
  write([])
  assert.deepEqual(desktopProjects(live,'pc',pages),[peer])
  assert.equal(live.length,2)
})

test('reject missing, relative, symlinked, non-directory and foreign rows',t=>{
  const {home,workDir,row,file,write}=fixture(t)
  fs.symlinkSync(workDir,home+'/alias')
  fs.mkdirSync(workDir+'/sub')
  write(['.',home+'/missing',home+'/alias',home+'/alias/sub',file,'/',workDir+'/../项目'].map(workDir=>({...row,workDir}))
    .concat([null,{...row,hostId:'other'},{...row,hostId:undefined}]))
  assert.deepEqual(desktopProjects([],'pc'),[])
})

test('missing, malformed, oversized, shared and redirected catalogs fail closed',t=>{
  const {root,file,row,write}=fixture(t)
  const empty=()=>assert.deepEqual(desktopProjects([],'pc'),[])
  empty()
  write([row])
  fs.chmodSync(root,0o755); empty()
  fs.chmodSync(root,0o700)
  fs.chmodSync(file,0o644); empty()
  fs.chmodSync(file,0o600)
  fs.linkSync(file,file+'.link'); empty()
  fs.unlinkSync(file+'.link')
  fs.renameSync(file,file+'.real')
  fs.symlinkSync(file+'.real',file); empty()
  fs.unlinkSync(file)
  write({})
  empty()
  fs.writeFileSync(file,'['); empty()
  write([row])
  fs.appendFileSync(file,' '.repeat(1024*1024)); empty()
  write([row])
  fs.renameSync(root,root+'.real')
  fs.symlinkSync(root+'.real',root); empty()
})

test('trusted desktop reads and receipts get fresh projections without modifying shared snapshots',async t=>{
  const {home,row,write}=fixture(t)
  write([row])
  const src=new URL('../context-dock-plugin/src/',import.meta.url)
  for (const name of ['dashboard-server','standalone','desktop-project-catalog'])
    fs.copyFileSync(new URL(name+'.mjs',src),home+'/'+name+'.mjs')
  const mock=(name,code)=>fs.writeFileSync(home+'/'+name+'.mjs',code)
  mock('direct-device','export const catalogEvents=new EventTarget()')
  mock('browser-dashboard','export const browserAction="browser",browserDashboard=()=>{}')
  mock('client-dashboard','export const clientAction="client",clientDashboard=()=>{}')
  mock('hzpj-overview','export const overviewAction="overview",hzpjOverview=()=>{}')
  mock('mindflow-core','export function pollLocalDashboard(){}')
  mock('vault-core','export const getMountedVaultDir=()=>"/fixture",readVaultState=()=>({}),saveVaultState=()=>{},getFullSnapshot=()=>({})')
  mock('remote-hub-bridge','export const config={enabled:true,workerId:"pc",hubUrl:"https://first.invalid"},readRemoteHubConfig=()=>config,syncEmbeddedRemoteWorker=()=>{}')
  mock('action-router',`
    import {config} from './remote-hub-bridge.mjs'
    export const snap={pages:[],catalog:{projects:[]}},receipt={snapshot:snap,mode:'done'},calls=[]
    export async function dispatchHubAction(name,input) {
      calls.push(name)
      if (input.switchBinding) config.hubUrl='https://other.invalid'
      return ['mindflow.queue','mindflow.stopNode','mindflow.spawnSubagent','mindflow.createCanvasFileNode'].includes(name) ? receipt : snap
    }
  `)
  mock('mobile-gateway','export const mobileName="mobile",createMobileGateway=opts=>({stop(){},manage:()=>opts.dispatch("mindflow.getSnapshot",{})})')
  const dashboard=await import(pathToFileURL(home+'/dashboard-server.mjs'))
  const {snap,receipt,calls}=await import(pathToFileURL(home+'/action-router.mjs'))
  const {url}=await dashboard.ensureDashboardServer({preferredPort:0,onMountChange(){}})
  t.after(()=>dashboard.stopDashboardServer())
  async function call(headers={},input={},name='mindflow.getSnapshot') {
    const res=await fetch(url+'/api/request',{method:'POST',headers:{origin:url,'content-type':'application/json',...headers},
      body:JSON.stringify({name,input})})
    const result=await res.json()
    assert.equal(result.ok,true)
    return result.output
  }
  const pc=await call()
  assert.deepEqual(pc.desktopProjects,[{...row,desktopOnly:true}])
  const source=fs.readFileSync(new URL('../mindflow-ui/projects.js',import.meta.url),'utf8')
  const groups=vm.runInNewContext(source+'\nprojectGroups')(pc)
  assert.equal(groups[0].label,row.groupName)
  assert.equal(groups[0].items[0].label,row.title)
  assert.equal(groups[0].items[0].project.desktopOnly,true)
  assert.deepEqual(pc.catalog.projects,[])
  assert.deepEqual(snap,{pages:[],catalog:{projects:[]}})
  for (const headers of [{origin:''},{via:'proxy'},{'x-forwarded-for':'127.0.0.1'},
      {'x-real-ip':'127.0.0.1'},{authorization:'fixture'},{'x-mindflow-desktop':'1'}]) {
    assert.deepEqual(await call(headers),snap)
    assert.deepEqual(await call(headers,{op:'layout'},'mindflow.mutate'),snap)
    assert.deepEqual(await call(headers,{op:'resume'},'mindflow.queue'),receipt)
  }
  assert.deepEqual(await call({},{forceCatalog:true}),pc)
  assert.deepEqual(await call({},{refreshDirect:true}),pc)
  for (const name of ['mindflow.mutate','mindflow.runNode','feishu.addUrl'])
    assert.deepEqual(await call({},{},name),pc)
  for (const name of ['mindflow.queue','mindflow.stopNode','mindflow.spawnSubagent','mindflow.createCanvasFileNode'])
    assert.deepEqual(await call({},{},name),{snapshot:pc,mode:'done'})
  assert.deepEqual(receipt,{snapshot:{pages:[],catalog:{projects:[]}},mode:'done'})
  snap.pages.push({mergedProjects:[JSON.stringify(['pc',row.workDir+'/'])]})
  assert.deepEqual((await call({},{op:'mergePage'},'mindflow.mutate')).desktopProjects,[])
  assert.deepEqual((await call()).desktopProjects,[])
  assert.deepEqual((await call({},{},'mindflow.queue')).snapshot.desktopProjects,[])
  assert.equal(snap.desktopProjects,undefined)
  snap.pages.pop()
  assert.deepEqual(await call(),pc)
  assert.deepEqual(await call({'sec-fetch-site':'same-origin'},{op:'status'},'mobile'),snap)
  assert.deepEqual(await call({},{},'mindflow.readChat'),snap)
  assert.deepEqual(await call({},{switchBinding:true},'mindflow.mutate'),snap)
  write([])
  const before=calls.length
  assert.deepEqual(await call({},{op:'resume'},'mindflow.queue'),receipt)
  assert.deepEqual(calls.slice(before),['mindflow.queue'])
  write([row])
  snap.remoteUnavailable=true
  assert.deepEqual(await call(),snap)
})
