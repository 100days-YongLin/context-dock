import test from 'node:test'
import {png,jpeg} from './photo-fixture.mjs'
import assert from 'node:assert/strict'
import {once} from 'node:events'
import {execFileSync} from 'node:child_process'
import {createServer} from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {setTimeout as wait} from 'node:timers/promises'

async function codexFixture() {
  const fs=require('node:fs')
  const send=packet=>console.log(JSON.stringify({jsonrpc:'2.0',...packet}))
  for await(const line of require('node:readline').createInterface({input:process.stdin})) {
    const {method,id,params}=JSON.parse(line)
    if (id==null) continue
    if (process.env.MINDFLOW_WORKER_PROJECTS || process.env.MINDFLOW_TOKEN) process.exit(1)
    if (method==='initialize') send({id,result:{}})
    if (method.startsWith('thread/') || method==='turn/start') {
      fs.appendFileSync(process.env.HOME+'/calls',JSON.stringify({method,params,cwd:process.cwd()})+'\n')
    }
    if (method.startsWith('thread/')) send({id,result:{thread:{id:'native'}}})
    if (method==='turn/start') {
      send({method:'item/completed',params:{threadId:'native',turnId:'turn',item:{type:'agentMessage',id:'m',text:'fixture done'}}})
      send({id,result:{turn:{id:'turn',status:'completed'}}})
    }
  }
}

