import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {cleanNodeOutputs,parentMaterials} from '../mindflow-hub/context.mjs'
import {planTree,workflows} from '../mindflow-hub/workflows.mjs'

const flush=()=>new Promise(resolve=>setImmediate(resolve))
const step=(id,deps=[],extra={})=>({id,title:id,kind:'plan',host:'mac',model:'codex::test',dir:'/demo',
  deps:deps.map(id=>({id})),...extra})

async function fixture(t,steps,opts={},readChat) {
  const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'branches-'))
  t.after(()=>fs.rmSync(dataDir,{recursive:true,force:true}))
  const page={id:'p',nodes:[]}
  const worker={models:[{value:'codex::test'}],projects:[{workDir:'/demo'},{workDir:'/demo/'}],agents:[]}
  const jobs=[]
  let online=true
  const init=()=>workflows({dataDir,pages:()=>[page],worker:()=>online?worker:null,changed(){},
    write:(f,data)=>fs.writeFileSync(f,JSON.stringify(data)),
    onPlanSync:planTree(fn=>fn({pages:[page]}),new Set()),
    dispatch:async(host,type,{node})=>{
      if(type==='readChat') return readChat()
      assert.equal(type,'runNode')
      const sid=node.orcaSessionId || 'sid'+jobs.length
      let agent=worker.agents.find(a=>a.orcaSessionId===sid)
      if (!agent) worker.agents.push(agent={orcaSessionId:sid})
      agent.state='working'
      jobs.push({...node,sid,agent})
      return {orcaSessionId:sid}
    }})
  let app=init()
  const {id}=await app.action({op:'save',pageId:'p',plan:{title:'协作',goal:'检查',mode:'auto',steps,...opts}})
  const read=()=>app.action({op:'get',id})
  const act=async(op,stepId,note)=>{await app.action({op,id,stepId,note,rev:(await read()).rev});await flush()}
  const tick=async()=>{app.tick();await flush()}
  async function finish(index,text,verdict='PASS') {
    const {agent,prompt}=jobs[index]
    agent.state='done'
    agent.lastAssistantMessage=text+'\n'+prompt.match(/MF_[a-f0-9]+/)[0]+' '+verdict
    await tick()
  }
  await act('start')
  return {read,act,tick,finish,jobs,page,worker,online:value=>{online=value},list:()=>app.list(),restart:()=>{app=init()}}
}

test('failed parent blocks all but not an eligible any, retry cannot replay the winner',async t=>{
  const q=await fixture(t,[step('a'),step('b'),step('any',['a','b'],{waitFor:'any'}),step('all',['a','b'])],{parallel:1})
  await q.finish(0,'bad-output','FAIL')
  assert.deepEqual(q.jobs.map(j=>j.id),['a','b'])
  await q.finish(1,'winner-output')
  assert.equal(q.jobs[2].id,'any')
  assert.doesNotMatch(q.jobs[2].prompt,/bad-output/)
  await q.finish(2,'joined-output')
  q.restart()
  await q.tick()
  assert.equal(q.jobs.length,3)
  await q.act('retry','a','fix')
  await q.finish(3,'fixed-output')
  assert.equal(q.jobs[4].id,'all')
  assert.match(q.jobs[4].prompt,/fixed-output/)
  assert.match(q.jobs[4].prompt,/winner-output/)
  assert.doesNotMatch(q.jobs[4].prompt,/bad-output/)
  await q.finish(4,'final-output')
  assert.equal((await q.read()).state,'done')
  assert.equal(q.jobs.length,5)
})

test('late upstream cannot replace a completed any handoff on the canvas',async t=>{
  const q=await fixture(t,[step('slow'),step('fast'),step('join',['slow','fast'],{waitFor:'any'})])
  await q.finish(1,'winner')
  await q.finish(2,'delivery')
  await q.finish(0,'late')
  assert.equal(q.list()[0].summary,'delivery')
  assert.equal(q.page.nodes[0].outputs[0].summary,'delivery')
  assert.equal(q.page.nodes[0].lastAssistantMessage,'delivery')
})

