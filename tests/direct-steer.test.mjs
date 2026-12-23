import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {directSend,directAgents,directHistory,directAnswer,directStop} from '../mindflow-hub/direct-runtime.mjs'
import {wireJob,workerJob,runDirect,stopDirect} from '../mindflow-hub/direct-worker.mjs'
import {png,gif,webp,jpeg} from './photo-fixture.mjs'
import {readChatImageDataUrl} from '../mindflow-hub/images.mjs'
import {hubAccess} from '../mindflow-hub/hub-access.mjs'

const fake=String.raw`
const fs=require('node:fs')
const threadId='private-thread',turnId='private-turn'
const send=x=>console.log(JSON.stringify(x))
const done=()=>send({method:'turn/completed',params:{threadId,turn:{id:turnId,status:'completed'}}})
require('readline').createInterface({input:process.stdin}).on('line',line=>{
  const {id,method,params}=JSON.parse(line)
  if (!method || method==='initialized') return
  const reply=result=>send({id,result})
  if (method==='initialize') return reply({})
  fs.appendFileSync('trace',JSON.stringify({method,pid:process.pid,params:method==='turn/steer'?params:undefined})+'\n')
  if (method==='thread/start'||method==='thread/resume') return reply({thread:{id:threadId}})
  if (method==='turn/start') return reply({turn:{id:turnId,status:'inProgress'}})
  if (method==='turn/interrupt') return reply({})
  if (method!=='turn/steer') process.exit(8)
  const text=params.input[0].text.split('\n')[0]
  if (text==='old') return send({id,error:{code:-32601,message:'not supported'}})
  if (text==='bad') return reply({turnId:'different'})
  if (text==='race') { done(); return setTimeout(()=>reply({turnId}),30) }
  if (text==='slow') return setTimeout(()=>reply({turnId}),80)
  reply({turnId})
  if (text==='ask') send({id:99,method:'item/tool/requestUserInput',params:{threadId,turnId,
    questions:[{id:'q',question:'Choose',options:[{label:'Blue'},{label:'Red'}]}]}})
  if (text==='finish') done()
})
`
async function until(read,attempts=300){
  for(let n=0;n<attempts;n++){const value=await read();if(value) return value;await delay(10)}
  assert.fail('missing fixture state')
}
async function fixture(t,full=false,accessLimit) {
  const cwd=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'mf-steer-')))
  const restore=[]
  let sid
  t.after(async()=>{
    try {
      if (sid) {
        await directStop(sid)
        await until(async()=>['done','failed','interrupted'].includes((await directHistory(sid)).state))
      }
    } finally {
      for (const fn of restore) fn()
      fs.rmSync(cwd,{force:true,recursive:true})
    }
  })
  for(const [key,value] of Object.entries({HOME:cwd,PATH:cwd,MINDFLOW_TEST_CODEX:'1',CODEX_BIN:path.join(cwd,'codex')})){
    const prior=process.env[key]
    process.env[key]=value
    restore.push(()=>{if(prior===undefined) delete process.env[key];else process.env[key]=prior})
  }
  fs.writeFileSync(process.env.CODEX_BIN,'#!'+process.execPath+'\n'+fake,{mode:0o700})
  const policy=path.join(cwd,'.mindflow-access-v1')
  if (full) {
    fs.mkdirSync(policy,{mode:0o700})
    fs.writeFileSync(path.join(policy,'mode.json'),'{"version":1,"mode":"full"}\n',{mode:0o600})
  }
  const node={id:'task',agent:'codex',runtime:'direct'}
  const start=sid=>directSend({node,cwd,sid,prompt:'first',accessLimit})
  sid=(await start()).orcaSessionId
  const agent=()=>directAgents().find(a=>a.orcaSessionId===sid)
  const history=()=>directHistory(sid,undefined,cwd)
  const marker=()=>agent()?.steerTurnId
  const trace=()=>fs.readFileSync(path.join(cwd,'trace'),'utf8').trim().split('\n').map(s=>JSON.parse(s))
  // Allow a cold fake CLI launch without extending any in-turn checks.
  const turn=await until(marker,1500)
  const send=(text,patch={},id=text)=>{
    const payload={node:{...node,orcaSessionId:sid,prompt:text},expectedSessionId:sid,steer:true,
      expectedTurnId:turn,requestId:id,...patch}
    return runDirect(payload,{signal:t.signal,workerId:'test',vaultDir:cwd})
  }
  return {cwd,sid,turn,send,agent,history,marker,trace,policy,resume:()=>start(sid)}
}

