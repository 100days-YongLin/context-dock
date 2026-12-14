import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import vm from 'node:vm'
import {execFileSync} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {readChatImageDataUrl} from '../mindflow-hub/images.mjs'
import {journalPage} from '../mindflow-hub/history.mjs'

test('Orca history respects epoch, visibility, tombstones and page boundaries',{skip:!fs.existsSync('/usr/bin/sqlite3')},async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'Orca 会话 #?% '))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  const db=path.join(dir,'agent-session-domain.db'), sid=randomUUID(), epoch=randomUUID()
  execFileSync('/usr/bin/sqlite3',[db,`
    PRAGMA journal_mode=WAL;
    CREATE TABLE journal_chat_state(session_id,epoch,derived_turn_item_id);
    CREATE TABLE journal_items(session_id,epoch,ordinal,item_id,turn_id,kind,message_role,root,hidden,subagent_row,signed_out,payload_json);
    CREATE TABLE journal_removed_turns(session_id,epoch,turn_id);
    CREATE TABLE journal_item_tombstones(session_id,epoch,item_id);
    INSERT INTO journal_chat_state VALUES('${sid}','${epoch}',NULL);
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<109)
    INSERT INTO journal_items SELECT '${sid}','${epoch}',i,i,i,'message','assistant',1,0,0,0,
      '{"body":{"blocks":[{"type":"text","text":"hello"}]}}' FROM n;
    INSERT INTO journal_removed_turns VALUES('${sid}','${epoch}',102);
    INSERT INTO journal_item_tombstones VALUES('${sid}','${epoch}',103);
    UPDATE journal_items SET hidden=1 WHERE ordinal=104;
    UPDATE journal_items SET subagent_row=1 WHERE ordinal=105;
    UPDATE journal_items SET message_role='reasoning' WHERE ordinal=106;
    UPDATE journal_items SET epoch='old' WHERE ordinal=107;
    UPDATE journal_items SET session_id='other' WHERE ordinal=108;
    UPDATE journal_items SET kind='tool-call',payload_json='{"body":{"name":"test","input":"secret","state":"done"}}' WHERE ordinal=109;
  `])
  const file=path.join(dir,'native.gif')
  fs.writeFileSync(file,'GIF89a')
  execFileSync('/usr/bin/sqlite3',[db,`UPDATE journal_items SET payload_json='{"body":{"blocks":[{"type":"image-ref","path":"${file}"}]}}' WHERE ordinal=101`])
  execFileSync('/usr/bin/sqlite3',[db,'PRAGMA wal_checkpoint(TRUNCATE);'])
  for (const suffix of ['-wal','-shm']) if (fs.existsSync(db+suffix)) fs.unlinkSync(db+suffix)
  const page=await journalPage(sid,null,db)
  assert.deepEqual(page.entries.find(e=>e.ordinal===101).images,[{path:file}])
  const read=orcaSessionId=>readChatImageDataUrl(file,{allowedDirs:[],dbPath:db,orcaSessionId})
  assert.equal((await read(sid)).mimeType,'image/gif')
  await assert.rejects(read(randomUUID()))
  assert.equal(page.state,'done')
  assert.equal(fs.existsSync(db+'-wal') || fs.existsSync(db+'-shm'),false)
  execFileSync('/usr/bin/sqlite3',[db,"UPDATE journal_chat_state SET derived_turn_item_id='active'"])
  assert.equal((await journalPage(sid,null,db)).state,'working')
  execFileSync('/usr/bin/sqlite3',[db,`UPDATE journal_chat_state SET derived_turn_item_id='';
    UPDATE journal_items SET payload_json=json_set(payload_json,'$.body.state','running') WHERE ordinal=109`])
  assert.equal((await journalPage(sid,null,db)).state,'working')
  // A preview process from an already closed turn must not keep the chat running.
  execFileSync('/usr/bin/sqlite3',[db,`INSERT INTO journal_items VALUES('${sid}','${epoch}',0,0,0,'turn',null,1,0,0,0,'{"body":{"state":"completed"}}')`])
  assert.equal((await journalPage(sid,null,db)).state,'done')
  assert.equal(page.entries.length,100)
  assert.deepEqual(page.entries.at(-1),{ordinal:109,kind:'tool',name:'test',state:'done'})
  const older=await journalPage(sid,page.cursor,db)
  assert.deepEqual(older.entries.map(e=>e.ordinal),[1,2])
  assert.equal(older.cursor,null)
  assert.equal(page.entries[0].ordinal,3)
  await assert.rejects(journalPage(sid,{...page.cursor,epoch:randomUUID()},db))
  await assert.rejects(journalPage(sid,{...page.cursor,before:'invalid'},db))
})

test('refresh keeps earlier pages without duplicating new messages or mixing sessions',()=>{
  const source=fs.readFileSync(new URL('../mindflow-ui/chat.js',import.meta.url),'utf8')
  const merge=vm.runInNewContext('('+source.slice(source.indexOf('function mergeHistory'),source.indexOf('  async function refreshInspectorChat'))+')')
  const page=(start,epoch='a')=>({epoch,entries:[{ordinal:start},{ordinal:start+1}],cursor:{before:start,epoch}})
  const both=merge(page(3),page(1),true)
  const next=merge(both,page(4),false)
  assert.deepEqual(Array.from(next.entries,e=>e.ordinal),[1,2,3,4,5])
  assert.equal(merge(next,page(4,'b'),false).entries.length,2)
  assert.throws(()=>merge(next,page(1,'b'),true))
})
