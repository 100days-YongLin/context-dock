import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {execFileSync} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {journalPage,readOrcaHistory} from '../mindflow-hub/history.mjs'
import {saveIncomingImages,formatPromptWithImages,readChatImageDataUrl} from '../mindflow-hub/images.mjs'

const sqlite={skip:!fs.existsSync('/usr/bin/sqlite3')}
const output='/tmp/demo/tmp.png'
const command=source=>`/bin/zsh -lc "sips -Z 620 '${source}' --out ${output} >/dev/null"`
const viewed=(file=output)=>({blocks:[{type:'text',text:'Viewed image',presentation:'image-operation'},{type:'image-ref',path:file}]})
const shell=source=>({name:'shell',state:'completed',exitCode:0,input:{command:command(source)}})
function fixture(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'history images '))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  const db=path.join(dir,'agent-session-domain.db'),sid=randomUUID(),epoch=randomUUID()
  const attachmentDir=path.join(dir,'agent-session-attachments')
  const images=saveIncomingImages(Array.from({length:6},(_,i)=>({
    name:'photo.gif',dataUrl:'data:image/gif;base64,'+Buffer.from('GIF89a'+i).toString('base64')
  })),{attachmentDir})
  const sql=query=>execFileSync('/usr/bin/sqlite3',[db,query])
  sql(`CREATE TABLE journal_chat_state(session_id,epoch,derived_turn_item_id,last_activity_at);
    CREATE TABLE journal_queue_cards(session_id,epoch,state);
    CREATE TABLE journal_items(session_id,epoch,ordinal,item_id,turn_id,kind,message_role,root,hidden,subagent_row,signed_out,payload_json);
    CREATE TABLE journal_removed_turns(session_id,epoch,turn_id);
    CREATE TABLE journal_item_tombstones(session_id,epoch,item_id);
    INSERT INTO journal_chat_state VALUES('${sid}','${epoch}',NULL,1);`)
  const add=(i,role,body,turnItemId='turn')=>{
    const payload=JSON.stringify({turnScope:{kind:'turn',turnItemId},body}).replaceAll("'","''")
    sql(`INSERT INTO journal_items VALUES('${sid}','${epoch}',${i},${i},NULL,'${role==='tool'?'tool-call':'message'}','${role}',1,0,0,0,'${payload}')`)
  }
  add(1,'user',{blocks:[{type:'text',text:formatPromptWithImages('check',images)}]})
  add(2,'user',{blocks:[{type:'text',text:'additional directions'}]})
  return {dir,images,add,sql,page:()=>journalPage(sid,null,db),
    read:file=>readChatImageDataUrl(file,{allowedDirs:[attachmentDir],dbPath:db,orcaSessionId:sid})}
}

test('six views sharing a destination resolve their own authorized sources across a page boundary',sqlite,async t=>{
  const {images,add,page,read,sql}=fixture(t)
  images.forEach(({path},i)=>{
    add(3+i*2,'tool',shell(path))
    add(4+i*2,'assistant',viewed())
  })
  sql(`WITH RECURSIVE n(i) AS (SELECT 15 UNION ALL SELECT i+1 FROM n WHERE i<103)
    INSERT INTO journal_items SELECT session_id,epoch,i,i,NULL,'message','assistant',1,0,0,0,'{"body":{"blocks":[]}}' FROM n,journal_chat_state`)
  const {entries}=await page()
  assert.equal(entries[0].ordinal,4)
  const views=entries.filter(e=>e.imageOperation==='view')
  assert.equal(views.length,6)
  assert.doesNotMatch(JSON.stringify(entries),/tmp\.png|sips|dev\/null/)
  for (const [i,e] of views.entries()) {
    assert.deepEqual(e.images,[{path:images[i].path}])
    assert.equal(e.imagePreparationOrdinal,e.ordinal-1)
    assert.equal(e.imageUnavailable,undefined)
    assert.equal((await read(e.images[0].path)).dataUrl,'data:image/gif;base64,'+Buffer.from('GIF89a'+i).toString('base64'))
  }
})