test('one native turn accepts new and selected queue text, with one receipt per request',async t=>{
  const {sid,turn,send,history,marker,trace,resume}=await fixture(t)
  assert.match(turn,/^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/)
  assert.notEqual(turn,'private-turn')
  assert.equal((await history()).steerTurnId,undefined)
  const payload={node:{id:'task',agent:'codex',runtime:'direct',orcaSessionId:sid,prompt:'now'},
    expectedTurnId:turn,steer:true,requestId:'new'}
  const job=wireJob({type:'runNode',payload},{directEngines:{codex:true}})
  assert.equal(job.type,'direct:steer')
  assert.equal(workerJob(job),'runNode')
  assert.throws(()=>workerJob({...job,type:'direct:runNode'}))
  assert.throws(()=>workerJob({...job,payload:{...payload,expectedTurnId:undefined}}))
  for(const patch of [{accessLimit:'full'},{accessLimit:null},{requestId:undefined},{requestId:' '}]) {
    const invalid={...payload,...patch}
    assert.throws(()=>workerJob({...job,payload:invalid}),{notSent:true})
    await assert.rejects(runDirect(invalid,{jobId:'not-a-request-id',signal:t.signal}),{notSent:true})
  }
  for(const patch of [{steer:false},{expectedSessionId:'other'},{expectedTurnId:'old'},{expectedTurnId:undefined},{modelChanged:true},
    {forceNewLaunch:true},{answerQuestion:true},{files:[{}]},{images:[{}]},{backgroundBrowser:true},
    {node:{...payload.node,agent:'antigravity'}},{node:{...payload.node,id:'other'}}])
    await assert.rejects(send('invalid',patch),{notSent:true})
  await assert.rejects(send('/goal pause'),{notSent:true})
  assert.deepEqual(await send('now'),{workerId:'test',orcaSessionId:sid,delivery:'confirmed',mode:'steered'})
  await send('now')
  await assert.rejects(send('changed',{},'now'),{notSent:true})
  const pending=send('slow',{},'q_select')
  await until(()=>!marker())
  await assert.rejects(send('parallel'),{notSent:true})
  await pending
  await send('race')
  await until(()=>agentDone(history))
  assert.equal(marker(),undefined)
  assert.deepEqual((await history()).entries.filter(e=>e.role==='user').map(e=>e.text),['first','now','slow','race'])
  const rows=trace()
  assert.deepEqual(rows.map(e=>e.method),['thread/start','turn/start','turn/steer','turn/steer','turn/steer'])
  assert.equal(new Set(rows.map(e=>e.pid)).size,1)
  for (const [index,{params}] of rows.slice(2).entries()) assert.deepEqual(params,{
    threadId:'private-thread',expectedTurnId:'private-turn',input:[{type:'text',text:['now','slow','race'][index],text_elements:[]}]})
  await resume()
  const next=await until(marker,1500)
  assert.notEqual(next,turn)
  await assert.rejects(send('stale'),{notSent:true})
  await send('finish',{expectedTurnId:next})
  await until(()=>agentDone(history))
})
async function agentDone(history){return (await history()).state==='done'}

