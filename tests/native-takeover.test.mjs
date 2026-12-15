import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {execFileSync} from 'node:child_process'
import {randomUUID} from 'node:crypto'

async function fixture(t) {
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'mf-takeover-'))
  const original=process.env.HOME
  t.after(()=>{process.env.HOME=original;fs.rmSync(home,{recursive:true,force:true})})
  process.env.HOME=home
  const root=path.join(home,'.codex')
  fs.mkdirSync(root)
  const id=randomUUID(),sid='codex-native:'+id
  const registry=await import('../mindflow-hub/codex-native.mjs?fixture='+id)
  const db=(name,sql)=>execFileSync('sqlite3',[path.join(root,name+'.sqlite'),sql])
  const history=sql=>db('thread_history_1',sql)
  db('state_5',`CREATE TABLE threads(id,name,title,cwd,model,updated_at_ms,originator,source,archived);
    INSERT INTO threads VALUES('${id}',null,'Test','/demo','desktop-model',1,'cli','exec',0);`)
  history(`CREATE TABLE thread_turns(thread_id,turn_id,status,started_at,completed_at,duration_ms,error_json,rollout_ordinal);
    CREATE TABLE thread_items(thread_id,turn_id,item_type,item_json,rollout_ordinal);
    INSERT INTO thread_turns VALUES('${id}','prior','completed',1,2,1000,null,1);
    INSERT INTO thread_items VALUES('${id}','prior','agentMessage','{"text":"old"}',1);`)
  const run={previousTurn:'prior',runId:'cli-id',started:3500,ended:5100,state:'done',reply:'cli reply',model:'cli-model'}
  fs.mkdirSync(root+'/mindflow')
  const file=root+'/mindflow/'+id+'.bound'
  fs.writeFileSync(file,JSON.stringify({run}))
  return {id,sid,history,registry,file}
}

test('legacy CLI history preserves an unindexed reply once and reads later failures without writes',async t=>{
  const {id,sid,history,registry,file}=await fixture(t)
  const original=fs.readFileSync(file,'utf8')
  const read=()=>registry.nativeHistory(sid)
  assert.equal((await read()).entries.at(-1).text,'cli reply')
  history(`INSERT INTO thread_turns VALUES('${id}','cli','completed',3,5,1600,null,2);
    INSERT INTO thread_items VALUES('${id}','cli','agentMessage','{"text":"cli reply"}',2);`)
  assert.equal((await read()).entries.filter(e=>e.text==='cli reply').length,1)
  history(`INSERT INTO thread_turns VALUES('${id}','later','failed',6,7,1000,'{"message":"desktop failed"}',3);`)
  const next=await read()
  assert.equal(next.readOnly,true)
  assert.equal(next.lastError,'desktop failed')
  assert.equal(next.failureKey,'later')
  assert.equal(fs.readFileSync(file,'utf8'),original)
  fs.unlinkSync(file)
  await assert.rejects(read)
})
