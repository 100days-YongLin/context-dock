import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {execFileSync,spawnSync} from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {readOrcaHistory} from '../mindflow-hub/history.mjs'
import {readChatImageDataUrl} from '../mindflow-hub/images.mjs'
import {unpackPrompt} from '../mindflow-hub/prompt-decoder.mjs'
import {archiveIndex,digest,buildArchivedHandoff,buildLegacyHistory,readArchivedHistory} from '../mindflow-hub/direct-orca-archive.mjs'

const sqlite='/usr/bin/sqlite3'
const fixture=(name,run)=>test(name,{skip:!fs.existsSync(sqlite)},async t=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'归档 # '))
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}))
  const source=path.join(home,'orca'),backup=path.join(home,'backup'),root=path.join(home,'restore')
  const env={HOME:home,ORCA_USER_DATA_PATH:source,MINDFLOW_ORCA_ARCHIVE:root}
  for (const [key,value] of Object.entries({...env,ORCA_PLUGIN_CHECK:''})) {
    const old=process.env[key]
    process.env[key]=value
    t.after(()=>{if (old===undefined) delete process.env[key];else process.env[key]=old})
  }
  const cli=(...args)=>spawnSync(process.execPath,['scripts/migrate-orca-history.mjs',...args],{encoding:'utf8',env:{...process.env,...env}})
  const ok=(...args)=>{const r=cli(...args);assert.equal(r.status,0,r.stderr);return r.stdout}
  const sid=randomUUID(),epoch=randomUUID(),other=randomUUID(),hidden=randomUUID(),outside=randomUUID()
  const dir=path.join(source,'profiles','p'),folder=path.join(source,'agent-session-attachments')
  fs.mkdirSync(dir,{recursive:true})
  fs.mkdirSync(folder)
  fs.writeFileSync(path.join(source,'orca-profile-index.json'),'{"activeProfileId":"p"}')
  const image=path.join(folder,'pic.gif'),file=path.join(folder,'sample.txt'),link=path.join(folder,'link')
  fs.writeFileSync(image,'GIF89a')
  fs.writeFileSync(file,'sample')
  fs.symlinkSync(file,link)
  const tabs=[sid,other,hidden].map(id=>({contentType:'agent-session',id:'structured-agent-session-'+id,hidden:id===hidden}))
  execFileSync(sqlite,[path.join(dir,'profile-state.db'),`
    CREATE TABLE profile_state_documents(domain,payload);
    CREATE TABLE profile_state_document_parts(domain,part_key,payload);
    INSERT INTO profile_state_documents VALUES('repos','[{"id":"repo"}]');
    INSERT INTO profile_state_document_parts VALUES('workspaceSession','["unifiedTabs","local|repo::/sample"]','${JSON.stringify(tabs)}');`])
  const db=path.join(source,'agent-session-domain.db')
  const sql=q=>execFileSync(sqlite,[db,q])
  const body=JSON.stringify({body:{blocks:[{type:'image-ref',path:image},
    {type:'text',text:'首条指令\n\n【附件文件】\n- [附件 1: sample] '+file+'\n- [附件 2: link] '+link}]}})
  sql(`CREATE TABLE journal_chat_state(session_id,epoch,derived_turn_item_id,last_activity_at);
    CREATE TABLE journal_queue_cards(session_id,epoch,state);
    CREATE TABLE journal_items(session_id,epoch,ordinal,item_id,turn_id,kind,message_role,root,hidden,subagent_row,signed_out,payload_json);
    CREATE TABLE journal_removed_turns(session_id,epoch,turn_id);
    CREATE TABLE journal_item_tombstones(session_id,epoch,item_id);
    CREATE TABLE agent_session_records(session_id,record_json);
    ${[sid,other,hidden,outside].map(id=>`
      INSERT INTO agent_session_records VALUES('${id}','{"profileId":"${id===other?'q':'p'}"}');
      INSERT INTO journal_chat_state VALUES('${id}','${epoch}',NULL,1);
      INSERT INTO journal_items VALUES('${id}','${epoch}',1,1,1,'message','user',1,0,0,0,'${body}');`).join('')}
    WITH RECURSIVE n(i) AS (VALUES(2) UNION ALL SELECT i+1 FROM n WHERE i<108)
    INSERT INTO journal_items SELECT '${sid}','${epoch}',i,i,i,'message','assistant',1,0,0,0,
      json_object('body',json_object('blocks',json_array(json_object('type','text','text','reply-'||i)))) FROM n;
    UPDATE journal_items SET hidden=1 WHERE ordinal=102;
    UPDATE journal_items SET signed_out=1 WHERE ordinal=103;
    UPDATE journal_items SET subagent_row=1 WHERE ordinal=104;
    INSERT INTO journal_removed_turns VALUES('${sid}','${epoch}',105);
    INSERT INTO journal_item_tombstones VALUES('${sid}','${epoch}',106);`)
  await run({home,source,backup,root,cli,ok,sid,other,sql,db})
})

