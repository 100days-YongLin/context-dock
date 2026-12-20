import test from 'node:test'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {createHash,randomUUID} from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {fileURLToPath,pathToFileURL} from 'node:url'
import {setTimeout as delay} from 'node:timers/promises'
import {isDirectSid} from '../mindflow-hub/direct-store.mjs'

const host='fixture-worker'
const read=file=>JSON.parse(fs.readFileSync(file,'utf8'))
function write(file,value) {
  const bytes=JSON.stringify(value)
  fs.writeFileSync(file,bytes,{mode:0o600})
  return createHash('sha256').update(bytes).digest('hex')
}

// Same private archive layout as migrate-orca-history, without an Orca profile or SQLite.
function archiveSessions(root,sessions) {
  fs.mkdirSync(root,{mode:0o700})
  const index={version:1,source:'orca',host,profile:'fixture',createdAt:new Date().toISOString(),sessions:{}}
  for (const {sid,epoch,entries} of sessions) {
    const dir=path.join(root,sid)
    fs.mkdirSync(path.join(dir,'attachments'),{recursive:true,mode:0o700})
    const pages={}
    let key='latest'
    for (let end=entries.length;end>0;end-=100) {
      const rows=entries.slice(Math.max(0,end-100),end)
      const cursor=end>100?{epoch,before:rows[0].ordinal}:null
      pages[key]=write(path.join(dir,key+'.json'),{orcaSessionId:sid,epoch,entries:rows,cursor})
      key=String(cursor?.before)
    }
    index.sessions[sid]={epoch,title:'fixture',model:'default',busy:false,pages,files:[],missing:0,count:entries.length}
  }
  fs.writeFileSync(path.join(root,'SHA256'),write(path.join(root,'manifest.json'),index),{mode:0o600})
}

function fixture(t) {
  const home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'direct migration ')))
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}))
  const at=name=>path.join(home,name)
  const env={HOME:home,PATH:'',TMPDIR:home,ORCA_USER_DATA_PATH:at('absent'),
    ORCA_CLI_COMMAND:at('no-orca'),CONTEXT_DOCK_DISABLE_ORCA_DB:'1'}
  const cli=(name,...args)=>{
    const script=fileURLToPath(new URL('../scripts/'+name+'.mjs',import.meta.url))
    const result=spawnSync(process.execPath,[script,...args],{cwd:home,env,encoding:'utf8',timeout:15000})
    assert.ifError(result.error)
    assert.doesNotMatch(result.stdout+result.stderr,/ARCHIVE_ONLY|NOT_A_NEW_COMMAND/)
    assert.equal(result.status,0,name+': '+result.stderr)
  }
  const sessions=['codex','antigravity'].map((agent,i)=>{
    const messages=i?['ARCHIVE_ONLY_OTHER','synthetic reply']:['NOT_A_NEW_COMMAND',
      ...Array.from({length:100},(_,n)=>'row-'+n+'-'+'x'.repeat(2048)),
      'ARCHIVE_ONLY_LAST_USER','ARCHIVE_ONLY_LAST_REPLY']
    const entries=messages.map((text,j)=>({kind:'message',ordinal:j+1,role:j===0 || j===messages.length-2?'user':'assistant',text}))
    if (!i) {
      Object.assign(entries[95],{role:'user',text:'APPROVAL_ONLY',answerQuestion:true})
      Object.assign(entries[96],{kind:'tool',text:'TOOL_ONLY'})
      Object.assign(entries[97],{role:'user',text:'/goal OLD_GOAL'})
    }
    return {agent,sid:randomUUID(),epoch:randomUUID(),entries}
  })
  archiveSessions(at('archive'),sessions)
  const node={runtime:'orca',agent:'codex',model:'default',effort:'',host,workDir:home,orcaSessionId:'',liveState:'idle'}
  const nodes=sessions.map(({agent,sid})=>({...node,id:'task-'+agent,title:agent,agent,
    orcaSessionId:sid,sessionHost:host,liveState:'done'}))
  nodes.push({...node,id:'empty',title:'New task'},{...node,id:'foreign',title:'Other host',host:'other-worker'})
  // An older graph has no model/effort. Live defaults are not saved choices
  // and must not cause a successful import followed by a rejected binding.
  delete nodes[0].model
  delete nodes[0].effort
  const state={version:2,activePageId:'page',pages:[{id:'page',title:'Fixture',workDir:home,projectHost:host,nodes}]}
  const snapshot={...state,catalog:{hosts:[{id:host,online:true,directEngines:{codex:true,antigravity:true}}]},
    orcaSessions:sessions.map(({sid,agent})=>({orcaSessionId:sid,agent,host,workDir:home,state:'done',runtime:'orca',model:'default',effort:'high'}))}
  write(at('snapshot.json'),snapshot)
  write(at('state.json'),state)
  return {home,at,cli,sessions,state,snapshot}
}

