import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {once} from 'node:events'

test('retired Codex bindings are read-only on Dashboard, Hub and embedded worker',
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
  fs.mkdirSync(dir+'/mindflow')
  for(const key of [id,second]) fs.writeFileSync(dir+'/mindflow/'+key+'.bound','{}')
  const nodes=['codex-desktop','codex-native'].map((agent,i)=>({
    id:agent,agent,model:'desktop',orcaSessionId:i?'codex-native:'+second:sid,prompt:'draft',
    messageQueue:[{id:'q_saved'+i,text:'preserve'}],outputs:[{summary:'retained'}],inputs:[],title:'Test'
  }))
  for(const [file,host] of [[vault+'/mindflow.json','local'],[hub+'/hub-state.json','mac']]) {
    fs.writeFileSync(file,JSON.stringify({activePageId:'p',pages:[{id:'p',title:'Test',
      nodes:nodes.map(n=>({...n,host}))},{id:'other',title:'Other',nodes:[]}]}))
  }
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
  for(const name of ['nativeSessions','openDesktop','computerStatus']) await assert.rejects(call(name))
  for(const host of ['local','mac']) {
    const remote=host==='mac'
    if(remote) {
      fs.writeFileSync(vault+'/remote-hub.json',JSON.stringify({enabled:true,workerId:host,hubUrl,token:'test'}))
      await syncEmbeddedRemoteWorker(vault)
      await triggerEmbeddedHeartbeat(vault)
    }
    const snap=await call('getSnapshot')
    for(const agent of ['codex-native','codex-desktop']) {
      await assert.rejects(call('mutate',{op:'addNode',agent,pageId:'p'}),/只读/)
      await assert.rejects(call('spawnSubagent',{agent,prompt:'no',pageId:'p'}),/只读/)
    }
    for(const n of nodes) {
      const ids={pageId:'p',nodeId:n.id}
      const visible=snap.pages[0].nodes.find(x=>x.id===n.id)
      assert.equal(visible.readOnly,true)
      assert.equal(visible.liveState,'offline')
      const chat=await call('readChat',{...ids,expectedSessionId:n.orcaSessionId})
      assert.equal(chat.agent,n.agent)
      if(n.orcaSessionId===sid) assert.equal(chat.entries[0].text,'result')
      for(const base of remote?[url,hubUrl]:[url]) {
        const denied=(name,input)=>assert.rejects(call(name,{...ids,...input},base),/只读/)
        await denied('mutate',{op:'addNode',agent:n.agent})
        await denied('mutate',{op:'importSession',agent:'codex',orcaSessionId:n.orcaSessionId,nodeId:undefined})
        await denied('mutate',{op:'updateNode',agent:'codex'})
        await assert.rejects(call('mutate',{...ids,op:'deleteNode',expectedSessionId:'changed'},base),/切换/)
        await denied('mutate',{op:'removePage'})
        await denied('runNode',{promptOverride:'no',steer:true,forceNewLaunch:true})
        await denied('queue',{op:'enqueue',text:'no'})
        await denied('queue',{op:'sendNow',itemId:n.messageQueue[0].id})
        await denied('stopNode',{})
        await denied('focusNative',{})
        await denied('plan',{op:'save'})
      }
    }
    const raw=JSON.parse(fs.readFileSync(remote?hub+'/hub-state.json':vault+'/mindflow.json'))
    for(const n of nodes) {
      const stored=raw.pages[0].nodes.find(x=>x.id===n.id)
      for(const [key,value] of Object.entries({...n,host})) assert.deepEqual(stored[key],value)
    }
    for(const n of nodes) {
      const after=await call('mutate',{op:'deleteNode',nodeId:n.id,pageId:'p'})
      assert(!after.pages[0].nodes.some(x=>x.id===n.id))
      assert.equal(fs.readFileSync(dir+'/mindflow/'+n.orcaSessionId.slice('codex-native:'.length)+'.bound','utf8'),'{}')
    }
    assert.equal(db('state_5','select count(*) from threads').toString().trim(),'2')
  }
  assert.doesNotMatch(fs.readFileSync(cli+'.calls','utf8'),/agent (send|launch|interrupt)|worktree activate/)
})