const node={id:'task',title:'Sample',runtime:'direct',agent:'codex',model:'default',prompt:'请查看图片'}
async function fixture(t) {
  const home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'mf-embedded-')))
  const vault=home+'/vault',source=home+'/source',dest=home+'/dest'
  for(const dir of [vault,source,dest]) fs.mkdirSync(dir)
  const env={...process.env}
  Object.assign(process.env,{HOME:home,PATH:home,CONTEXT_DOCK_VAULT:vault,ORCA_USER_DATA_PATH:home+'/profile',
    CONTEXT_DOCK_DISABLE_ORCA_DB:'1',ORCA_CLI_COMMAND:home+'/orca',MINDFLOW_TEST_CODEX:'1',
    CODEX_BIN:home+'/codex',CODEX_HOME:home+'/.codex',MINDFLOW_TEST_DIRECT_CATALOG:'0',
    MINDFLOW_WORKER_PROJECTS:JSON.stringify({source,dest}),MINDFLOW_TOKEN:'fixture'})
  t.after(()=>{
    for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key]
    Object.assign(process.env,env)
    fs.rmSync(home,{recursive:true,force:true})
  })
  fs.writeFileSync(home+'/codex','#!'+process.execPath+'\n('+codexFixture.toString()+')()',{mode:0o700})
  fs.writeFileSync(home+'/orca','#!'+process.execPath+'\n'+`
    const sid='11111111-1111-4111-8111-111111111111'
    const result=process.argv[3]==='list'?{agents:[{orcaSessionId:sid,agent:'codex',worktreeId:'repo::'+process.env.HOME+'/source',state:'done'}]}:
      process.argv[3]==='read'?{orcaSessionId:sid,state:'done',entries:[{role:'assistant',text:'source response'}]}:{}
    console.log(JSON.stringify({ok:true,result}))
  `,{mode:0o700})
  const git=(...args)=>execFileSync('/usr/bin/git',args,{cwd:source,env:{HOME:home,PATH:'/usr/bin:/bin',GIT_CONFIG_NOSYSTEM:'1'}})
  git('init','-q','--template=')
  fs.writeFileSync(source+'/sample','fixture')
  git('add','.')
  const uploads=[],jobs=[],targets=[],results=new Map(),keys=new Set()
  let beat
  const server=createServer(async(req,res)=>{
    let raw=''
    for await (const chunk of req) raw+=chunk
    const body=raw && JSON.parse(raw)
    if (req.url.endsWith('/heartbeat')) {
      beat=body
      keys.add(req.headers['x-mindflow-desktop'])
    }
    if (req.url.endsWith('/projectSync')) {
      assert.ok(req.headers.authorization==='Bearer fixture')
      uploads.push(body)
    }
    if (req.url.endsWith('/result')) results.set(body.jobId,body)
    if (req.url.includes('/poll')) await wait(50)
    res.end(JSON.stringify({ok:true,projectSync:targets,jobs:req.url.endsWith('/heartbeat')?jobs.splice(0):[]}))
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  fs.writeFileSync(vault+'/remote-hub.json',JSON.stringify({hubUrl:'http://127.0.0.1:'+server.address().port,
    token:'fixture',workerId:'macbook',enabled:true}))
  const bridge=await import('../context-dock-plugin/src/remote-hub-bridge.mjs?fixture='+path.basename(home))
  t.after(()=>{bridge.stopEmbeddedRemoteWorker();server.closeAllConnections();server.close()})
  await bridge.syncEmbeddedRemoteWorker(vault)
  const pulse=()=>bridge.triggerEmbeddedHeartbeat(vault)
  async function until(done) {
    for(let i=0;i<60;i++){
      await pulse()
      if(done()) return
      await wait(30)
    }
    assert.fail('embedded heartbeat timeout')
  }
  let seq=0
  async function dispatch(type,payload) {
    const jobId='job-'+(++seq)
    jobs.push({type,payload,jobId})
    await until(()=>results.has(jobId))
    return results.get(jobId)
  }
  const calls=()=>fs.readFileSync(home+'/calls','utf8').trim().split('\n').map(JSON.parse)
  return {vault,home,source,dest,bridge,keys,uploads,targets,until,dispatch,calls,pulse,get beat(){return beat}}
}

test('one desktop connector advertises grants, syncs history, restores, resumes and respects revocation',async t=>{
  const f=await fixture(t)
  const {source,dest}=f
  assert.deepEqual(f.beat.capabilities.snapshotProjects,['source','dest'])
  assert.equal(f.beat.capabilities.projectSync,true)
  assert.equal(f.beat.projects.find(p=>p.id==='source').workDir,source)
  await f.bridge.syncEmbeddedRemoteWorker(f.vault)
  const row={pageId:'canvas',nodeId:'task',orcaSessionId:'11111111-1111-4111-8111-111111111111',workDir:source}
  f.targets.push({...row,projectId:'dest'},{...row,orcaSessionId:'wrong'},row)
  await f.until(()=>f.uploads.length>=2)
  assert.equal(f.uploads[0].chat.entries[0].text,'source response')
  const snapshot=f.uploads[1].snapshot
  assert.equal(f.uploads.length,2)
  assert.equal(f.keys.size,1)
  assert.equal((await f.dispatch('projectSnapshot',{projectId:'source',workDir:source})).result.snapshot.id,snapshot.id)
  assert.equal((await f.dispatch('projectSnapshot',{projectId:'dest',workDir:source})).ok,false)
  const payload={node,requestId:'takeover',projectSnapshot:{snapshot,context:'fixture',projectId:'dest'}}
  const result=await f.dispatch('direct:snapshot',payload)
  assert.equal(result.ok,true,result.error)
  const {execWorkDir:cwd,orcaSessionId:sid}=result.result
  assert.ok(cwd.startsWith(dest+'/'))
  assert.equal(fs.readFileSync(cwd+'/sample','utf8'),'fixture')
  const done=()=>f.beat.agents.some(a=>a.orcaSessionId===sid && a.state==='done')
  await f.until(done)
  f.targets.splice(0,f.targets.length,{...row,workDir:cwd,orcaSessionId:sid,projectId:'dest'})
  await f.until(()=>f.uploads.some(item=>item.projectId==='dest' && item.chat?.entries.at(-1)?.text==='fixture done'))
  const next={requestId:'mobile:phone:resume',node:{...node,orcaSessionId:sid,prompt:'follow'},workDir:source,images:[png]}
  const follow=await f.dispatch('direct:runNode',next)
  assert.equal(follow.result.execWorkDir,cwd)
  await f.until(done)
  const calls=f.calls()
  assert.ok(calls.every(c=>c.cwd===cwd))
  assert.deepEqual(calls.filter(c=>c.method.startsWith('thread/')).map(c=>c.params.config.mcp_servers.context_dock.enabled),[false,false])
  assert.equal(calls.at(-1).params.input[1].type,'localImage')
  assert.equal(fs.readFileSync(calls.at(-1).params.input[1].path).toString('base64'),png.dataUrl.split(',')[1])
  delete process.env.MINDFLOW_WORKER_PROJECTS
  await f.pulse()
  assert.equal(f.beat.capabilities.snapshotProjects,undefined)
  assert.equal(f.beat.capabilities.projectSync,undefined)
  assert.equal((await f.dispatch('direct:runNode',next)).ok,false)
  assert.equal((await f.dispatch('direct:snapshot',payload)).ok,false)
  assert.equal(f.calls().length,calls.length)
})

test('embedded cross-device first turn delivers the selected image to native Codex',async t=>{
  const f=await fixture(t)
  const {snapshot}=(await f.dispatch('projectSnapshot',{projectId:'source',workDir:f.source})).result
  const images=[png,jpeg(),png,jpeg(21)]
  const job={node,requestId:'first-image',projectSnapshot:{snapshot,context:'fixture',projectId:'dest'},images}
  const rejected=await f.dispatch('direct:snapshot',{...job,projectSnapshot:{...job.projectSnapshot,projectId:'unknown'}})
  assert.equal(rejected.ok,false)
  assert.equal((await f.dispatch('direct:snapshot',{...job,images:[...images,png]})).ok,false)
  assert.ok(!fs.existsSync(f.home+'/calls'))
  assert.ok(!fs.existsSync(f.home+'/.mindflow-mobile-images'))
  const result=await f.dispatch('direct:snapshot',job)
  assert.equal(result.ok,true,result.error)
  await f.until(()=>f.beat.agents.some(a=>a.orcaSessionId===result.result.orcaSessionId && a.state==='done'))
  const turns=f.calls().filter(c=>c.method==='turn/start')
  assert.equal(turns.length,1)
  const [text,...locals]=turns[0].params.input
  assert.match(text.text,/请查看图片/)
  assert.doesNotMatch(text.text,/data:image|mindflow-mobile-images/)
  const {deliveryRule}=await import('../mindflow-hub/prompt-decoder.mjs')
  assert.deepEqual(locals.pop(),{type:'text',text:deliveryRule(),text_elements:[]})
  assert.equal(locals.length,images.length)
  for (const [i,local] of locals.entries()) {
    assert.equal(local.type,'localImage')
    assert.equal(fs.readFileSync(local.path).toString('base64'),images[i].dataUrl.split(',')[1])
  }
})

test('invalid grants do not start a second poller and normal first turns keep their image',async t=>{
  const f=await fixture(t)
  process.env.MINDFLOW_WORKER_PROJECTS='invalid'
  const status=await f.bridge.syncEmbeddedRemoteWorker(f.vault)
  assert.equal(status.connected,false)
  assert.match(status.lastError,/项目配置/)
  assert.equal(f.keys.size,1)
  delete process.env.MINDFLOW_WORKER_PROJECTS
  await Promise.all([f.pulse(),f.pulse()])
  assert.equal(f.keys.size,2)
  assert.equal(f.beat.capabilities.snapshotProjects,undefined)
  const first=await f.dispatch('direct:runNode',{node,requestId:'mobile:phone:initial',workDir:f.source,images:[png]})
  assert.equal(first.ok,true,first.error)
  await f.until(()=>f.beat.agents.some(a=>a.orcaSessionId===first.result.orcaSessionId && a.state==='done'))
  const turns=f.calls().filter(c=>c.method==='turn/start')
  assert.equal(turns.length,1)
  assert.equal(turns[0].params.input[1].type,'localImage')
  assert.equal(fs.readFileSync(turns[0].params.input[1].path).toString('base64'),png.dataUrl.split(',')[1])
})
