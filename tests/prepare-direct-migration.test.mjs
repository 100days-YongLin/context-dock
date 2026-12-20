import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync,spawnSync} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {fileURLToPath,pathToFileURL} from 'node:url'
import {isDirectSid} from '../mindflow-hub/direct-store.mjs'

const read=file=>JSON.parse(fs.readFileSync(file,'utf8'))
const sqlite='/usr/bin/sqlite3'
const script=fileURLToPath(new URL('../scripts/prepare-direct-migration.mjs',import.meta.url))

function fixture(t) {
  const home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'mf private 准备 ')))
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}))
  const at=(...parts)=>path.join(home,...parts)
  const nodes=[],orcaSessions=[],source=at('custom profile')
  const snapshot={pages:[{id:'p',nodes,workDir:home,projectHost:'local'}],orcaSessions,
    catalog:{hosts:[{id:'local',online:true,directEngines:{codex:true}}]}}
  function add(sid='') {
    nodes.push({id:'n'+nodes.length,host:'local',agent:'codex',model:'default',effort:'',workDir:home,
      orcaSessionId:sid,liveState:sid?'done':'idle',prompt:'private instruction'})
    if (sid) orcaSessions.push({host:'local',agent:'codex',orcaSessionId:sid,workDir:home,state:'done'})
  }
  const mock=at('mock.mjs')
  fs.writeFileSync(mock,`
    import fs from 'node:fs'
    globalThis.fetch=async (url,opts)=>{
      if (url!=='http://127.0.0.1:18960/api/request' || JSON.parse(opts.body).name!=='mindflow.getSnapshot') throw Error()
      return Response.json({ok:true,output:JSON.parse(fs.readFileSync('snapshot.json'))})
    }
    if (process.argv[2]==='verify' && process.env.DAMAGE) fs.writeFileSync(process.argv[4]+'/SHA256','invalid')
  `)
  const run=(dir,args=[],fail=false,damage=false)=>{
    const data=JSON.stringify(snapshot)
    fs.writeFileSync(at('snapshot.json'),data)
    const env={HOME:home,TMPDIR:home,PATH:'/usr/bin:/bin',ORCA_USER_DATA_PATH:source,
      NODE_OPTIONS:'--import='+pathToFileURL(mock).href,...(damage && {DAMAGE:'1'})}
    const r=spawnSync(process.execPath,[script,'--host','local','--out',dir,...args],{env,cwd:home,encoding:'utf8',timeout:30000})
    assert.ifError(r.error)
    for (const secret of [home,'private instruction','history secret',...orcaSessions.map(s=>s.orcaSessionId)])
      assert.ok(!(r.stdout+r.stderr).includes(secret))
    assert.equal(r.status,fail?1:0,r.stderr)
    assert.equal(fs.readFileSync(at('snapshot.json'),'utf8'),data)
    if (fail) return
    assert.match(r.stdout,/apply-direct-bindings\.mjs --state .* --receipt NEWDIR\/receipt\.json --out /)
    assert.equal(fs.statSync(at(dir)).mode&0o777,0o700)
    return JSON.parse(r.stdout.split('\n')[0])
  }
  return {at,add,run,source}
}

for (const empty of [true,false]) test('prepare without an Orca profile, empty plan = '+empty,t=>{
  const {at,add,run}=fixture(t)
  if (!empty) add()
  const count=empty?0:1
  assert.equal(run('preview').accepted,count)
  assert.deepEqual(fs.readdirSync(at('preview')).sort(),['plan.json','plan.json.sids'])
  assert.equal(run('apply',['--apply']).accepted,count)
  const plan=read(at('apply','plan.json')),file=at('apply','receipt.json')
  assert.deepEqual(read(file),{version:1,items:plan.items.map(item=>({...item,sid:''}))})
  assert.equal(fs.statSync(file).mode&0o777,0o600)
  assert.ok(!fs.existsSync(at('.mindflow-direct-v1')))
  const before=fs.readFileSync(file)
  run('apply',['--apply'],true)
  assert.deepEqual(fs.readFileSync(file),before)
  run('other',['--apply','--apply'],true)
  assert.ok(!fs.existsSync(at('other')))
})