test('direct views require exact same-turn uploads and never claim an unrelated tool',sqlite,async t=>{
  const {images,add,page,dir,read}=fixture(t)
  const outside=path.join(dir,'outside.png')
  fs.writeFileSync(outside,'GIF89a')
  add(3,'tool',{name:'shell',state:'completed',exitCode:0,input:{command:'unrelated'}})
  add(4,'assistant',viewed(images[0].path))
  add(5,'assistant',viewed(images[1].path),'another')
  add(6,'user',{blocks:[{type:'text',text:formatPromptWithImages('check',[{name:'outside.png',path:outside}])}]})
  add(7,'assistant',viewed(outside))
  add(8,'user',{blocks:[{type:'image-ref',path:images[2].path}]},'native')
  const legacy=viewed(images[2].path)
  delete legacy.blocks[0].presentation
  add(9,'assistant',legacy,'native')
  const views=(await page()).entries.filter(e=>e.imageOperation==='view')
  assert.deepEqual(views.map(e=>e.images?.[0].path),[images[0].path,undefined,undefined,images[2].path])
  assert.ok(views.every(e=>e.imagePreparationOrdinal===undefined))
  assert.ok(views[1].imageUnavailable && views[2].imageUnavailable)
  // A shell argument alone cannot authorize a new preview path.
  const other=path.join(dir,'other.png')
  fs.writeFileSync(other,'GIF89a')
  add(10,'tool',shell(other))
  add(11,'assistant',viewed())
  await assert.rejects(read(other),/无权/)
})

test('ambiguous, failed, hidden, non-adjacent and cross-turn operations retain unavailable view counts',sqlite,async t=>{
  const {images,add,sql,page}=fixture(t)
  const source=images[0].path,tool=shell(source)
  let i=3
  for (const bad of [{...tool,state:'running'},{...tool,exitCode:1},{...tool,exitCode:undefined},
    {...tool,name:'other'},shell(source+'x'),{...tool,input:{command:command(source)+' && echo secret'}},
    {...tool,input:{command:command(source).replace(output,'/tmp/wrong.png')}},
    {...tool,input:{command:command(source).replace('sips','echo secret; sips')}}]) {
    add(i++,'tool',bad)
    add(i++,'assistant',viewed())
  }
  add(i++,'tool',tool,'different')
  add(i++,'assistant',viewed())
  add(i++,'tool',tool)
  add(i++,'assistant',{blocks:[]})
  add(i++,'assistant',viewed())
  add(i,'tool',tool)
  sql('UPDATE journal_items SET hidden=1 WHERE ordinal='+i++)
  add(i++,'assistant',viewed())
  const multi=viewed()
  multi.blocks.push({type:'image-ref',path:images[1].path})
  add(i++,'tool',tool)
  add(i++,'assistant',multi)
  const denied=(await page()).entries.filter(e=>e.imageOperation==='view')
  assert.equal(denied.length,12)
  assert.ok(denied.every(e=>e.imageUnavailable && !e.images && !e.imagePreparationOrdinal))
  add(i++,'tool',tool)
  add(i++,'assistant',viewed())
  assert.equal((await page()).entries.at(-1).images[0].path,source)
  sql('INSERT INTO journal_item_tombstones SELECT session_id,epoch,1 FROM journal_chat_state')
  const views=(await page()).entries.filter(e=>e.imageOperation==='view')
  assert.equal(views.length,13)
  assert.ok(views.every(e=>e.imageUnavailable && !e.images && !e.imagePreparationOrdinal))
})

test('CLI-only history without provenance keeps view counts and leaves normal images alone',async()=>{
  const normal={role:'assistant',text:'output',images:[{path:'/demo/report.png'}]}
  const entries=[{role:'assistant',text:'Viewed image',images:[{path:output}]},normal]
  const page=await readOrcaHistory(async()=>({entries}),randomUUID(),null,'fixture')
  assert.deepEqual(page.entries,[{role:'assistant',text:'Viewed image',imageOperation:'view',imageUnavailable:true},normal])
})