test('a late stop cannot abort a successor on the same SID, even after pickup',async t=>{
  const {sid,agent,send,resume,marker,history,cwd,trace}=await fixture(t)
  const first=agent().stopTurnId
  assert.match(first,/^[a-f0-9]{64}$/)
  const job=wireJob({type:'stopNode',payload:{orcaSessionId:sid,expectedStopTurnId:first,
    stopSource:'keyboard'}},{directEngines:{codex:true}})
  assert.equal(job.type,'direct:stopTurn')
  assert.equal(workerJob(job),'stopNode')
  assert.throws(()=>workerJob({...job,payload:{orcaSessionId:sid}}))
  await send('finish')
  await until(()=>agentDone(history))
  await resume()
  const turn=await until(marker,1500)
  const current=agent().stopTurnId
  assert.notEqual(first,current)
  const registry={abort:()=>assert.fail('broad abort')}
  await assert.rejects(stopDirect(registry,job.payload),/轮次/)
  assert.equal(marker(),turn)
  assert.equal(trace().filter(e=>e.method==='turn/interrupt').length,0)
  await send('ask',{expectedTurnId:turn})
  await until(async()=>(await history()).pendingQuestion)
  assert.equal(agent().stopTurnId,current)
  const record=()=>JSON.parse(fs.readFileSync(path.join(cwd,'.mindflow-direct-v1',sid+'.json')))
  assert.equal(record().lastStop,undefined)
  const before=Date.now()
  await stopDirect(registry,{...job.payload,expectedStopTurnId:current})
  await until(async()=>(await history()).state==='interrupted')
  const audit=record().lastStop
  assert.deepEqual(audit,{source:'keyboard',at:audit.at})
  assert.ok(audit.at>=before && audit.at<=Date.now())
  assert.equal(trace().filter(e=>e.method==='turn/interrupt').length,1)
  assert.equal(agent().stopTurnId,undefined)
})

test('pending input and stop close the steer window without answering or launching',async t=>{
  const {sid,send,marker,history,trace}=await fixture(t)
  await send('ask')
  const q=await until(async()=>(await history()).pendingQuestion)
  assert.equal(marker(),undefined)
  await assert.rejects(send('not an answer'),{notSent:true})
  assert.equal((await history()).pendingQuestion.id,q.id)
  await directAnswer(sid,q.id,'Blue')
  await until(marker)
  await directStop(sid)
  await assert.rejects(send('late'),{notSent:true})
  assert.equal(marker(),undefined)
  assert.equal(trace().filter(e=>e.method==='turn/steer').length,1)
})

for(const value of ['old','bad']) test('unsupported or mismatched steer never replays / '+value,async t=>{
  const {send,marker,history,trace}=await fixture(t)
  await assert.rejects(send(value),err=>value==='old'?err.notSent===true:!err.notSent)
  assert.equal(marker(),undefined)
  await assert.rejects(send(value))
  assert.equal((await history()).state,'working')
  assert.deepEqual((await history()).entries.map(e=>e.text),['first'])
  assert.deepEqual(trace().map(e=>e.method),['thread/start','turn/start','turn/steer'])
})

test('a full-access turn cannot receive newly restricted input',async t=>{
  const {send,marker,trace,policy}=await fixture(t,true)
  await assert.rejects(send('limited',{accessLimit:'default'}),{notSent:true})
  fs.unlinkSync(path.join(policy,'mode.json'))
  assert.equal(marker(),undefined)
  await assert.rejects(send('revoked'),{notSent:true})
  assert.equal(trace().length,2)
})

for (const initial of ['default','full']) test('a ceiling added at claim preserves direct:steer on a '+initial+' turn',async t=>{
  const {cwd,sid,turn,history,trace}=await fixture(t,true,initial==='default'?'default':undefined)
  const target={id:'test',accessMode:'full',directEngines:{codex:true}}
  const access=hubAccess({dataDir:cwd,fresh:()=>true})
  const payload={steer:true,expectedTurnId:turn,requestId:'selected-item',
    node:{id:'task',orcaSessionId:sid,agent:'codex',runtime:'direct',prompt:'selected text'}}
  const job=wireJob({type:'runNode',payload},target)
  access.restrict(job,target,false)
  assert.equal(job.payload.accessLimit,undefined)
  access.restrict(job,target,true)
  access.restrict(job,target,false)
  const wire=JSON.parse(JSON.stringify(job))
  assert.equal(wire.type,'direct:steer')
  assert.equal(wire.payload.accessLimit,'default')
  assert.equal(workerJob(wire),'runNode')
  const send=()=>runDirect(wire.payload,{workerId:target.id,signal:t.signal})
  if (initial==='full') {
    await assert.rejects(send(),{notSent:true})
    assert.equal(trace().length,2)
    assert.deepEqual((await history()).entries.map(x=>x.text),['first'])
  } else {
    const receipt=await send()
    assert.deepEqual(receipt,{workerId:'test',orcaSessionId:sid,mode:'steered',delivery:'confirmed'})
    assert.deepEqual(await send(),receipt)
    assert.deepEqual(trace().map(x=>x.method),['thread/start','turn/start','turn/steer'])
    assert.equal((await history()).entries.at(-1).text,'selected text')
  }
})