test('retry removes obsolete results, preserves history and unrelated attachments',async t=>{
  const q=await fixture(t,[step('source'),step('review',['source'],{kind:'review'})])
  await q.finish(0,'input')
  const child=q.page.nodes.find(n=>n.planStepId==='review')
  child.outputs.push({id:'user',summary:'keep'})
  await q.finish(1,'rejected','FAIL')
  await q.act('retry','review')
  const s=(await q.read()).steps[1]
  assert.equal(s.attempts[0].result,'rejected')
  assert.ok(!s.result && !s.verdict && !s.ended)
  assert.deepEqual(child.outputs.map(o=>o.id),['user'])
  assert.ok(!child.lastAssistantMessage)
  assert.notEqual(child.orcaSessionId,q.jobs[1].sid)
  await q.finish(2,'approved')
  assert.equal(child.outputs.at(-1).summary,'approved')
})

test('repair invalidates old branch output and waits for the chosen upstream again',async t=>{
  const q=await fixture(t,[step('winner'),step('other'),step('merge',['winner','other'],{waitFor:'any'}),
    step('check',['merge'],{kind:'review',repair:'winner'})])
  await q.finish(0,'version-one')
  await q.finish(1,'not-chosen')
  await q.finish(2,'draft')
  await q.finish(3,'fix','FAIL')
  assert.equal(q.jobs.length,5)
  const child=q.page.nodes.find(n=>n.planStepId==='merge')
  assert.equal(child.outputs.length,0)
  assert.equal(child.planStepState,'pending')
  await q.finish(4,'version-two')
  assert.match(q.jobs[5].prompt,/version-two/)
  assert.doesNotMatch(q.jobs[5].prompt,/not-chosen|version-one/)
})

test('equivalent directories cannot run a writer and reader concurrently',async t=>{
  const q=await fixture(t,[step('write',[],{kind:'work'}),step('read',[],{dir:'/demo/'})])
  assert.equal(q.jobs.length,1)
  await q.finish(0,'ok')
  assert.equal(q.jobs.length,2)
})

test('human retries do not need extra model budget and still require approval',async t=>{
  const q=await fixture(t,[step('source'),step('gate',['source'],{kind:'human'})],{budget:1})
  await q.finish(0,'input')
  await q.act('reject','gate','no')
  await q.act('retry','gate')
  assert.equal((await q.read()).steps[1].state,'approval')
  await q.act('approve','gate','yes')
  assert.equal((await q.read()).state,'done')
  assert.equal(q.jobs.length,1)
})

test('timeout reserves the writer directory and rejects retry while its session is busy',async t=>{
  let now=100000
  t.mock.method(Date,'now',()=>now)
  const q=await fixture(t,[step('write',[],{kind:'work'}),step('reader'),step('independent',[],{kind:'human'})],{timeout:1})
  now+=61000
  await q.tick()
  assert.equal((await q.read()).steps[0].state,'failed')
  await assert.rejects(q.act('retry','write'),/仍在执行/)
  await q.act('approve','independent')
  assert.equal(q.jobs.length,1)
  q.jobs[0].agent.state='done'
  await q.act('override','write','verified')
  assert.equal(q.jobs[1].id,'reader')
})

test('retry after rejection cannot silently approve a manual join',async t=>{
  const q=await fixture(t,[step('a'),step('b'),step('join',['a','b'],{waitFor:'manual'})])
  await q.finish(0,'a')
  await q.finish(1,'b')
  await q.act('reject','join','needs review')
  await q.act('retry','join')
  assert.equal(q.jobs.length,2)
  assert.equal((await q.read()).steps[2].state,'approval')
  await q.act('approve','join')
  assert.equal(q.jobs.length,3)
})

test('simultaneous receipts keep settlement order across pause and restart',async t=>{
  t.mock.method(Date,'now',()=>100000)
  const q=await fixture(t,[step('a'),step('b'),step('join',['a','b'],{waitFor:'any',confirm:true})])
  await q.act('pause')
  await q.finish(1,'picked')
  await q.finish(0,'unused')
  q.restart()
  await q.act('resume')
  await q.act('approve','join')
  assert.match(q.jobs[2].prompt,/picked/)
  assert.doesNotMatch(q.jobs[2].prompt,/unused/)
})

