import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import * as fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {createProjectSync} from '../mindflow-hub/project-sync.mjs'

async function setup(t,overrides={}) {
  const dir=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'mf-sync-')))
  t.after(()=>fs.rm(dir,{recursive:true,force:true}))
  const workDir=path.join(dir,'source')
  await fs.mkdir(workDir)
  const git=(...args)=>execFileSync('git',args,{cwd:workDir,env:{PATH:'/usr/bin:/bin',HOME:dir,GIT_CONFIG_NOSYSTEM:'1'}})
  git('init','--template=','-q')
  const file=path.join(workDir,'main.js')
  await fs.writeFile(file,'first')
  git('add','.')
  const row={pageId:'page',nodeId:'node',orcaSessionId:'session',workDir}
  const projects={demo:workDir}
  const chat={orcaSessionId:'session',state:'working',epoch:1,entries:[{role:'user',ordinal:1,text:'sample'}]}
  const calls=[],reads=[]
  const sync=createProjectSync({
    workerId:'worker',projects,
    readChat:async input=>{reads.push(input);return chat},
    post:async (url,body)=>{calls.push({url,body});return {ok:true}},
    ...overrides
  })
  t.after(sync.close)
  return {...sync,row,projects,chat,calls,reads,dir,file,workDir}
}

test('exact grant, Git root and complete binding required before reading or uploading',async t=>{
  const {row,projects,observe,reads,calls,dir,workDir}=await setup(t)
  const alias=path.join(dir,'alias')
  await fs.symlink(workDir,alias)
  projects.alias=alias
  projects.nongit=dir
  await observe([null,{},...[
    {workDir:alias},{workDir:dir},{workDir:workDir+'/child'},{workDir:dir+'/../source'},
    {workDir:'source'},{projectId:'other'},{nodeId:''},{pageId:'../page'},{orcaSessionId:null}
  ].map(delta=>({...row,...delta}))])
  projects.second=workDir
  await observe([row])
  assert.equal(reads.length,0)
  assert.equal(calls.length,0)
  await observe([{...row,projectId:'demo'}])
  assert.equal(calls.length,2)
})

test('first sync splits history and files, ignores duplicates and clocks, observes terminal and file changes',async t=>{
  const {row,observe,chat,calls,file,reads}=await setup(t)
  await observe([row,row])
  assert.equal(reads.length,1)
  assert.equal(calls.length,2)
  const binding={workerId:'worker',projectId:'demo',pageId:'page',nodeId:'node',orcaSessionId:'session'}
  for(const {url,body} of calls) {
    assert.equal(url,'/api/worker/projectSync')
    const {chat,snapshot,...ids}=body
    assert.deepEqual(ids,binding)
    assert.notEqual(Boolean(chat),Boolean(snapshot))
  }
  chat.updatedAt=123
  await observe([{...row,projectId:'demo'}])
  assert.equal(calls.length,2)
  chat.entries[0].text='revised'
  await observe([row])
  assert.equal(calls[2].body.chat.entries[0].text,'revised')
  chat.state='done'
  await observe([row])
  assert.equal(calls[3].body.chat.state,'done')
  await fs.writeFile(file,'second')
  await observe([row])
  assert.notEqual(calls[4].body.snapshot.id,calls[1].body.snapshot.id)
  await observe([row])
  assert.equal(calls.length,5)
})

test('only unacknowledged components retry on the next heartbeat',async t=>{
  let files=0,chats=0
  const {row,observe,chat}=await setup(t,{post:async(_,body)=>{
    if (body.snapshot && ++files===1) throw Error('unavailable')
    if (body.chat && ++chats===2) return {ok:false}
    return {ok:true}
  }})
  await observe([row])
  await observe([row])
  assert.deepEqual([files,chats],[2,1])
  chat.state='failed'
  await observe([row])
  await observe([row])
  await observe([row])
  assert.deepEqual([files,chats],[2,3])
})

