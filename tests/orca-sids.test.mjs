import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {execFileSync,spawnSync} from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {inspectArchive} from '../mindflow-hub/direct-orca-archive.mjs'

const sqlite='/usr/bin/sqlite3'
const script='scripts/migrate-orca-history.mjs'
function fixture(t) {
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'sid # '))
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}))
  const source=path.join(home,'source'),dir=path.join(source,'profiles','local-default')
  fs.mkdirSync(dir,{recursive:true})
  const db=path.join(source,'agent-session-domain.db'),tabs=path.join(dir,'profile-state.db')
  const list=path.join(home,'list'),out=path.join(home,'archive')
  const sql=(file,q)=>execFileSync(sqlite,['-init','/dev/null',file,q])
  const ids=Array.from({length:10},()=>randomUUID())
  const [sid,closed,hidden,other,empty,foreign,deleted,missing,unrelated,unknown]=ids
  const tabRows=[sid,hidden,empty,foreign,deleted,unrelated].map(id=>({
    id:'structured-agent-session-'+id,contentType:'agent-session',hidden:id===hidden,label:'private-label'}))
  sql(tabs,`CREATE TABLE profile_state_documents(domain,payload);
    CREATE TABLE profile_state_document_parts(domain,part_key,payload);
    INSERT INTO profile_state_documents VALUES('repos','[{"id":"r","hiddenAt":1},{"id":"b"}]');
    INSERT INTO profile_state_document_parts VALUES('workspaceSession','["unifiedTabs","local|r::test"]','${JSON.stringify(tabRows)}');`)
  sql(db,`CREATE TABLE agent_session_records(session_id,record_json);
    CREATE TABLE journal_chat_state(session_id,epoch,derived_turn_item_id,last_activity_at);
    CREATE TABLE journal_queue_cards(session_id,epoch,state);
    CREATE TABLE journal_items(session_id,epoch,ordinal,item_id,turn_id,kind,message_role,root,hidden,subagent_row,signed_out,payload_json);
    CREATE TABLE journal_removed_turns(session_id,epoch,turn_id);
    CREATE TABLE journal_item_tombstones(session_id,epoch,item_id);`)
  const epoch=randomUUID()
  const append=(id,n)=>`INSERT INTO journal_items VALUES('${id}','${epoch}',${n},${n},1,'message','user',1,0,0,0,'{"body":{"blocks":[{"type":"text","text":"private-message"}]}}');`
  for (const id of ids.filter(i=>i!==missing)) {
    const record={sessionId:id,deleted:id===deleted,profileId:id===other?'other':undefined,
      location:id===unknown?undefined:{workspaceId:'r::test',executionHostId:id===foreign?'other':'local'}}
    sql(db,`INSERT INTO agent_session_records VALUES('${id}','${JSON.stringify(record)}');
      INSERT INTO journal_chat_state VALUES('${id}','${epoch}',NULL,1);
      ${id===empty?'':append(id,1)}`)
  }
  sql(db,`INSERT INTO journal_queue_cards VALUES('${closed}','${epoch}','pending')`)
  const select=values=>fs.writeFileSync(list,JSON.stringify(values))
  select([sid])
  const args=['backup','--source',source,'--sids',list,'--out',out]
  const run=(params=args,change)=>{
    // Deterministic concurrent commit after capture and before final verification.
    const hook=`import fs from 'node:fs';import {execFileSync} from 'node:child_process';
      const write=fs.writeFileSync;fs.writeFileSync=function(file,...args){
        write.call(this,file,...args)
        if(String(file).endsWith('/manifest.json')) execFileSync('/usr/bin/sqlite3',${JSON.stringify(change)})
      }`
    const preload=change?['--import','data:text/javascript,'+encodeURIComponent(hook)]:[]
    const r=spawnSync(process.execPath,[...preload,script,...params],{encoding:'utf8',env:{HOME:home,TMPDIR:home}})
    for (const value of [...ids,'private-message','private-label',home]) assert.ok(!(r.stdout+r.stderr).includes(value))
    return r
  }
  return {home,db,tabs,ids,sid,closed,unrelated,out,select,args,run,append,sql}
}