test('a stale chat lookup cannot fail a newer supplement in the same session',async t=>{
  let now=100000
  t.mock.method(Date,'now',()=>now)
  const pending=Promise.withResolvers()
  const q=await fixture(t,[step('a'),step('next',['a'])],{},()=>pending.promise)
  now+=6000
  q.jobs[0].agent.state='done'
  await q.tick()
  await q.act('steer','a','updated')
  pending.resolve({state:'failed',lastError:'obsolete'})
  await flush()
  assert.equal((await q.read()).steps[0].state,'running')
  await q.finish(1,'current')
  assert.equal(q.jobs.length,3)
  assert.match(q.jobs[2].prompt,/current/)
})

test('quick handoff preserves shared summaries, distinct paths and path-only outputs',()=>{
  const source={id:'source',title:'父任务',orcaSessionId:'existing',outputs:[
    {title:'甲',summary:'共同结果',filePath:'/demo/a'},
    {title:'乙',summary:'共同结果',filePath:'/demo/b'},
    {title:'丙',filePath:'/demo/c'}]}
  const page={id:'p',nodes:[source]}
  const sync=planTree(fn=>fn({pages:[page]}),new Set())
  const p={id:'job',pageId:'p',source:'source',goal:'check',steps:[step('start',[],{materials:[]})]}
  sync(p,{creating:true,quick:true})
  const body=p.steps[0].materials.map(i=>i.body).join('\n')
  assert.equal(body.split('共同结果').length,2)
  for (const file of source.outputs) assert.ok(body.includes(file.filePath))
  assert.equal(source.orcaSessionId,'existing')
})

for (const notSent of [true,false,undefined]) test('paused writer only releases its directory with explicit non-delivery: '+notSent,async t=>{
  const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'plan-unclaimed-'))
  t.after(()=>fs.rmSync(dataDir,{recursive:true,force:true}))
  const pending=Promise.withResolvers()
  const calls=[]
  const init=()=>workflows({dataDir,pages:()=>[{id:'p'}],changed(){},
    write:(f,data)=>fs.writeFileSync(f,JSON.stringify(data)),
    worker:()=>({directEngines:{codex:true},agents:[]}),
    dispatch:async(host,type,payload)=>{
      calls.push(payload.planId)
      if (calls.length===1) return pending.promise
      return {orcaSessionId:'11111111-1111-8111-a111-111111111111'}
    }})
  let app=init()
  async function start() {
    const steps=[step('s1',[],{kind:'task',runtime:'direct',model:'codex::default'})]
    const {id,rev}=await app.action({op:'save',pageId:'p',plan:{title:'test',goal:'test',mode:'auto',steps}})
    return app.action({op:'start',id,rev})
  }
  const first=await start()
  await app.action({op:'pause',id:first.id,rev:first.rev})
  pending.reject(Object.assign(Error('dispatch stopped'),{notSent}))
  await flush()
  app=init()
  const saved=await app.action({op:'get',id:first.id})
  assert.equal(saved.state,'paused')
  assert.equal(saved.steps[0].state,'failed')
  assert.equal(!!saved.steps[0].unconfirmed,notSent!==true)
  const second=await start()
  await flush()
  app.tick()
  assert.deepEqual(calls,notSent===true?[first.id,second.id]:[first.id])
  const resumed=await app.action({op:'resume',id:first.id,rev:saved.rev})
  const action=op=>app.action({op,id:first.id,rev:resumed.rev,stepId:'s1',note:'checked'})
  if (notSent===true) {
    const retried=await action('retry')
    assert.equal(retried.steps[0].state,'pending')
  } else {
    await assert.rejects(action('retry'),/尚未确认原会话/)
    await assert.rejects(action('override'),/尚未确认原会话/)
  }
})