fixture('private visible backup restores offline pagination, scoped images, attachments and handoff',async ({home,source,backup,root,cli,ok,sid,other,db})=>{
  const original=fs.readFileSync(db)
  ok('backup','--source',source,'--out',backup,'--all')
  assert.deepEqual(fs.readFileSync(db),original)
  assert.deepEqual(Object.keys(archiveIndex(backup).sessions),[sid])
  assert.equal(archiveIndex(backup).sessions[sid].missing,1)
  fs.renameSync(source,source+'-offline')
  ok('verify','--source',backup)
  ok('restore','--source',backup,'--out',root)
  assert.match(ok('restore','--source',backup,'--out',root),/reused: true/)
  const read=cursor=>readOrcaHistory(null,sid,cursor,'',{archiveHost:'local'})
  const first=await read(),last=await read(first.cursor)
  assert.equal(first.archived,true)
  assert.equal(first.entries.length,100)
  assert.equal(last.entries.length,3)
  assert.equal(last.cursor,null)
  assert.deepEqual(first.entries.slice(-3).map(e=>e.ordinal),[101,107,108])
  const entry=last.entries[0]
  assert.equal(fs.readFileSync(entry.archiveAttachments[1].path,'utf8'),'sample')
  const pic=entry.images[0].path
  const image=(id,host)=>readChatImageDataUrl(pic,{orcaSessionId:id,archiveHost:host})
  assert.equal((await image(sid,'local')).mimeType,'image/gif')
  await assert.rejects(image(other,'local'))
  await assert.rejects(image(sid,'remote'))
  assert.equal(readArchivedHistory(other),null)
  assert.throws(()=>readArchivedHistory(sid,{before:9,epoch:randomUUID()}))
  const out=path.join(home,'background.txt')
  ok('handoff','--source',root,'--session',sid,'--out',out)
  const text=fs.readFileSync(out,'utf8')
  assert.match(text,/首条指令/)
  assert.match(text,/reply-108/)
  assert.doesNotMatch(text,/reply-10[2-6]/)
  assert.ok(text.includes(sid) && text.includes(pic))
  fs.writeFileSync(pic,'GIF89a changed')
  await assert.rejects(image(sid,'local'))
  assert.notEqual(cli('verify','--source',root).status,0)
})

fixture('archive never substitutes live history, another worker, or an unconfirmed delivery',async ({source,backup,root,sid,ok,cli})=>{
  ok('backup','--source',source,'--session',sid,'--out',root,'--host','worker-a')
  assert.equal(readArchivedHistory(sid),null)
  const read=()=>readArchivedHistory(sid,null,root,'worker-a')
  const node={orcaSessionId:sid}
  await assert.rejects(buildLegacyHistory(node,'worker-b',read))
  await assert.rejects(buildArchivedHandoff(node))
  assert.ok(!(await readOrcaHistory(async()=>({entries:[]}),sid,null,'',{archiveHost:'worker-a'})).archived)
  fs.renameSync(source,source+'-offline')
  for (const [host,environment] of [['worker-b',''],['worker-a','remote'],[undefined,'']])
    assert.ok(!(await readOrcaHistory(async()=>({entries:[]}),sid,null,environment,{archiveHost:host})).archived)
  assert.ok((await readOrcaHistory(null,sid,null,'',{archiveHost:'worker-a'})).archived)
  fs.mkdirSync(source)
  fs.writeFileSync(path.join(source,'orca-profile-index.json'),'{"activeProfileId":"other"}')
  assert.ok(!(await readOrcaHistory(async()=>({entries:[]}),sid,null,'',{archiveHost:'worker-a'})).archived)
  fs.writeFileSync(path.join(root,sid,'latest.json'),'{}')
  assert.throws(read)
  assert.notEqual(cli('restore','--source',root,'--out',backup).status,0)
  assert.equal(fs.existsSync(backup),false)
})

fixture('pending queues permit reading only and cannot become handoffs',async ({source,sid,sql,root,ok})=>{
  sql("INSERT INTO journal_queue_cards SELECT session_id,epoch,'pending' FROM journal_chat_state")
  ok('backup','--source',source,'--session',sid,'--out',root)
  assert.equal(readArchivedHistory(sid).archiveBusy,true)
  await assert.rejects(buildArchivedHandoff({orcaSessionId:sid}),/等待答复/)
})

