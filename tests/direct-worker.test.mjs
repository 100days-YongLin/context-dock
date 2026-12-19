import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {once} from 'node:events'
import {setTimeout as delay} from 'node:timers/promises'
import {pathToFileURL} from 'node:url'
import {createStandaloneHub} from '../mindflow-hub/server.mjs'
import {wireJob,workerJob,taskSettings} from '../mindflow-hub/direct-worker.mjs'

const provider=`
export const directCapabilities=()=>({codex:true,antigravity:true})
export async function runProvider({agent,providerId,cwd,onSession,onEvent,onQuestion,prompt,signal}) {
  onSession(providerId || 'private-id')
  if (prompt.endsWith('hold')) return new Promise(resolve=>signal.addEventListener('abort',resolve))
  const text=prompt==='ask' ? await onQuestion({title:'Continue?',options:['No','Yes']})
    : [agent,providerId?'resume':'launch',cwd].join('|')
  onEvent({kind:'message',role:'assistant',text})
}`

test('direct jobs fail closed on old workers, invalid engines and conflicting bindings',()=>{
  const node={runtime:'direct',agent:'codex'}
  const job={type:'runNode',payload:{node}}
  assert.throws(()=>wireJob(job,{}),/更新/)
  assert.throws(()=>wireJob(job,{directEngines:{codex:false}}),/直连/)
  const routed=wireJob(job,{directEngines:{codex:true}})
  assert.notEqual(routed.type,'runNode')
  assert.equal(workerJob(routed),'runNode')
  node.orcaSessionId='legacy'
  assert.throws(()=>workerJob(routed),/接力/)
  assert.throws(()=>taskSettings({runtime:'other'}))
  assert.equal(taskSettings({},{}).runtime,'orca')
})

