import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {execFileSync} from 'node:child_process'

test('bridged session routing uses only verified local journals and trusted file roots',
  {skip:!fs.existsSync('/usr/bin/sqlite3')},async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'local-session-'))
  const cli=path.join(dir,'orca'), work=path.join(dir,'work')
  const env={...process.env}
  t.after(()=>{
    process.env=env
    fs.rmSync(dir,{recursive:true,force:true})
  })
  Object.assign(process.env,{CONTEXT_DOCK_VAULT:dir,ORCA_USER_DATA_PATH:dir,ORCA_CLI_COMMAND:cli})
  delete process.env.ORCA_PLUGIN_CHECK
  delete process.env.CONTEXT_DOCK_DISABLE_ORCA_DB
  fs.mkdirSync(work)
  fs.writeFileSync(cli,'#!/bin/sh\necho "$@" > "$0.args"\necho "{}"\n',{mode:0o700})
  // Keep macOS first execution of the new stub outside the runtime CLI deadlines.
  execFileSync(cli,['--version'],{timeout:30000})
  const {dispatchHubAction}=await import('../context-dock-plugin/src/action-router.mjs')
  const sid=randomUUID(), epoch=randomUUID(), host='macbook-pro'
  fs.writeFileSync(path.join(dir,'remote-hub.json'),JSON.stringify({
    enabled:true,hubUrl:'http://127.0.0.1:1',workerId:host
  }))
  execFileSync('/usr/bin/sqlite3',[path.join(dir,'agent-session-domain.db'),`
    CREATE TABLE journal_chat_state(session_id,epoch,derived_turn_item_id,last_activity_at,workspace_id);
    CREATE TABLE journal_queue_cards(session_id,epoch,state);
    CREATE TABLE journal_items(session_id,epoch,ordinal,item_id,turn_id,kind,message_role,root,hidden,subagent_row,signed_out,payload_json);
    CREATE TABLE journal_removed_turns(session_id,epoch,turn_id);
    CREATE TABLE journal_item_tombstones(session_id,epoch,item_id);
    INSERT INTO journal_chat_state VALUES('${sid}','${epoch}',NULL,1,'repo::/unused');
    INSERT INTO journal_items VALUES('${sid}','${epoch}',1,1,1,'message','assistant',1,0,0,0,
      '{"body":{"blocks":[{"type":"text","text":"local"}]}}');
  `])
  const requests=[]
  const ids={pageId:'p',nodeId:'only-in-hub'}
  const target={...ids,sessionHost:host,expectedSessionId:sid}
  const call=(name,input)=>dispatchHubAction('mindflow.'+name,input,{clientOnly:true})
  const snapshot={pages:[{id:'p',workDir:work,nodes:[{id:ids.nodeId,sessionHost:host,orcaSessionId:sid}]}]}
  t.mock.method(globalThis,'fetch',async (_,options)=>{
    const {name}=JSON.parse(options.body)
    requests.push(name)
    return Response.json({ok:true,output:name==='mindflow.getSnapshot'?snapshot:{remote:true}})
  })
  await t.test('cold start needs no local graph or remote request',async()=>{
    assert.equal((await call('readChat',target)).entries[0].text,'local')
    assert.equal(requests.length,0)
    await call('getSnapshot',{})
    assert.deepEqual(requests.splice(0),['mindflow.getSnapshot'])
    assert.equal((await call('readChat',ids)).orcaSessionId,sid)
    assert.equal(requests.length,0)
  })
  await t.test('image, preview and native activation use worker checks and ignore client file roots',async()=>{
    const image=path.join(dir,'attachments','pic.gif')
    fs.mkdirSync(path.dirname(image),{recursive:true})
    fs.writeFileSync(image,'GIF89a')
    fs.writeFileSync(path.join(work,'demo.txt'),'trusted')
    const outside=path.join(dir,'other.gif')
    fs.writeFileSync(outside,'GIF89a')
    assert.equal((await call('readImage',{...target,path:image})).mimeType,'image/gif')
    await assert.rejects(call('readImage',{...target,path:outside}),/无权读取/)
    assert.equal((await call('readTaskFile',{...target,filePath:'demo.txt'})).text,'trusted')
    await assert.rejects(call('readTaskFile',{...target,workDir:dir,filePath:outside}),/仅可预览/)
    assert.equal((await call('focusNative',{...target,workDir:dir})).workerId,host)
    assert.equal(fs.readFileSync(cli+'.args','utf8').trim(),'worktree activate --worktree path:'+work+' --json')
    assert.equal(requests.length,0)
  })
  await t.test('remote, missing and switched sessions go to the Hub',async()=>{
    for (const overrides of [{sessionHost:'mac-mini'},{nodeId:'absent',expectedSessionId:randomUUID()},{expectedSessionId:randomUUID()}]) {
      assert.equal((await call('readChat',{...target,...overrides})).remote,true)
    }
    assert.equal(requests.length,3)
  })
})
