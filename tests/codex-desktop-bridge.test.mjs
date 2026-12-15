import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {execFileSync} from 'node:child_process'

async function setup(t) {
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'desktop bridge '))
  const root=path.join(home,'.codex')
  fs.mkdirSync(root)
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}))
  const original=process.env.HOME
  let bridge
  try {
    process.env.HOME=home
    bridge=await import('../mindflow-hub/codex-native.mjs?'+randomUUID())
  } finally {process.env.HOME=original}
  assert.equal(bridge.nativeDir,path.join(root,'mindflow'))
  const node={id:'n',agent:'codex-desktop',model:'desktop',host:'mac'}
  const snapshot={hubMode:'remote-bridged',hubConfig:{enabled:true,workerId:'mac'},pages:[{id:'p',nodes:[node]}]}
  const calls=[]
  const open=(input={},launch=async(...args)=>calls.push(args))=>bridge.openDesktop(snapshot,{
    pageId:'p',nodeId:'n',expectedSessionId:node.orcaSessionId || '',...input},launch)
  const db=(name,sql)=>execFileSync('sqlite3',[path.join(root,name+'.sqlite'),sql])
  return {home,bridge,node,snapshot,calls,open,db}
}

test('new desktop thread encodes only the draft and valid local workspace, without sending',async t=>{
  const {home,node,snapshot,calls,open,bridge}=await setup(t)
  const prompt='中文 &path=/other?#\n  100% +'
  node.workDir=home
  assert.deepEqual(await open({prompt}),{opened:true,prefilled:true})
  assert.deepEqual(calls[0],['/usr/bin/open',['-b','com.openai.codex',
    'codex://threads/new?prompt='+encodeURIComponent(prompt)+'&path='+encodeURIComponent(home)]])
  assert.equal(fs.existsSync(bridge.nativeDir),false)
  node.workDir='relative'
  assert.deepEqual(await open(),{opened:true,prefilled:false})
  assert.equal(calls[1][1].at(-1),'codex://threads/new')
  for (const input of [{prompt:{}},{prompt:'a\0b'},{images:['a']},{files:['x']},{expectedSessionId:undefined}]) {
    await assert.rejects(open(input))
  }
  await assert.rejects(open({prompt},async()=>{throw Error(prompt)}),e=>!e.message.includes(prompt))
  node.sessionHost='other'
  await assert.rejects(open(),/所属/)
  delete node.sessionHost
  node.launchedHost='other'
  await assert.rejects(open(),/所属/)
  delete node.launchedHost
  snapshot.hubMode='standalone'
  await assert.rejects(open(),/所属/)
  assert.equal(calls.length,2)
})

test('desktop imports require live desktop provenance even for locally recorded CLI runs',async t=>{
  const {bridge,node,snapshot,calls,open,db}=await setup(t)
  const id=randomUUID(),cli=randomUUID(),sid='codex-native:'+id
  const strict={desktopOnly:true}
  db('state_5',`CREATE TABLE threads(id,name,title,cwd,model,updated_at_ms,originator,source,archived);
    INSERT INTO threads VALUES('${id}',null,'Example','/fixture','model',1,'Codex Desktop','vscode',0),
    ('${cli}',null,'CLI','/fixture','model',2,'codex_exec','exec',0),
    ('${randomUUID()}',null,'other','/fixture','model',2,'orca_desktop','vscode',0),
    ('${randomUUID()}',null,'old','/fixture','model',2,'Codex Desktop','vscode',1);`)
  db('thread_history_1',`CREATE TABLE thread_turns(thread_id,turn_id,status,started_at,completed_at,duration_ms,error_json,rollout_ordinal);
    CREATE TABLE thread_items(thread_id,turn_id,item_type,item_json,rollout_ordinal);
    INSERT INTO thread_turns VALUES('${id}','a','completed',1,2,1000,null,1);
    INSERT INTO thread_items VALUES('${id}','a','agentMessage','{"text":"done"}',1);`)
  assert.deepEqual((await bridge.nativeSessions()).map(a=>a.orcaSessionId),[sid])
  bridge.saveRun(cli,{started:Date.now()})
  await assert.rejects(bridge.authorizeImport('codex-native:'+cli,strict),/找不到/)
  await assert.rejects(bridge.authorizeImport('codex-native:'+randomUUID(),strict),/找不到/)
  node.orcaSessionId=sid
  await assert.rejects(open(),/导入/)
  assert.deepEqual(await bridge.authorizeImport(sid,strict),{id,title:'Example',cwd:'/fixture',model:'model'})
  const history=await bridge.nativeHistory(sid)
  assert.equal(history.state,'done')
  assert.equal(history.entries[0].text,'done')
  await assert.rejects(open({expectedSessionId:''}),/切换/)
  await assert.rejects(open({prompt:'draft'}),/手动粘贴/)
  assert.deepEqual(await open(),{opened:true,prefilled:false})
  assert.equal(calls[0][1].at(-1),'codex://threads/'+id)
  snapshot.pages.push({nodes:[{...node,agent:'codex-native'}]})
  await assert.rejects(open(),/重复绑定/)
  snapshot.pages.pop()
  db('state_5',"UPDATE threads SET archived=1")
  await assert.rejects(open(),/找不到/)
  assert.equal(calls.length,1)
})
