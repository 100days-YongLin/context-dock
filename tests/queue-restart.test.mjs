import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {pathToFileURL} from 'node:url'
import {setTimeout as delay} from 'node:timers/promises'
import {createMessageQueue} from '../mindflow-hub/queue.mjs'
import {fixtureCatalog} from './direct-device-fixture.mjs'

const ids={pageId:'p',nodeId:'n'}
const input={...ids,op:'enqueue',itemId:'q_client_00001',text:'once'}
function temp(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'queue-restart-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  return dir
}
function fixture(t) {
  const dir=temp(t)
  let state={pages:[{id:'p',nodes:[{id:'n'},{id:'other'}]}]}
  const read=()=>structuredClone(state)
  const save=fn=>state=fn(read())
  const calls=[]
  const open=overrides=>createMessageQueue({dir,read,save,send:async(_,id)=>calls.push(id),...overrides})
  return {open,read,save,calls,node:()=>read().pages[0].nodes[0]}
}

for (const action of ['sendNow','withdraw','remove']) test('delayed enqueue cannot resurrect an item after '+action+' and restart',async t=>{
  const {open,node,calls,read}=fixture(t)
  const queue=open()
  await queue.mutate(input)
  await queue.mutate({...input,op:action})
  const restarted=open()
  await restarted.mutate(input)
  await restarted.deliver(input)
  assert.deepEqual(calls,action==='sendNow'?[input.itemId]:[])
  assert.equal(node().messageQueue.length,0)
  assert.doesNotMatch(JSON.stringify(read()),/once/)
  await assert.rejects(restarted.mutate({...input,nodeId:'other'}),/占用/)
})

test('two writers observing the same old graph cannot append duplicate IDs',async t=>{
  const {open,node,read}=fixture(t)
  const old=read()
  const other=open({read:()=>structuredClone(old)})
  await open().mutate(input)
  await other.mutate(input)
  assert.equal(node().messageQueue.length,1)
  assert.equal(node().queueRevision,1)
})

test('a delayed retry of the previous message cannot release a stopped queue',async t=>{
  const {open,node,calls}=fixture(t)
  const q=open()
  const later={...input,itemId:'q_client_00002',text:'later'}
  await q.mutate(input)
  await q.deliver(input)
  calls.length=0
  await q.mutate(later)
  q.setPaused(ids,true)
  const next=open()
  await next.mutate(input)
  await next.deliver(later)
  assert.equal(node().queuePaused,true)
  assert.deepEqual(calls,[])
  await next.mutate({...ids,op:'resume'})
  await next.deliver(later)
  assert.deepEqual(calls,[later.itemId])
})

test('overlapping consumers and a lost receipt leave one protected attempt',async t=>{
  const {open,node,calls}=fixture(t)
  const gate=Promise.withResolvers()
  const first=open({send:async()=>{calls.push('attempt');await gate.promise;throw Error('timeout')}})
  await first.mutate(input)
  const sending=assert.rejects(first.deliver(input),/timeout/)
  await assert.rejects(open().deliver(input),/正在发送/)
  gate.resolve()
  await sending
  const restarted=open()
  await restarted.mutate({...ids,op:'resume'})
  await restarted.deliver(input)
  assert.ok(node().messageQueue[0].sendError)
  assert.deepEqual(calls,['attempt'])
})

test('local Dashboard drains a restored root queue without an open tab or bot',async t=>{
  const home=temp(t),src=path.join(home,'src'),root=path.join(home,'vault')
  const env=process.env
  process.env={...env,HOME:home,PATH:'/usr/bin:/bin',CONTEXT_DOCK_VAULT:root,ORCA_CLI_COMMAND:path.join(home,'missing'),
    ORCA_USER_DATA_PATH:path.join(home,'profile'),CONTEXT_DOCK_DISABLE_ORCA_DB:'1'}
  let dashboard
  t.after(()=>{dashboard?.stopDashboardServer();process.env=env})
  fs.mkdirSync(src)
  fs.mkdirSync(root)
  const plugin=new URL('../context-dock-plugin/src/',import.meta.url)
  for (const file of fs.readdirSync(plugin).filter(name=>name.endsWith('.mjs')))
    fs.copyFileSync(new URL(file,plugin),path.join(src,file))
  fixtureCatalog(src)
  fs.writeFileSync(path.join(src,'direct-provider.mjs'),`
    import fs from 'node:fs'
    export const directCapabilities=()=>({codex:true,antigravity:false})
    export async function runProvider({cwd,onSession,onEvent}) {
      fs.appendFileSync(cwd+'/calls','sent\\n')
      onSession('fixture')
      onEvent({kind:'message',role:'assistant',text:'done'})
    }`)
  const node={id:'n',host:'local',agent:'codex',runtime:'direct',model:'default',workDir:home,inputs:[],outputs:[],
    messageQueue:[{id:input.itemId,text:'once'}]}
  const graph=path.join(root,'mindflow.json')
  fs.writeFileSync(graph,JSON.stringify({activePageId:'p',pages:[{id:'p',workDir:home,nodes:[node]}]}))
  dashboard=await import(pathToFileURL(path.join(src,'dashboard-server.mjs')))
  await dashboard.ensureDashboardServer({preferredPort:0})
  const current=()=>JSON.parse(fs.readFileSync(graph,'utf8')).pages[0].nodes[0]
  for (let i=0;i<150 && (current().messageQueue.length || !fs.existsSync(home+'/calls'));i++) await delay(50)
  assert.deepEqual(current().messageQueue,[])
  assert.equal(fs.readFileSync(home+'/calls','utf8'),'sent\n')
})