fixture('committed WAL is captured without opening the source for writing',async ({db,sid,source,root})=>{
  execFileSync('python3',['-c',`
import sqlite3,subprocess,sys,os
db,node,source,sid,root=sys.argv[1:]
conn=sqlite3.connect(db)
conn.execute('PRAGMA journal_mode=WAL')
conn.execute('PRAGMA wal_autocheckpoint=0')
conn.execute("UPDATE journal_items SET payload_json=json_set(payload_json,'$.body.blocks[0].text','wal-only') WHERE ordinal=108")
conn.commit()
before=[open(db+x,'rb').read() for x in ('','-wal','-shm')]
subprocess.run([node,'scripts/migrate-orca-history.mjs','backup','--source',source,'--session',sid,'--out',root],check=True)
assert before==[open(db+x,'rb').read() for x in ('','-wal','-shm')]
conn.close()
`,db,process.execPath,source,sid,root])
  assert.equal(readArchivedHistory(sid).entries.at(-1).text,'wal-only')
})

fixture('legacy Worker relays verified source, rejects an archived launch receipt and never resends',async ({source,root,sid,ok})=>{
  const {legacyHandoffs}=await import('../mindflow-hub/legacy-handoff.mjs')
  ok('backup','--source',source,'--session',sid,'--out',root,'--host','worker')
  const node={id:'n',title:'test',prompt:'next',orcaSessionId:sid,host:'worker',workDir:'/sample'}
  const state={pages:[{id:'p',nodes:[node]}]}
  const fresh=randomUUID()
  let launches=0,prompt
  const legacy=legacyHandoffs({read:()=>state,save:fn=>fn(state),live:()=>new Map(),
    dispatch:async (host,type,body)=>{
      assert.equal(host,'worker')
      if (type==='runNode') {
        launches++
        prompt=body.node.prompt
        return {orcaSessionId:fresh,mode:'launched'}
      }
      if (body.orcaSessionId===sid) return readArchivedHistory(sid,body.cursor,root,host)
      return {orcaSessionId:fresh,archived:true,entries:[{role:'user',text:prompt}]}
    }})
  for (let i=0;i<2;i++)
    await assert.rejects(legacy.run('lock','p',{id:'worker'},{node,workDir:node.workDir}),/未确认接力/)
  assert.equal(launches,1)
  assert.ok(prompt.includes(sid) && prompt.includes('reply-108'))
  assert.equal(node.orcaSessionId,sid)
  assert.ok(!JSON.stringify(state).includes('reply-108'))
})

fixture('standalone export reads every page, prepares a fresh direct prompt and reuses identical outputs',async ({home,source,backup,root,sid,sql,ok,cli})=>{
  sql("UPDATE journal_items SET payload_json=json_set(payload_json,'$.body.blocks[0].text',printf('%060000d',42)) WHERE ordinal=52")
  const args=['backup','--source',source,'--session',sid,'--out',backup]
  ok(...args)
  const stamp=fs.statSync(path.join(backup,'SHA256')).ino
  assert.match(ok(...args),/reused: true/)
  assert.equal(fs.statSync(path.join(backup,'SHA256')).ino,stamp)
  sql("UPDATE journal_items SET hidden=1 WHERE ordinal=51")
  assert.notEqual(cli(...args).status,0)
  fs.rmSync(source,{recursive:true})
  const offline=(...args)=>execFileSync(process.execPath,['scripts/migrate-orca-history.mjs',...args],
    {env:{HOME:home,PATH:'',CONTEXT_DOCK_DISABLE_ORCA_DB:'1'},encoding:'utf8'})
  offline('restore','--source',backup,'--out',root)
  fs.rmSync(backup,{recursive:true})
  const [item]=JSON.parse(offline('list','--source',root))
  assert.equal(item.orcaSessionId,sid)
  assert.equal(item.count,103)
  assert.equal(item.entries,undefined)
  const output=path.join(home,'full.json')
  const select=['--source',root,'--session',sid,'--out']
  offline('export',...select,output)
  assert.match(offline('export',...select,output),/复用/)
  const entries=JSON.parse(fs.readFileSync(output)).entries
  assert.equal(entries.length,103)
  assert.equal(entries.find(e=>e.ordinal===52).text.length,60000)
  assert.ok(entries.every((entry,i)=>!i || entry.ordinal>entries[i-1].ordinal))
  const instruction=path.join(home,'instruction.txt'),prompt=path.join(home,'prompt.txt')
  fs.writeFileSync(instruction,'只检查当前任务')
  const handoff=['handoff',...select,prompt,'--instruction-file',instruction]
  offline(...handoff)
  const text=fs.readFileSync(prompt,'utf8')
  assert.equal(unpackPrompt(text),'只检查当前任务')
  assert.match(text,/"truncated":true/)
  assert.match(text,/reply-108/)
  assert.doesNotMatch(text,/归档时可传 nodeId=/)
  assert.match(offline(...handoff),/复用/)
  fs.writeFileSync(instruction,'另一条指令')
  assert.notEqual(cli(...handoff).status,0)
  assert.equal(fs.readFileSync(prompt,'utf8'),text)
  assert.equal(fs.existsSync(path.join(home,'.mindflow-direct-v1')),false)
})

