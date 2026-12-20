import test from 'node:test'
import assert from 'node:assert/strict'
import {once} from 'node:events'
import {createHash} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {createStandaloneHub} from '../mindflow-hub/server.mjs'
import {createProjectSync} from '../mindflow-hub/project-sync.mjs'

const sid='11111111-1111-8111-8111-111111111111'
const target={pageId:'page',nodeId:'task',expectedSessionId:sid}
const config={...target,workerId:'mini',model:'fixture',effort:'high'}
const binding={pageId:'page',nodeId:'task',orcaSessionId:sid,workerId:'src',projectId:'demo'}
const chat=ordinal=>({orcaSessionId:sid,state:'done',epoch:'e',updatedAt:ordinal,
  entries:[{kind:'message',role:'user',ordinal,text:'turn '+ordinal}]})
function snapshot(text) {
  const body={version:1,files:[{path:'main',executable:false,base64:Buffer.from(text).toString('base64')}]}
  return {...body,id:createHash('sha256').update(JSON.stringify(body)).digest('hex')}
}

async function fixture(t) {
  const dataDir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'sync-recovery-')))
  const workDir=path.join(dataDir,'source')
  fs.mkdirSync(workDir)
  const node={id:'task',host:'src',launchedHost:'src',orcaSessionId:sid,agent:'codex',runtime:'direct',
    workDir,model:'fixture',inputs:[],outputs:[]}
  const file=path.join(dataDir,'hub-state.json')
  fs.writeFileSync(file,JSON.stringify({pages:[{id:'page',nodes:[node]}]}))
  let server
  async function close() {
    if (!server) return
    server.closeAllConnections()
    await new Promise(resolve=>server.close(resolve))
  }
  t.after(async()=>{await close();fs.rmSync(dataDir,{recursive:true,force:true})})
  async function restart() {
    await close()
    server=createStandaloneHub({dataDir,authToken:'fixture'}).server
    server.listen(0,'127.0.0.1')
    await once(server,'listening')
  }
  await restart()
  async function api(route,body) {
    const response=await fetch('http://127.0.0.1:'+server.address().port+'/api/'+route,{
      method:'POST',headers:{authorization:'Bearer fixture'},body:JSON.stringify(body),signal:AbortSignal.timeout(3000)})
    return response.json()
  }
  const call=(op,input=config)=>api('request',{name:'mindflow.'+op,input})
  const beat=(workerId='src')=>api('worker/heartbeat',{workerId,
    agents:workerId==='src'?[{orcaSessionId:sid,state:'done',agent:'codex',runtime:'direct',updatedAt:100}]:[],
    capabilities:{projectSync:true,snapshotProjects:['demo'],directEngines:{codex:true},directStatus:{codex:'ready'},
      directModels:{codex:[{id:'fixture',efforts:['high']}]},accessLimit:true,accessMode:'default'}})
  const sync=body=>api('worker/projectSync',{...binding,...body})
  const row=()=>Object.values(JSON.parse(fs.readFileSync(file)).projectBindings)[0]
  return {beat,sync,row,call,restart,workDir}
}

test('legacy split upload invalidates a pinned checkout through idle heartbeats and restart',async t=>{
  const {beat,sync,call,restart,row}=await fixture(t)
  await beat()
  await beat('mini')
  assert.ok((await sync({chat:chat(1),snapshot:snapshot('old')})).ok)
  assert.ok((await call('configureExecution')).ok)
  assert.ok((await sync({chat:chat(2)})).ok)
  assert.equal(row().id,undefined)
  assert.equal((await sync({snapshot:{...snapshot('new'),id:'0'.repeat(64)}})).ok,false)
  await beat()
  assert.equal(row().idle,false)
  assert.equal((await call('configureExecution')).ok,false)
  await restart()
  await beat('mini')
  const history=await call('readChat',target)
  assert.ok(history.output.entries.some(e=>e.text==='turn 2'))
  assert.equal((await call('configureExecution')).ok,false)
  assert.equal((await call('runNode',{...target,promptOverride:'continue'})).ok,false)
  assert.deepEqual((await beat('mini')).jobs,[])
  await beat()
  assert.ok((await sync({snapshot:snapshot('new')})).ok)
  assert.equal(row().id,snapshot('new').id)
  assert.ok((await call('configureExecution')).ok)
})

test('a delayed snapshot cannot complete a newer chat, including after restart',async t=>{
  const {beat,sync,row,restart}=await fixture(t)
  await beat()
  const begin=(n,text)=>sync({chat:{...chat(n),snapshotId:snapshot(text).id}})
  assert.equal((await begin(1,'old')).snapshotReady,false)
  assert.equal((await begin(2,'new')).snapshotReady,false)
  await restart()
  await beat()
  assert.equal((await sync({snapshot:snapshot('old')})).ok,false)
  assert.equal(row().id,undefined)
  assert.ok((await sync({snapshot:snapshot('new')})).ok)
  assert.equal((await sync({snapshot:snapshot('old')})).ok,false)
  assert.equal(row().id,snapshot('new').id)
})

test('fresh scan confirms unchanged bytes, dropped file upload blocks takeover until retry',async t=>{
  const {beat,sync,workDir,row,call}=await fixture(t)
  const git=(...args)=>execFileSync('git',args,{cwd:workDir,env:{PATH:'/usr/bin:/bin',HOME:workDir,GIT_CONFIG_NOSYSTEM:'1'}})
  git('init','--template=','-q')
  fs.writeFileSync(path.join(workDir,'main'),'first')
  git('add','main')
  let turn=1,drop=false
  const sent=[]
  const worker=createProjectSync({workerId:'src',projects:{demo:workDir},readChat:async()=>chat(turn),
    post:async(_,body)=>{
      sent.push(body)
      if (drop && body.snapshot) throw Error('connection closed')
      return sync(body)
    }})
  t.after(worker.close)
  const scan=async()=>worker.observe((await beat()).projectSync)
  await beat('mini')
  await scan()
  const first=row().id
  assert.ok(first)
  turn++
  await scan()
  assert.equal(sent.at(-1).chat.snapshotId,first)
  assert.equal(row().id,first)
  drop=true
  fs.writeFileSync(path.join(workDir,'main'),'second')
  await scan()
  assert.equal(row().id,undefined)
  assert.equal((await call('configureExecution')).ok,false)
  drop=false
  await scan()
  assert.equal(row().id,snapshot('second').id)
  assert.ok((await call('configureExecution')).ok)
  const index=path.join(workDir,'.git','index')
  const original=fs.readFileSync(index)
  fs.writeFileSync(index,'invalid fixture index')
  await scan()
  assert.equal(row().id,undefined)
  fs.writeFileSync(index,original)
  await scan()
  assert.equal(row().id,snapshot('second').id)
  assert.equal(sent.at(-1).chat.snapshotId,row().id)
})