// Only the transport is replaced. Exercise the real direct-store, history and send path.
async function offlineRuntime(t,home) {
  const prior=process.env.HOME
  process.env.HOME=home
  t.after(()=>{if (prior===undefined) delete process.env.HOME; else process.env.HOME=prior})
  const hub=new URL('../mindflow-hub/',import.meta.url)
  const dir=path.join(home,'runtime')
  fs.mkdirSync(dir)
  for (const file of fs.readdirSync(hub)) {
    if (file.endsWith('.mjs') && file!=='direct-provider.mjs')
      fs.copyFileSync(new URL(file,hub),path.join(dir,file))
  }
  fs.writeFileSync(path.join(dir,'direct-provider.mjs'),`
    export const calls=[]
    export const directCapabilities=()=>({codex:true,antigravity:true})
    export async function runProvider({agent,providerId,prompt,browserPrompt,command,onSession,onEvent}) {
      calls.push({agent,providerId,prompt,browserPrompt,command})
      await onSession(providerId || 'fresh-'+agent)
      onEvent({kind:'message',role:'assistant',text:'fixture reply'})
    }
  `)
  const load=file=>import(pathToFileURL(path.join(dir,file)).href)
  return {...await load('direct-runtime.mjs'),...await load('direct-provider.mjs')}
}

async function transcript(runtime,sid) {
  const entries=[]
  let page=await runtime.directHistory(sid)
  assert.equal(page.state,'done')
  for (;;) {
    entries.unshift(...page.entries)
    if (!page.cursor) return entries
    page=await runtime.directHistory(sid,page.cursor)
  }
}

async function send(runtime,node,prompt,requestId) {
  const sid=node.orcaSessionId
  const result=await runtime.directSend({node,sid,cwd:node.workDir,prompt,requestId,browserPrompt:prompt})
  assert.equal(result.orcaSessionId,sid)
  for (let i=0;i<300;i++) {
    const history=await runtime.directHistory(sid)
    if (history.state==='done') return
    assert.equal(history.state,'working')
    await delay(10)
  }
  assert.fail('fixture provider did not settle')
}