for (const embedded of [false,true]) test((embedded?'embedded':'standalone')+' direct Worker without Orca',async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'direct-worker-'))
  const vaultDir=path.join(root,'vault'),cwd=path.join(root,'empty repo')
  fs.mkdirSync(vaultDir)
  fs.mkdirSync(cwd)
  const env={...process.env}
  Object.assign(process.env,{HOME:root,CONTEXT_DOCK_VAULT:vaultDir,ORCA_CLI_COMMAND:path.join(root,'missing'),
    CONTEXT_DOCK_DISABLE_ORCA_DB:'1',ORCA_USER_DATA_PATH:path.join(root,'profile')})
  t.after(()=>{
    for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key]
    Object.assign(process.env,env)
    fs.rmSync(root,{recursive:true,force:true})
  })
  assert.equal(os.homedir(),root)
  // Exercise both connectors against the same sources, without rebuilding the checkout.
  for (const dir of ['context-dock-plugin/src','mindflow-hub']) {
    const from=new URL('../'+dir+'/',import.meta.url)
    const dest=path.join(root,dir)
    fs.mkdirSync(dest,{recursive:true})
    for (const file of fs.readdirSync(from).filter(f=>f.endsWith('.mjs'))) {
      fs.copyFileSync(new URL(file,from),path.join(dest,file))
      if (dir==='mindflow-hub' && file.startsWith('direct-'))
        fs.copyFileSync(new URL(file,from),path.join(root,'context-dock-plugin/src',file))
    }
  }
  const base=path.join(root,embedded?'context-dock-plugin/src':'mindflow-hub')
  fs.writeFileSync(path.join(base,'direct-provider.mjs'),provider)
  const legacy={id:'old',host:'fixture',agent:'codex',orcaSessionId:'legacy',queuePaused:true,
    messageQueue:[{id:'q_preserved',text:'unsent'}],outputs:[],inputs:[]}
  fs.writeFileSync(path.join(root,'hub-state.json'),JSON.stringify({activePageId:'p',pages:[{id:'p',title:'test',nodes:[legacy]}]}))
  const {server}=createStandaloneHub({dataDir:root,authToken:'fixture'})
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  const hubUrl='http://127.0.0.1:'+server.address().port
  const config={hubUrl,workerId:'fixture',workerName:'test',token:'fixture',enabled:true}
  let stop,heartbeat
  t.after(()=>{stop?.();server.closeAllConnections();server.close()})
  if (embedded) {
    fs.writeFileSync(path.join(vaultDir,'remote-hub.json'),JSON.stringify(config))
    const bridge=await import(pathToFileURL(path.join(base,'remote-hub-bridge.mjs')))
    stop=bridge.stopEmbeddedRemoteWorker
    heartbeat=()=>bridge.triggerEmbeddedHeartbeat(vaultDir)
    await bridge.syncEmbeddedRemoteWorker(vaultDir)
  } else {
    const {startMindflowWorkerConnector}=await import(pathToFileURL(path.join(base,'worker-agent.mjs')))
    const worker=startMindflowWorkerConnector({...config,vaultDir})
    stop=worker.stop
    heartbeat=worker.triggerHeartbeat
    await heartbeat()
  }
  async function api(name,input={}) {
    const result=await fetch(hubUrl+'/api/request',{method:'POST',headers:{authorization:'Bearer fixture'},
      body:JSON.stringify({name:'mindflow.'+name,input}),signal:AbortSignal.timeout(5000)}).then(r=>r.json())
    if (!result.ok) throw Error(result.error)
    assert.ok(!JSON.stringify(result).includes('private-id'))
    return result.output
  }
  const mutate=(op,data)=>api('mutate',{op,payload:{pageId:'p',...data}})
  const view=s=>s.pages[0].nodes
  const target={pageId:'p',nodeId:'node_direct1'}
  const run=(promptOverride,extra)=>api('runNode',{...target,promptOverride,...extra})
  const wait=async state=>{
    for (let i=0;i<50;i++) {
      await heartbeat()
      const chat=await api('readChat',target)
      if (chat.state===state) return chat
      if (i===49) t.diagnostic([chat.state,chat.entries.at(-1).text].join(' '))
      await delay(30)
    }
    assert.fail('expected '+state)
  }
  assert.deepEqual((await api('getSnapshot')).catalog.hosts[0].directEngines,{codex:true,antigravity:true})
  await assert.rejects(mutate('updateNode',{nodeId:'old',runtime:'direct'}),/新建/)
  await mutate('addNode',{...target,host:'fixture',runtime:'direct',agent:'codex',model:'default',workDir:cwd})
  const first=await run('hello',{images:[{dataUrl:'data:image/png;base64,iVBORw0KGgo='}],
    files:[{name:'fixture.txt',dataUrl:'data:text/plain;base64,YWJj'}]})
  const sid=view(first)[1].orcaSessionId
  assert.match(sid,/^.{8}-.{4}-8/)
  const chat=await wait('done')
  assert.equal(chat.entries.at(-1).text,'codex|launch|'+cwd)
  assert.match(chat.entries[0].text,/fixture.txt/)
  assert.ok(fs.existsSync(chat.entries[0].images[0].path))
  assert.ok(fs.existsSync(path.join(vaultDir,'sessions','structured-agent-session-'+sid)))
  assert.equal(view(await run('continue'))[1].orcaSessionId,sid)
  assert.equal((await wait('done')).entries.at(-1).text,'codex|resume|'+cwd)
  await run('ask')
  const {pendingQuestion}=await wait('waiting')
  const answer={answerQuestion:true,expectedSessionId:sid,questionId:pendingQuestion.id}
  await assert.rejects(run('Yes',{...answer,questionId:'stale'}),/变化/)
  assert.equal((await run('Yes',answer)).answerDelivery,'confirmed')
  assert.equal((await wait('done')).entries.at(-1).text,'Yes')
  await api('queue',{...target,op:'enqueue',itemId:'q_direct_a',text:'queued'})
  for (let i=0;i<60 && view(await api('getSnapshot'))[1].messageQueue?.length;i++) await delay(20)
  assert.equal((await wait('done')).entries.filter(e=>e.text==='queued').length,1)
  const child=await api('spawnSubagent',{pageId:'p',parentNodeId:target.nodeId,agent:'antigravity',model:'default',prompt:'child'})
  assert.equal(child.runtime,'direct')
  assert.equal(child.agent,'antigravity')
  assert.notEqual(child.orcaSessionId,sid)
  await run('hold')
  await api('stopNode',{...target,expectedSessionId:sid})
  await wait('interrupted')
  const handoff={pageId:'p',nodeId:'node_handoff'}
  await mutate('addNode',{...handoff,parentId:'old',runtime:'direct',agent:'codex',host:'fixture',workDir:path.join(root,'missing')})
  await assert.rejects(api('runNode',{...handoff,promptOverride:'test'}),/目录不可用/)
  const next=await api('runNode',{...handoff,promptOverride:'handoff',targetWorkDir:cwd})
  const created=view(next).find(n=>n.id===handoff.nodeId)
  assert.equal(created.workDir,cwd)
  assert.equal(created.model,'default')
  assert.equal(created.parentId,'old')
  assert.match(created.orcaSessionId,/^.{8}-.{4}-8/)
  await assert.rejects(api('focusNative',handoff),/直连/)
  await assert.rejects(api('runNode',{...handoff,runtime:'orca',promptOverride:'wrong'}),/运行方式/)
  const [old,current]=view(await api('getSnapshot'))
  assert.equal(old.orcaSessionId,'legacy')
  assert.deepEqual(old.messageQueue,legacy.messageQueue)
  assert.equal(current.orcaSessionId,sid)
})