test('foreign sessions and local cwd mismatches cannot send either component',async t=>{
  const {row,observe,calls,chat,dir}=await setup(t)
  for (const [key,value] of Object.entries({orcaSessionId:'different',pageId:'other',host:'another',offline:true,hidden:true,private:true})) {
    await observe([{...row,orcaSessionId:'not-this-session'}])
    const original=chat[key]
    chat[key]=value
    await observe([row])
    chat[key]=original
  }
  Object.defineProperty(chat,'cwd',{value:dir})
  await observe([row])
  assert.equal(calls.length,0)
})

test('offline transcript excludes credentials, internal rows, attachments and local metadata',async t=>{
  const {row,chat,calls,observe}=await setup(t)
  chat.cwd=row.workDir
  chat.entries[0].files=[{path:'fixture-private'}]
  chat.entries.push({role:'assistant',ordinal:2,channel:'analysis',text:'fixture-private'},
    {role:'user',ordinal:3,text:'password=fixture-private'},
    {role:'assistant',ordinal:4,hidden:true,text:'fixture-private'})
  await observe([row])
  assert.equal(calls.length,2)
  assert.equal(JSON.stringify(calls).includes('fixture-private'),false)
  assert.equal(JSON.stringify(calls).includes(row.workDir),false)
  assert.deepEqual(calls[0].body.chat.entries.slice(1),[{ordinal:2},{ordinal:3},{ordinal:4}])
})

test('Map grants and acknowledgement state are isolated by page and session',async t=>{
  const projects=new Map()
  const {row,observe,calls,workDir}=await setup(t,{projects,readChat:async({orcaSessionId})=>({orcaSessionId,entries:[]})})
  projects.set('demo',workDir)
  const b={...row,pageId:'other'}
  await observe([row,b])
  await observe([row,b])
  assert.deepEqual(calls.map(c=>c.body.pageId),['page','other','page','other'])
  await observe([row,{...b,orcaSessionId:'next'}])
  assert.deepEqual(calls.slice(4).map(c=>c.body.orcaSessionId),['next','next'])
})

test('heartbeats coalesce, and removal, revocation or shutdown cancel pending work',async t=>{
  for (const reason of ['remove','revoke','close']) {
    const start=Promise.withResolvers(),finish=Promise.withResolvers()
    let reads=0
    const {row,observe,calls,projects,close}=await setup(t,{readChat:async()=>{
      reads++
      start.resolve()
      return finish.promise
    }})
    const pending=observe([row])
    await start.promise
    for(let i=0;i<20;i++) observe([row])
    if (reason==='remove') observe([])
    if (reason==='revoke') delete projects.demo
    if (reason==='close') {close();observe([row])}
    finish.resolve({orcaSessionId:row.orcaSessionId,entries:[]})
    await pending
    assert.equal(calls.length,0)
    assert.equal(reads,1)
  }
})

test('a restored checkout needs the exact Worker layout and a regular readiness marker',async t=>{
  const {row,observe,dir,workDir,projects,calls,reads}=await setup(t)
  projects.demo=dir
  const parent=path.join(dir,'.mindflow-'+'a'.repeat(64))
  await fs.mkdir(parent)
  row.workDir=path.join(parent,'project')
  await fs.rename(workDir,row.workDir)
  await observe([row])
  const marker=path.join(parent,'ready')
  await fs.writeFile(marker,'incomplete')
  await observe([row])
  assert.equal(reads.length,0)
  await fs.writeFile(marker,'b'.repeat(64))
  await observe([row])
  assert.equal(calls.length,2)
})

test('tool progress keeps only normalized ordinal, kind, name and state',async t=>{
  const {row,observe,chat,calls}=await setup(t)
  chat.entries.push({ordinal:2,kind:'tool',name:'mcp__mindflow_browser__browser_click',state:'started',args:'private'},
    {ordinal:3,kind:'tool-call',name:'private',state:'private',text:'private'})
  await observe([row])
  assert.deepEqual(calls[0].body.chat.entries.slice(1),[
    {ordinal:2,kind:'tool',name:'browser_click',state:'running'},
    {ordinal:3,kind:'tool',name:'tool',state:'unknown'}
  ])
  chat.entries[1].state='completed'
  await observe([row])
  assert.equal(calls[2].body.chat.entries[1].state,'completed')
})