test('manual completion cannot release a busy writer to a second writer after timeout',async t=>{
  let now=100000
  t.mock.method(Date,'now',()=>now)
  const q=await fixture(t,[step('a',[],{kind:'work'}),step('b',[],{kind:'work'})],{timeout:1})
  assert.deepEqual(q.jobs.map(j=>j.id),['a'])
  await assert.rejects(q.act('override','a','premature'),/原会话仍在执行/)
  now+=61000
  await q.tick()
  q.restart()
  const timedOut=await q.read()
  assert.equal(timedOut.steps[0].state,'failed')
  assert.equal(timedOut.steps[0].unconfirmed,true)
  for (const state of ['working','waiting','blocked']) {
    q.jobs[0].agent.state=state
    await assert.rejects(q.act('override','a','premature'),/原会话仍在执行/)
    await q.tick()
    assert.deepEqual(await q.read(),timedOut)
    assert.deepEqual(q.jobs.map(j=>j.id),['a'])
  }
  q.jobs[0].agent.state='interrupted'
  await q.act('override','a','checked after stop')
  await q.tick()
  assert.deepEqual(q.jobs.map(j=>j.id),['a','b'])
})

for (const op of ['retry','override']) test(op+' requires the timed-out session to be confirmed terminal',async t=>{
  let now=100000
  t.mock.method(Date,'now',()=>now)
  const q=await fixture(t,[step('a',[],{kind:'task'}),step('b',[],{kind:'work'})],{timeout:1})
  const sid=q.jobs[0].sid
  q.worker.agents=[]
  now+=61000
  await q.tick()
  q.restart()
  const saved=await q.read()
  assert.equal(saved.steps[0].unconfirmed,true)
  for (const agents of [[],[{orcaSessionId:'other',state:'done'}],[{orcaSessionId:sid,state:'unknown'}],
    [{orcaSessionId:sid,state:'done'},{orcaSessionId:sid,state:'working'}]]) {
    q.worker.agents=agents
    await assert.rejects(q.act(op,'a','verify'),/原会话/)
    await q.tick()
    assert.deepEqual(await q.read(),saved)
    assert.equal(q.jobs.length,1)
  }
  q.worker.agents=[{orcaSessionId:sid,state:'interrupted'}]
  q.online(false)
  await assert.rejects(q.act(op,'a','verify'),/原会话/)
  assert.deepEqual(await q.read(),saved)
  q.online(true)
  await q.act(op,'a','verified')
  await q.tick()
  assert.deepEqual(q.jobs.map(j=>j.id),['a',op==='retry'?'a':'b'])
})

test('an observed interruption remains retryable when the session later leaves the heartbeat',async t=>{
  const q=await fixture(t,[step('a',[],{kind:'task'})])
  q.jobs[0].agent.state='interrupted'
  await q.tick()
  q.worker.agents=[]
  q.restart()
  await q.act('retry','a')
  assert.equal(q.jobs.length,2)
})

test('quick handoff and explicit parent materials preserve distinct same-title web references',()=>{
  const urls=['https://example.org/a?item=1','https://example.org/b#part','https://example.org/c']
  const source={id:'source',title:'父任务',orcaSessionId:'original',outputs:[
    {title:'资料',url:urls[0]},{title:'资料',url:urls[1]},
    {title:'附件',filePath:'/demo/a',url:urls[2],summary:'成果'},
    {title:'不安全',url:'https://user:password@example.org/'}]}
  const page={id:'p',nodes:[source]}
  const sync=planTree(fn=>fn({pages:[page]}),new Set(),n=>cleanNodeOutputs(n.outputs))
  const p={id:'plan',pageId:'p',source:'source',goal:'review',steps:[step('start',[],{materials:[]})]}
  sync(p,{creating:true,quick:true})
  const child=page.nodes[1]
  assert.deepEqual(child.inputs.map(i=>i.url).filter(Boolean),urls)
  for (const body of [p.steps[0].materials.map(i=>i.body).join('\n'),parentMaterials(page,child).map(i=>i.content).join('\n')]) {
    for (const ref of [...urls,'/demo/a']) assert.equal(body.split(ref).length,2)
    assert.doesNotMatch(body,/password/)
  }
})