const check=(title,fn)=>test(title,{skip:!fs.existsSync(sqlite)},fn)
check('explicit list includes closed and sidebar-hidden projects only when ownership is established',t=>{
  const {args,ids,select,sid,closed,out,run}=fixture(t)
  select(ids.filter(id=>id!==ids[8]))
  const result=run()
  assert.equal(result.status,0,result.stderr)
  const report=JSON.parse(result.stdout)
  assert.deepEqual(report.empty,[5])
  assert.deepEqual(report.missingSessions,[8])
  assert.deepEqual(report.unavailable,[3,4,6,7,9])
  assert.deepEqual(report.busyPositions,[2])
  assert.equal(report.incomplete,true)
  assert.equal(report.busy,1)
  assert.deepEqual(inspectArchive(out).sessions.map(s=>s.orcaSessionId),[sid,closed])
  assert.equal(JSON.parse(run([...args,'--online']).stdout).reused,true)
})

check('list validation rejects ambiguity and does not expand default visibility',t=>{
  const {args,sid,select,out,run}=fixture(t)
  for (const value of [[],[sid,sid.toUpperCase()],[sid,123],{sid},['bad']]) {
    select(value)
    assert.notEqual(run().status,0)
  }
  select([sid])
  for (const params of [[...args,'--all'],[...args,'--session',sid],...['--all','--session'].map(flag=>
    [...args.slice(0,3),flag,...(flag==='--all'?[]:[sid]),'--out',out])]) assert.notEqual(run(params).status,0)
  assert.notEqual(run([...args.slice(0,3),'--all','--online','--out',out]).status,0)
  assert.equal(fs.existsSync(out),false)
})

check('incremental verification preserves old archive and rejects lost rows and different host',t=>{
  const {db,args,out,run,append,sid,sql}=fixture(t)
  assert.equal(run().status,0)
  const next=[...args.slice(0,-1),out+'-next','--base',out]
  sql(db,append(sid,2))
  assert.equal(run(next).status,0)
  assert.equal(inspectArchive(out).sessions[0].count,1)
  assert.equal(inspectArchive(out+'-next').sessions[0].count,2)
  next[6]=out+'-bad'
  assert.notEqual(run([...next,'--host','other']).status,0)
  sql(db,'UPDATE journal_items SET hidden=1 WHERE ordinal=1')
  assert.notEqual(run(next).status,0)
  assert.equal(fs.existsSync(out+'-bad'),false)
})

check('online accepts unrelated writes, offline remains strict',t=>{
  const {args,db,unrelated,run,append,out}=fixture(t)
  assert.notEqual(run(args,[db,append(unrelated,2)]).status,0)
  assert.equal(fs.existsSync(out),false)
  const result=run([...args,'--online'],[db,append(unrelated,3)])
  assert.equal(result.status,0,result.stderr)
})

check('online rejects selected writes, epoch rotation, changed records, visibility and tab moves',t=>{
  const {args,db,tabs,sid,run,append,out}=fixture(t)
  for (const change of [[db,append(sid,2)],[db,`UPDATE agent_session_records SET record_json=json_set(record_json,'$.updatedAt',1)`],
    [tabs,`UPDATE profile_state_document_parts SET part_key='["unifiedTabs","local|b::test"]'`],
    [db,'UPDATE journal_items SET hidden=1 WHERE ordinal=2'],
    [db,`UPDATE journal_chat_state SET epoch='${randomUUID()}'`]]) {
    const r=run([...args,'--online'],change)
    assert.match(r.stderr,/所选会话/)
    assert.equal(fs.existsSync(out),false)
  }
})

check('online backup sees committed WAL and tolerates a live writer on another session',t=>{
  const {args,db,sid,unrelated,out,home,append}=fixture(t)
  execFileSync('python3',['-c',`
import sqlite3,sys,subprocess,time,pathlib
db,node,selected,other,*args=sys.argv[1:]
conn=sqlite3.connect(db)
conn.execute("pragma journal_mode=wal")
conn.execute("pragma wal_autocheckpoint=0")
conn.execute(selected)
conn.commit()
def stored():
    # SQLite readers participate in transient -shm locking and indexing.
    return [pathlib.Path(db+s).read_bytes() for s in ('','-wal')]
before=stored()
subprocess.run([node,*args],check=True,capture_output=True)
assert stored()==before
proc=subprocess.Popen([node,*args],stdout=subprocess.PIPE,stderr=subprocess.PIPE)
count=0
while proc.poll() is None:
    conn.execute("UPDATE journal_chat_state SET last_activity_at=last_activity_at+1 WHERE session_id=?",(other,))
    conn.commit()
    count+=1
    time.sleep(.005)
assert count>1 and proc.returncode==0,proc.communicate()
conn.close()
`,db,process.execPath,append(sid,2),unrelated,script,...args,'--online'],{env:{HOME:home,TMPDIR:home,PATH:process.env.PATH}})
  assert.equal(inspectArchive(out).sessions[0].count,2)
})