test('prepare selects only planned history, verifies before import and never writes the graph',
  {skip:!fs.existsSync(sqlite)},t=>{
    const {at,add,run,source}=fixture(t)
    const sid=randomUUID(),epoch=randomUUID()
    add(sid); add(); add(randomUUID())
    const dir=path.join(source,'profiles','local-default')
    fs.mkdirSync(dir,{recursive:true})
    execFileSync(sqlite,['-init','/dev/null',path.join(dir,'profile-state.db'),`
      CREATE TABLE profile_state_documents(domain,payload);
      CREATE TABLE profile_state_document_parts(domain,part_key,payload);`])
    const db=path.join(source,'agent-session-domain.db')
    execFileSync(sqlite,['-init','/dev/null',db,`
      CREATE TABLE journal_chat_state(session_id,epoch,derived_turn_item_id,last_activity_at);
      CREATE TABLE journal_queue_cards(session_id,epoch,state);
      CREATE TABLE journal_items(session_id,epoch,ordinal,item_id,turn_id,kind,message_role,root,hidden,subagent_row,signed_out,payload_json);
      CREATE TABLE journal_removed_turns(session_id,epoch,turn_id);
      CREATE TABLE journal_item_tombstones(session_id,epoch,item_id);
      CREATE TABLE agent_session_records(session_id,record_json);
      INSERT INTO agent_session_records VALUES('${sid}','{"profileId":"local-default"}');
      INSERT INTO journal_chat_state VALUES('${sid}','${epoch}',NULL,1);
      INSERT INTO journal_items VALUES('${sid}','${epoch}',1,1,1,'message','user',1,0,0,0,
        '{"body":{"blocks":[{"type":"text","text":"history secret"}]}}');`])
    const original=fs.readFileSync(db)
    assert.equal(run('preview').skipped,1)
    assert.ok(!fs.existsSync(at('preview','receipt.json')))
    run('broken',['--apply'],true,true)
    assert.ok(!fs.existsSync(at('broken','receipt.json')))
    assert.ok(!fs.existsSync(at('.mindflow-direct-v1')))
    assert.equal(run('apply',['--apply']).accepted,2)
    const receipt=at('apply','receipt.json')
    assert.equal(fs.statSync(receipt).mode&0o777,0o600)
    assert.doesNotMatch(fs.readFileSync(receipt,'utf8'),/history secret|private instruction|providerId/)
    const {items}=read(receipt)
    assert.equal(items.length,2)
    assert.ok(isDirectSid(items[0].sid))
    assert.equal(items[1].sid,'')
    const record=read(at('.mindflow-direct-v1',items[0].sid+'.json'))
    assert.equal(record.migration.sourceSid,sid)
    assert.equal(record.migration.epoch,epoch)
    assert.equal(record.entries[0].text,'history secret')
    assert.ok(!record.providerId)
    assert.deepEqual(fs.readFileSync(db),original)
    const graph={version:1,pages:read(at('snapshot.json')).pages}
    fs.writeFileSync(at('frozen'),JSON.stringify(graph))
    const bind=fileURLToPath(new URL('../scripts/apply-direct-bindings.mjs',import.meta.url))
    execFileSync(process.execPath,[bind,'--state',at('frozen'),'--receipt',receipt,'--out',at('next')],
      {env:{HOME:at(),PATH:''},stdio:'pipe'})
    assert.deepEqual(read(at('frozen')),graph)
    const [bound,unbound,missing]=read(at('next')).pages[0].nodes
    assert.equal(bound.orcaSessionId,items[0].sid)
    assert.equal(unbound.runtime,'direct')
    assert.equal(unbound.orcaSessionId,'')
    assert.deepEqual(missing,graph.pages[0].nodes[2])
  })