test('duplicate requests share an in-flight receipt and do not claim the original was unsent',async t=>{
  const {send,trace,history}=await fixture(t)
  const replies=await Promise.all([send('slow'),send('slow')])
  assert.deepEqual(replies[0],replies[1])
  assert.equal(replies[0].delivery,'confirmed')
  assert.equal(trace().filter(row=>row.method==='turn/steer').length,1)
  assert.equal((await history()).entries.filter(e=>e.text==='slow').length,1)
})

test('an ambiguous steer receipt remains unknown on duplicate submission',async t=>{
  const {send,trace}=await fixture(t)
  for(let i=0;i<2;i++) await assert.rejects(send('bad'),e=>!e.notSent)
  assert.equal(trace().filter(row=>row.method==='turn/steer').length,1)
})

for (const [name,patch] of [
  ['PC images',{images:[png,gif]}],
  ['PC image files',{files:[png,gif]}],
  ['mixed PC image fields',{images:[png],files:[gif]}]
]) test(name+' reach the active Codex turn and its history in order exactly once',async t=>{
  const {cwd,sid,turn,trace,history,send}=await fixture(t)
  const payload={node:{id:'task',agent:'codex',runtime:'direct',orcaSessionId:sid,prompt:'slow'},
    expectedTurnId:turn,steer:true,requestId:'q_images',...patch}
  const job=wireJob({type:'runNode',payload},{directEngines:{codex:true}})
  assert.equal(job.type,'direct:steer')
  assert.equal(workerJob(JSON.parse(JSON.stringify(job))),'runNode')
  const submit=body=>send('slow',body,'q_images')
  const [a,b]=await Promise.all([submit(patch),submit(structuredClone(patch))])
  assert.equal(a.delivery,'confirmed')
  assert.deepEqual(a,b)
  assert.deepEqual(await submit(patch),a)
  for (const images of [[],[gif,png],[png,{...webp,name:gif.name}]])
    await assert.rejects(submit({images}),{notSent:true})
  const calls=trace()
  assert.deepEqual(calls.map(r=>r.method),['thread/start','turn/start','turn/steer'])
  const {input,threadId,expectedTurnId}=calls[2].params
  assert.equal(threadId,'private-thread')
  assert.equal(expectedTurnId,'private-turn')
  assert.deepEqual(input.map(i=>i.type),['text','localImage','localImage'])
  assert.match(input[0].text,/^slow\n\n【附图】/)
  const entries=(await history()).entries.filter(e=>e.steer)
  assert.equal(entries.length,1)
  assert.deepEqual(entries[0].images,input.slice(1).map(({path})=>({path})))
  assert.equal(fs.readdirSync(path.join(cwd,'attachments')).length,2)
  for (const [i,picture] of [png,gif].entries()) {
    const file=input[i+1].path
    assert.equal(path.dirname(file),path.join(cwd,'attachments'))
    assert.equal((await readChatImageDataUrl(file,{vaultDir:cwd,orcaSessionId:sid})).dataUrl,picture.dataUrl)
    const other='11111111-1111-8111-8111-111111111111'
    await assert.rejects(readChatImageDataUrl(file,{vaultDir:cwd,orcaSessionId:other}))
  }
})