test('offline Orca migration: plan, import, bind, read both pages and continue exactly once with bounded background',async t=>{
  const {home,at,cli,sessions,state,snapshot}=fixture(t)
  const plan=at('plan.json'),receipt=at('receipt.json'),out=at('bound.json')
  cli('plan-direct-migration','--host',host,'--snapshot',at('snapshot.json'),'--out',plan)
  const expected=state.pages[0].nodes.filter(n=>n.host===host).map(n=>({
    pageId:'page',nodeId:n.id,host,sourceSid:n.orcaSessionId,agent:n.agent,model:n.model ?? '',effort:n.effort ?? '',cwd:home
  }))
  const byNode=items=>[...items].sort((a,b)=>a.nodeId.localeCompare(b.nodeId))
  const planned=read(plan)
  assert.deepEqual({...planned,items:byNode(planned.items)},{version:1,items:byNode(expected)})
  assert.deepEqual(read(at('snapshot.json')),snapshot)
  assert.deepEqual(read(plan+'.sids').sort(),sessions.map(s=>s.sid).sort())

  const importArgs=['import-orca-direct','--archive',at('archive'),'--plan',plan,'--host',host]
  cli(...importArgs,'--out',receipt,'--apply')
  const imported=read(receipt)
  const publicItems=imported.items.map(({sid,...rest})=>rest)
  assert.deepEqual({...imported,items:byNode(publicItems)},{version:1,items:byNode(expected)})
  const bindings=new Map(imported.items.map(item=>[item.nodeId,item.sid]))
  assert.equal(bindings.get('empty'),'')
  const store=at('.mindflow-direct-v1')
  const records=()=>fs.readdirSync(store).filter(name=>name.endsWith('.json')).sort()
  assert.equal(records().length,sessions.length)
  for (const {sid:sourceSid,epoch,entries,agent} of sessions) {
    const sid=bindings.get('task-'+agent)
    assert.ok(isDirectSid(sid))
    assert.notEqual(sid,sourceSid)
    const record=read(path.join(store,sid+'.json'))
    assert.equal(record.providerId,undefined)
    assert.equal(record.agent,agent)
    assert.equal(record.cwd,home)
    const metadata={sourceSid,host,epoch,entryCount:entries.length}
    for (const [key,value] of Object.entries(metadata)) assert.equal(record.migration[key],value)
  }
  cli('apply-direct-bindings','--state',at('state.json'),'--receipt',receipt,'--out',out)
  assert.deepEqual(read(at('state.json')),state)
  const [page]=read(out).pages
  assert.deepEqual([...page.dismissedSessions].sort(),sessions.map(s=>s.sid).sort())
  const nodes=page.nodes
  const find=id=>nodes.find(n=>n.id===id)
  for (const [id,sid] of bindings) {
    assert.equal(find(id).runtime,'direct')
    assert.equal(find(id).orcaSessionId,sid)
  }
  assert.deepEqual(find('foreign'),state.pages[0].nodes.at(-1))
  // Work arriving after planning must prevent rebinding that particular node.
  const changed=structuredClone(state)
  const queued=changed.pages[0].nodes[0]
  queued.messageQueue=[{id:'pending',text:'NOT_A_NEW_COMMAND'}]
  write(at('changed.json'),changed)
  cli('apply-direct-bindings','--state',at('changed.json'),'--receipt',receipt,'--out',at('partial.json'))
  const [partial]=read(at('partial.json')).pages
  assert.deepEqual(partial.nodes.find(n=>n.id===queued.id),queued)
  assert.ok(!partial.dismissedSessions.includes(queued.orcaSessionId))
  assert.equal(partial.nodes.find(n=>n.id==='task-antigravity').runtime,'direct')

  // The original archive is no longer mounted. Neither history nor the first
  // provider launch is allowed to consult the old session or a live Orca CLI.
  fs.renameSync(at('archive'),at('offline'))
  const runtime=await offlineRuntime(t,home)
  for (const {agent,entries} of sessions) {
    const sid=find('task-'+agent).orcaSessionId
    assert.deepEqual(await transcript(runtime,sid),entries)
  }
  assert.equal(runtime.calls.length,0)
  const node=find('task-codex')
  const current='本轮只核对虚构清单'
  await send(runtime,node,current,'new-turn')
  await send(runtime,node,current,'new-turn')
  assert.equal(runtime.calls.length,1)
  const [launch]=runtime.calls
  assert.equal(launch.agent,'codex')
  assert.equal(launch.providerId,undefined)
  assert.equal(launch.browserPrompt,current)
  assert.ok(!launch.command)
  assert.ok(launch.prompt.endsWith(current))
  assert.ok(launch.prompt.includes('ARCHIVE_ONLY_LAST_REPLY'))
  assert.ok(launch.prompt.includes('NOT_A_NEW_COMMAND'))
  assert.ok(!/APPROVAL_ONLY|TOOL_ONLY|OLD_GOAL|ARCHIVE_ONLY_OTHER/.test(launch.prompt))
  assert.ok(Buffer.byteLength(launch.prompt)<16*1024)
  const next='本轮继续核对第二项'
  await send(runtime,node,next,'next-turn')
  assert.equal(runtime.calls.length,2)
  assert.equal(runtime.calls[1].providerId,'fresh-codex')
  assert.equal(runtime.calls[1].prompt,next)
  const history=await transcript(runtime,node.orcaSessionId)
  assert.deepEqual(history.slice(0,sessions[0].entries.length),sessions[0].entries)
  assert.deepEqual(history.slice(sessions[0].entries.length).map(row=>row.text),[current,'fixture reply',next,'fixture reply'])

  const other=find('task-antigravity')
  await send(runtime,other,'独立的第二个任务','other-turn')
  assert.equal(runtime.calls.length,3)
  const last=runtime.calls[2]
  assert.equal(last.agent,'antigravity')
  assert.equal(last.providerId,undefined)
  assert.ok(last.prompt.includes('ARCHIVE_ONLY_OTHER'))
  assert.ok(!last.prompt.includes('ARCHIVE_ONLY_LAST_REPLY'))

  // Retrying the offline import must not erase the new turns or mint new SIDs.
  fs.renameSync(at('offline'),at('archive'))
  cli(...importArgs,'--out',at('again.json'),'--apply')
  assert.deepEqual(read(at('again.json')),imported)
  assert.equal(records().length,sessions.length)
  assert.deepEqual(await transcript(runtime,node.orcaSessionId),history)
})
