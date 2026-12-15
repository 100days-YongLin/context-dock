import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {once} from 'node:events'

test('Codex Desktop stays manual on the local Dashboard and its authenticated worker bridge',
  {skip:!fs.existsSync('/usr/bin/sqlite3')},async t=>{
  const home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'desktop-routing-')))
  const env={...process.env},vault=home+'/vault',dir=home+'/.codex',hub=home+'/hub'
  for(const folder of [dir,vault,hub]) fs.mkdirSync(folder)
  const cli=home+'/orca'
  fs.writeFileSync(cli,`#!/bin/sh
echo "$1 $2" >> "$0.calls"
echo '{}'
`,{mode:0o700})
  execFileSync(cli,['--version'],{timeout:30000})
  Object.assign(process.env,{HOME:home,CONTEXT_DOCK_VAULT:vault,CODEX_HOME:dir,ORCA_USER_DATA_PATH:home+'/profile',ORCA_CLI_COMMAND:cli})
  delete process.env.CONTEXT_DOCK_DISABLE_ORCA_DB
  delete process.env.ORCA_PLUGIN_CHECK
  t.after(()=>{process.env=env;fs.rmSync(home,{recursive:true,force:true})})
  const id=randomUUID(),sid='codex-native:'+id,second=randomUUID()
  const db=(name,sql)=>execFileSync('/usr/bin/sqlite3',[dir+'/'+name+'.sqlite',sql])
  db('state_5',`CREATE TABLE threads(id,name,title,cwd,model,updated_at_ms,originator,source,archived);
    INSERT INTO threads VALUES('${id}',null,'Thread','/sample','gpt',1,'Codex Desktop','vscode',0),
      ('${second}',null,'Second','/sample','gpt',1,'Codex Desktop','vscode',0);`)
  db('thread_history_1',`CREATE TABLE thread_turns(thread_id,turn_id,status,started_at,completed_at,duration_ms,error_json,rollout_ordinal);
    CREATE TABLE thread_items(thread_id,rollout_ordinal,item_type,item_json,turn_id);
    INSERT INTO thread_turns VALUES('${id}','r','completed',1,2,1000,null,1);
    INSERT INTO thread_items VALUES('${id}',1,'agentMessage','{"text":"result"}','r');`)
  const graph=JSON.stringify({activePageId:'p',pages:[{id:'p',title:'Test',nodes:[]},{id:'other',title:'Other',nodes:[]}]})
  fs.writeFileSync(vault+'/mindflow.json',graph)
  fs.writeFileSync(hub+'/hub-state.json',graph)
  const {ensureDashboardServer,stopDashboardServer}=await import('../context-dock-plugin/src/dashboard-server.mjs')
  const {createStandaloneHub}=await import('../mindflow-hub/server.mjs')
  const {syncEmbeddedRemoteWorker,stopEmbeddedRemoteWorker,triggerEmbeddedHeartbeat}=await import('../context-dock-plugin/src/remote-hub-bridge.mjs')
  const {server}=createStandaloneHub({dataDir:hub,authToken:'test'})
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(()=>{stopEmbeddedRemoteWorker();stopDashboardServer();server.closeAllConnections();server.close()})
  const hubUrl='http://127.0.0.1:'+server.address().port
  const {url}=await ensureDashboardServer({preferredPort:0,onMountChange(){}})
  async function call(name,input={},base=url,origin=base) {
    const res=await fetch(base+'/api/request',{method:'POST',headers:{origin,'content-type':'application/json',authorization:'Bearer test'},
      body:JSON.stringify({name:'mindflow.'+name,input}),signal:AbortSignal.timeout(6000)})
    const data=await res.json()
    if(!data.ok) throw Error(data.error)
    return data.output
  }
  const ids={pageId:'p',nodeId:'node_desktop'}
  const add={...ids,op:'addNode',agent:'codex-desktop',title:'Draft',prompt:'keep draft',offset:{x:12,y:15}}
  const node=s=>s.pages[0].nodes.find(n=>n.id===ids.nodeId)
  await assert.rejects(call('mutate',add,url,''),/Dashboard/)
  await assert.rejects(call('nativeSessions',{},url,''),/Dashboard/)
  await assert.rejects(call('openDesktop',ids,url,''),/Dashboard/)
  assert.equal((await call('nativeSessions')).length,2)
  for(const host of ['local','mac']) {
    const remote=host==='mac'
    if (remote) {
      fs.writeFileSync(vault+'/remote-hub.json',JSON.stringify({enabled:true,workerId:host,hubUrl,token:'test'}))
      await syncEmbeddedRemoteWorker(vault)
      await assert.rejects(call('mutate',{...add,host},hubUrl),/Dashboard/)
      await assert.rejects(call('desktopMutate',{...add,host},hubUrl),/Dashboard/)
    }
    const fresh=node(await call('mutate',{...add,host,model:'ignored'}))
    assert.equal(fresh.model,'desktop')
    assert.equal(fresh.liveState,'idle')
    assert.equal(fresh.orcaSessionId,'')
    assert.equal(fresh.host,host)
    await call('mutate',{...ids,op:'updateNode',title:'Edited'})
    if(remote) await assert.rejects(call('mutate',{...ids,op:'updateNode',title:'Forbidden'},hubUrl),/Dashboard/)
    await assert.rejects(call('mutate',{op:'importSession',payload:{...add,host,orcaSessionId:sid}}),/Dashboard/)
    const bind={...ids,op:'importSession',agent:'codex-desktop',host,orcaSessionId:sid}
    await assert.rejects(call('mutate',{...bind,host:'foreign'}),/设备/)
    await assert.rejects(call('mutate',{...bind,orcaSessionId:'codex-native:'+randomUUID()}),/找不到/)
    await assert.rejects(call('runNode',{...ids,promptOverride:'no'}),/Desktop/)
    await assert.rejects(call('plan',{...ids,op:'save'}),/Desktop/)
    await call('mutate',bind)
    if(remote) await triggerEmbeddedHeartbeat(vault)
    const snap=await call('getSnapshot')
    const n=node(snap)
    assert.equal(n.agent,'codex-desktop')
    assert.equal(n.title,'Edited')
    assert.equal((await call('nativeSessions')).find(t=>t.orcaSessionId===sid).agent,'codex-desktop')
    assert.equal(n.orcaSessionId,sid)
    assert.equal(n.prompt,'keep draft')
    assert.deepEqual(n.offset,add.offset)
    assert.equal(n.workDir,'/sample')
    assert.equal(n.liveState,'done')
    assert.equal(n.outputs[0].summary,'result')
    assert.equal(snap.orcaSessions.find(a=>a.orcaSessionId===sid).agent,'codex-desktop')
    const chat=await call('readChat',{...ids,expectedSessionId:sid})
    assert.equal(chat.agent,'codex-desktop')
    assert.equal(chat.entries[0].text,'result')
    if(remote) await assert.rejects(call('readChat',ids,hubUrl),/Dashboard/)
    await assert.rejects(call('mutate',{...bind,orcaSessionId:'codex-native:'+second}),/尚未关联/)
    await assert.rejects(call('mutate',{...bind,nodeId:undefined,pageId:'other',agent:'codex-native'}),/已绑定/)
    await assert.rejects(call('mutate',{...ids,op:'updateNode',agent:'codex-native'}),/Desktop/)
    await assert.rejects(call('mutate',{...ids,op:'updateNode',host:'mini'}),/Desktop/)
    await assert.rejects(call('mutate',{...ids,op:'attachInput',item:{title:'File'}}),/Desktop/)
    await assert.rejects(call('mutate',{...ids,op:'addResourceNode',connectToTaskId:ids.nodeId,resourceType:'file',filePath:'/sample'}),/Desktop/)
    await assert.rejects(call('runNode',{...ids,promptOverride:'no',steer:true,images:[{}]}),/Desktop/)
    await assert.rejects(call('queue',{...ids,op:'enqueue',text:'no'}),/Desktop/)
    await assert.rejects(call('queue',{...ids,op:'sendNow',itemId:'q_fake'}),/Desktop/)
    await assert.rejects(call('stopNode',{...ids,expectedSessionId:sid}),/Desktop/)
    await assert.rejects(call('focusNative',ids),/Desktop|桌面/)
    const asCli={...bind,nodeId:undefined,agent:'codex-native',orcaSessionId:'codex-native:'+second}
    const cliNode=(await call('mutate',asCli)).pages[0].nodes.find(n=>n.orcaSessionId===asCli.orcaSessionId)
    await assert.rejects(call('mutate',{...asCli,agent:'codex-desktop',pageId:'other'}),/已绑定/)
    await call('mutate',{op:'deleteNode',pageId:'p',nodeId:cliNode.id})
    const imported=await call('mutate',{...bind,nodeId:undefined,orcaSessionId:'codex-native:'+second})
    assert.equal(imported.pages[0].nodes.filter(n=>n.agent==='codex-desktop').length,2)
    const raw=JSON.parse(fs.readFileSync(remote?hub+'/hub-state.json':vault+'/mindflow.json'))
    assert.equal(node(raw).orcaSessionId,sid)
    assert.equal(node(raw).messageQueue,undefined)
    assert(!JSON.stringify(raw).includes('x-mindflow-desktop'))
  }
  assert.doesNotMatch(fs.readFileSync(cli+'.calls','utf8'),/agent (send|launch|interrupt)|worktree activate/)
})