check('no mock history for empty selection and no closed-tab fallback across profiles',t=>{
  const {args,ids,closed,select,out,run,home}=fixture(t)
  fs.mkdirSync(path.join(home,'source','profiles','another'))
  select([closed,ids[4],ids[7]])
  const r=run([...args,'--online'])
  assert.notEqual(r.status,0)
  const report=JSON.parse(r.stdout)
  assert.equal(report.sessions,0)
  assert.deepEqual(report.unavailable,[1])
  assert.deepEqual(report.empty,[2])
  assert.deepEqual(report.missingSessions,[3])
  assert.equal(fs.existsSync(out),false)
})

check('only structured, claimed Orca uploads and matching local Codex generated images can fill missing references',t=>{
  const {home,args,sid,unrelated,sql,run,out}=fixture(t)
  const source=path.join(home,'Library/Application Support/orca')
  fs.mkdirSync(path.dirname(source),{recursive:true})
  fs.renameSync(args[2],source)
  args[2]=source
  const db=path.join(source,'agent-session-domain.db')
  const thread=randomUUID(),upload=randomUUID(),foreign=randomUUID()
  const store=path.join(source,'agent-session-attachments')
  const generated=path.join(home,'.codex','generated_images')
  const image=(root,id)=>{
    const dir=path.join(root,id)
    fs.mkdirSync(dir,{recursive:true})
    const file=path.join(dir,'imgx_'+randomUUID()+'.png')
    fs.writeFileSync(file,Buffer.from('89504e470d0a1a0a','hex'))
    return file
  }
  const native=image(store,upload),unclaimed=image(store,foreign)
  const valid=image(generated,thread),other=image(generated,randomUUID())
  const hard=image(generated,thread),bad=image(generated,thread)
  fs.linkSync(hard,path.join(home,'hard'))
  fs.writeFileSync(bad,'not an image')
  const link=path.join(store,randomUUID())
  fs.symlinkSync(path.dirname(native),link)
  const linked=path.join(link,path.basename(native))
  const blocks=paths=>paths.map(file=>({type:'image-ref',path:file}))
  const user={body:{blocks:[...blocks([native,unclaimed,linked,valid]),
    {type:'text',text:'- [附件 1: external] '+other}]}}
  const assistant={body:{blocks:blocks([valid,other,hard,bad,native])}}
  sql(db,`CREATE TABLE agent_session_attachment_claims(upload_id PRIMARY KEY,session_id);
    INSERT INTO agent_session_attachment_claims VALUES('${foreign}','${unrelated}'),('${path.basename(link)}','${sid}');
    UPDATE agent_session_records SET record_json=json_set(record_json,'$.provider','codex',
      '$.providerHandleChain',json('[{"handle":{"threadId":"${thread}"}}]')) WHERE session_id='${sid}';
    UPDATE journal_items SET payload_json='${JSON.stringify(user)}' WHERE session_id='${sid}';
    INSERT INTO journal_items SELECT session_id,epoch,2,2,1,'message','assistant',1,0,0,0,
      '${JSON.stringify(assistant)}' FROM journal_chat_state WHERE session_id='${sid}';`)
  const first=run([...args,'--online'])
  assert.equal(first.status,0,first.stderr)
  assert.equal(JSON.parse(first.stdout).missing,9)
  sql(db,`INSERT INTO agent_session_attachment_claims VALUES('${upload}','${sid}')`)
  const next=[...args.slice(0,-1),out+'-next','--online','--base',out]
  const second=run(next)
  assert.equal(second.status,0,second.stderr)
  const [session]=inspectArchive(out+'-next',{transcript:true}).sessions
  assert.equal(session.missing,8)
  assert.deepEqual(session.entries.map(e=>e.archiveAttachments.filter(r=>r.file).map(r=>r.original)),[[native],[valid]])
  const change=[db,`UPDATE agent_session_attachment_claims SET session_id='${unrelated}' WHERE upload_id='${upload}'`]
  const changed=run([...args.slice(0,-1),out+'-changed','--online'],change)
  assert.match(changed.stderr,/所选会话/)
  assert.equal(fs.existsSync(out+'-changed'),false)
  assert.notEqual(run([...args.slice(0,-1),out+'-lost','--base',out+'-next']).status,0)
  const copy=path.join(home,'copy')
  fs.cpSync(source,copy,{recursive:true})
  const fromCopy=run(['backup','--source',copy,'--sids',args[4],'--out',out+'-copy'])
  assert.equal(fromCopy.status,0,fromCopy.stderr)
  assert.equal(JSON.parse(fromCopy.stdout).attachments,0)
})