fixture('rejects rehashed overlapping pages and preserves a different restore target',async ({source,backup,root,sid,ok,cli,sql})=>{
  ok('backup','--source',source,'--all','--out',backup)
  sql('UPDATE journal_items SET hidden=1 WHERE ordinal=90')
  ok('backup','--source',source,'--all','--out',root)
  const prior=archiveIndex(root)
  assert.notEqual(cli('restore','--source',backup,'--out',root).status,0)
  assert.deepEqual(archiveIndex(root),prior)
  const index=archiveIndex(backup)
  const key=readArchivedHistory(sid,null,backup).cursor.before
  const file=path.join(backup,sid,key+'.json')
  const page=JSON.parse(fs.readFileSync(file))
  page.entries.at(-1).ordinal=key
  const data=JSON.stringify(page)
  fs.writeFileSync(file,data)
  index.sessions[sid].pages[key]=digest(data)
  fs.writeFileSync(path.join(backup,'manifest.json'),JSON.stringify(index))
  fs.writeFileSync(path.join(backup,'SHA256'),digest(JSON.stringify(index)))
  assert.notEqual(cli('verify','--source',backup).status,0)
  await assert.rejects(buildArchivedHandoff({orcaSessionId:sid},backup))
})

fixture('handoff validates attachment bytes even when invoked without the CLI',async ({source,root,sid,ok})=>{
  ok('backup','--source',source,'--all','--out',root)
  const file=archiveIndex(root).sessions[sid].files[0]
  fs.writeFileSync(path.join(root,sid,'attachments',file),'damaged')
  await assert.rejects(buildArchivedHandoff({orcaSessionId:sid},root),/损坏/)
})

fixture('a restored handoff starts one fresh direct session with the same request on retry and no Orca executable',async ({home,source,backup,root,sid,ok})=>{
  ok('backup','--source',source,'--session',sid,'--out',backup)
  ok('restore','--source',backup,'--out',root)
  fs.rmSync(source,{recursive:true})
  const prompt=path.join(home,'prompt.txt')
  const task=path.join(home,'task.txt')
  fs.writeFileSync(task,'接着核对结果')
  ok('handoff','--source',root,'--session',sid,'--instruction-file',task,'--out',prompt)
  for (const file of ['direct-runtime','direct-command','direct-store','mindflow-lock','direct-image-view','prompt-decoder'])
    fs.copyFileSync(new URL('../mindflow-hub/'+file+'.mjs',import.meta.url),path.join(home,file+'.mjs'))
  fs.writeFileSync(path.join(home,'images.mjs'),'export const saveIncomingImages=()=>[]')
  fs.writeFileSync(path.join(home,'direct-provider.mjs'),`
    export const directCapabilities=()=>({codex:true})
    export const prompts=[]
    export async function runProvider({prompt,onSession,onEvent}) {
      prompts.push(prompt)
      onSession('fixture')
      onEvent({kind:'message',role:'assistant',text:'收到'})
    }`)
  execFileSync(process.execPath,['--input-type=module','-e',`
    import fs from 'node:fs'
    import assert from 'node:assert/strict'
    import {setTimeout as delay} from 'node:timers/promises'
    import {directSend,directHistory,isDirectSid} from './direct-runtime.mjs'
    import {prompts} from './direct-provider.mjs'
    const prompt=fs.readFileSync('prompt.txt','utf8')
    const request={node:{runtime:'direct',agent:'codex',id:'fresh'},prompt,cwd:process.cwd(),requestId:'migration-01'}
    const first=await directSend(request)
    assert.ok(isDirectSid(first.orcaSessionId))
    assert.notEqual(first.orcaSessionId,process.env.SOURCE_ID)
    assert.equal((await directSend(request)).orcaSessionId,first.orcaSessionId)
    for(let i=0;i<100 && (await directHistory(first.orcaSessionId)).state==='working';i++) await delay(10)
    assert.deepEqual(prompts,[prompt])
    assert.ok(prompt.includes('首条指令') && prompt.includes('reply-108') && prompt.includes('接着核对结果'))
    assert.equal((await directHistory(first.orcaSessionId)).lastAssistantMessage,'收到')
  `],{cwd:home,env:{HOME:home,PATH:'',SOURCE_ID:sid},timeout:10000})
  assert.deepEqual(archiveIndex(backup),archiveIndex(root))
})