test('invalid, stale and untrusted steer attachments fail before storage or provider dispatch',async t=>{
  const {cwd,send,trace,history}=await fixture(t)
  const document={name:'test.txt',mimeType:'text/plain',dataUrl:'data:text/plain;base64,QQ=='}
  const bad={...png,dataUrl:'data:image/png;base64,WA=='}
  for (const patch of [{files:[{...document,dataUrl:'data:text/plain;base64,QQ==!'}]},
    {images:[png],files:[{...document,localPath:'/fixture'}]},{images:[png,bad]},{images:[png],files:[bad]},{images:null},{files:{}},
    {images:[png],files:[{localPath:path.join(cwd,'trace')}]},{files:[{...png,localPath:'/fixture'}]},
    {images:[{...png,path:'/fixture'}]},{images:Array(10).fill(png),files:[gif]},
    {images:[jpeg(4*1024*1024)],files:[jpeg(4*1024*1024+1)]},
    {images:[png],expectedTurnId:'expired'},{images:[png],answerQuestion:true}])
    await assert.rejects(send('invalid',patch),{notSent:true})
  assert.equal(fs.existsSync(path.join(cwd,'attachments')),false)
  assert.deepEqual(trace().map(e=>e.method),['thread/start','turn/start'])
  assert.equal((await history()).entries.length,1)
  await send('ask')
  await until(async()=>!!(await history()).pendingQuestion)
  await assert.rejects(send('blocked',{images:[png,gif]}),{notSent:true})
  assert.equal(fs.existsSync(path.join(cwd,'attachments')),false)
})

test('a mismatched image steer receipt cannot authorize history or replay the upload',async t=>{
  const {cwd,send,trace,history}=await fixture(t)
  for (let i=0;i<2;i++) await assert.rejects(send('bad',{images:[png]}),/未确认/)
  assert.equal(trace().filter(e=>e.method==='turn/steer').length,1)
  assert.ok(!(await history()).entries.some(e=>e.images))
  assert.equal(fs.readdirSync(path.join(cwd,'attachments')).length,1)
})

test('steer deduplication binds bytes and file order, never random storage names',async t=>{
  const {send,trace,cwd}=await fixture(t)
  const submit=files=>send('inspect',{files},'q_order')
  const images=[jpeg(16),jpeg(17)]
  const files=[images[0],gif,images[1]]
  const result=await submit(files)
  assert.deepEqual(await submit(structuredClone(files)),result)
  for (const other of [[images[0],images[1],gif],[images[1],gif,images[0]],
      [images[0],gif,jpeg(18)]])
    await assert.rejects(submit(other),{notSent:true})
  assert.equal(trace().filter(e=>e.method==='turn/steer').length,1)
  assert.equal(fs.readdirSync(path.join(cwd,'attachments')).length,3)
})

for (const mixed of [false,true]) test('uploaded documents retain order, history and identity / '+(mixed?'with pictures':'files only'),async t=>{
  const {cwd,send,trace,history}=await fixture(t)
  const file=value=>({name:'same.txt',mimeType:'text/plain',dataUrl:'data:text/plain;base64,'+Buffer.from(value).toString('base64')})
  const files=[file('first'),file('second')]
  const images=mixed?[png,gif]:[]
  const submit=parts=>send('inspect',{images,files:parts},'q_documents')
  const receipt=await submit(files)
  assert.equal(receipt.delivery,'confirmed')
  assert.deepEqual(await submit(structuredClone(files)),receipt)
  for (const changed of [[files[1],files[0]],[files[0],file('changed')],[files[0]]])
    await assert.rejects(submit(changed),{notSent:true})
  const calls=trace().filter(row=>row.method==='turn/steer')
  assert.equal(calls.length,1)
  const {input}=calls[0].params
  assert.deepEqual(input.map(row=>row.type),['text',...images.map(()=>'localImage')])
  const prompt=input[0].text
  assert.ok(prompt.startsWith('inspect\n'))
  const paths=[...prompt.matchAll(/^- \[附件 (\d+): same\.txt\] (.+)$/gm)]
  assert.deepEqual(paths.map(m=>m[1]),['1','2'])
  assert.deepEqual(paths.map(m=>{
    assert.equal(path.dirname(m[2]),path.join(cwd,'attachments'))
    return fs.readFileSync(m[2],'utf8')
  }),['first','second'])
  const rows=(await history()).entries.filter(e=>e.steer)
  assert.equal(rows.length,1)
  assert.equal(rows[0].text,prompt)
  assert.deepEqual(rows[0].images || [],input.slice(1).map(({path})=>({path})))
  assert.equal(fs.readdirSync(path.join(cwd,'attachments')).length,2+images.length)
})
