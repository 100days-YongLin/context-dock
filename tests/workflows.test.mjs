import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {workflows} from '../mindflow-hub/workflows.mjs'
import {definition,parseReceipt} from '../mindflow-hub/plan-graph.mjs'

const wait=()=>new Promise(resolve=>setImmediate(resolve))
const node=(id,kind='plan',deps=[],more={})=>({id,kind,title:id,host:'mac',model:'codex::test',dir:'/project',deps:deps.map(id=>({id})),...more})
async function setup(t,steps,options={},op='save') {
  const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'flow-qa-'))
  t.after(()=>fs.rmSync(dataDir,{recursive:true,force:true}))
  const w={agents:[],projects:[{workDir:'/project'}],models:[{value:'codex::test'}]}
  const jobs=[]
  let online=true
  const init=()=>workflows({dataDir,worker:id=>online&&id==='mac'?w:null,pages:()=>[{id:'p'}],
    write:(f,d)=>fs.writeFileSync(f,JSON.stringify(d)),changed:()=>{},
    dispatch:async(host,type,payload)=>{
      assert.equal(host,'mac')
      assert.equal(type,'runNode')
      const n=payload.node
      const sid=n.orcaSessionId || 'sid'+jobs.length
      jobs.push({...n,sid})
      if(!n.orcaSessionId) w.agents.push({orcaSessionId:sid,state:'working'})
      return {orcaSessionId:sid}
    }})
  let app=init()
  const p=await app.action({op,pageId:'p',plan:{title:'test',mode:'auto',goal:'QA',steps,...options}})
  const read=()=>app.action({op:'get',id:p.id})
  const act=async(op,stepId,note)=>app.action({op,stepId,note,id:p.id,rev:(await read()).rev})
  const tick=async()=>{await wait();app.tick();await wait()}
  const finish=async(i,decision='PASS',text='ok')=>{
    const job=jobs[i]
    const a=w.agents.find(x=>x.orcaSessionId===job.sid)
    a.state='done';a.lastAssistantMessage=text+'\n'+job.prompt.match(/MF_[a-f0-9]+/)[0]+' '+decision
    await tick()
  }
  return {p,jobs,w,tick,read,act,finish,restart:()=>{app=init()},online:value=>{online=value},raw:input=>app.action(input)}
}

test('cycles, forged runtime fields, invalid repair edges and unrelated receipts',()=>{
  const safe=definition({title:'x',goal:'goal',steps:[node('x','work',[],{sid:'foreign',approved:true})]})
  assert(!safe.steps[0].sid && !safe.steps[0].approved)
  assert.throws(()=>definition({...safe,steps:[node('x','work',['y']),node('y','plan',['x'])]}))
  assert.throws(()=>definition({...safe,steps:[node('x'),node('y','review',[],{repair:'x'})]}))
  assert.equal(parseReceipt('done\nMF_123 PASS','456'),null)
  assert.equal(parseReceipt('done\nMF_123 PASS extra','123'),null)
})

test('semi-auto approval, context, stale revisions, reload and task budget',async t=>{
  const q=await setup(t,[node('a'),node('b','work',['a'],{materials:[{title:'rule',body:'note'}]}),node('c','review',['b'])],{mode:'semi',budget:2})
  await q.act('start')
  await q.tick()
  q.restart()
  await q.tick()
  assert.equal(q.jobs.length,1)
  await assert.rejects(q.raw({op:'start',id:q.p.id,rev:1}))
  await q.finish(0,'PASS','approved plan')
  assert.equal((await q.read()).steps[1].state,'approval')
  await q.act('approve','b','continue')
  assert.match(q.jobs[1].prompt,/approved plan/)
  assert.match(q.jobs[1].prompt,/note/)
  await q.finish(1)
  assert.equal(q.jobs.length,2)
  assert.match((await q.read()).steps[2].error,/上限/)
})

test('parallel fan-in, conditional skip, explicit human gate and pause',async t=>{
  const q=await setup(t,[node('a'),node('b'),node('c','condition',['a','b']),
    node('yes','summary',[],{deps:[{id:'c',on:'pass'}]}),node('no','human',[],{deps:[{id:'c',on:'fail'}]}),
    node('z','summary',['yes','no'])])
  await q.act('start')
  assert.equal(q.jobs.length,2)
  await q.finish(1)
  assert.equal(q.jobs.length,2)
  await q.act('pause')
  await q.finish(0)
  assert.equal(q.jobs.length,2)
  await q.act('resume')
  await q.finish(2,'FAIL')
  assert.equal((await q.read()).steps.find(x=>x.id==='yes').state,'skipped')
  await q.act('approve','no','checked')
  await q.finish(3)
  assert.equal((await q.read()).state,'done')
})

test('independent reviews reuse implementer but stop after exactly three repairs',async t=>{
  const q=await setup(t,[node('build','work'),node('check','review',['build'],{repair:'build'})])
  await q.act('start')
  for(let i=0;i<4;i++) {
    assert.equal(q.jobs[i*2].sid,'sid0')
    if(i)assert.match(q.jobs[i*2].prompt,/missing tests/)
    await q.finish(i*2)
    assert.equal(q.jobs[i*2+1].sid,'sid'+(i*2+1))
    await q.finish(i*2+1,'FAIL','missing tests')
  }
  assert.equal(q.jobs.length,8)
  assert.equal((await q.read()).fixes,3)
  assert.equal((await q.read()).steps[1].state,'failed')
  await q.act('override','check','verified independently')
  assert.equal((await q.read()).state,'done')
})

test('model generated graph stays draft, model cannot choose a machine or dispatch',async t=>{
  const q=await setup(t,[node('generate')],{mode:'semi'},'generate')
  await q.finish(0,'PASS',JSON.stringify([{id:'a',title:'implement',kind:'work',deps:[],host:'remote',dir:'/foreign'},
    {id:'b',title:'review',kind:'review',deps:['a'],repair:'a'}]))
  const p=await q.read()
  assert.equal(p.state,'draft')
  assert.equal(p.mode,'semi')
  assert.equal(p.steps[0].host,'mac')
  assert.equal(q.jobs.length,1)
  await q.act('template')
  assert.equal((await q.raw({op:'list'})).templates.length,1)
})

test('manual steps, supplemental instruction, device outage and cancellation do not redispatch',async t=>{
  const q=await setup(t,[node('one'),node('two','plan',['one'])],{mode:'manual'})
  await q.act('start')
  assert.equal(q.jobs.length,0)
  await q.act('approve','one')
  await q.tick()
  await q.act('steer','one','check docs')
  q.online(false)
  await q.finish(1)
  assert.equal((await q.read()).steps[0].state,'running')
  q.online(true)
  await q.tick()
  assert.equal((await q.read()).steps[1].state,'manual')
  await q.act('cancel')
  await assert.rejects(q.act('approve','two'))
  assert.equal(q.jobs.length,2)
})

test('automatic handoff sends the plan to implementation and both results to review',async t=>{
  const gemini={model:'antigravity::gemini'}
  const q=await setup(t,[node('plan','plan',[],gemini),node('build','work',['plan'],{prompt:'实现筛选'}),node('check','review',['build'],gemini)])
  q.w.models.push({value:gemini.model})
  await q.act('start')
  await q.tick()
  assert.equal(q.jobs.length,1)
  const plan='方案开头\n'+'验证筛选规则。'.repeat(800)+'\n方案结尾'
  await q.finish(0,'PASS',plan)
  assert.ok(q.jobs[1].prompt.includes(plan))
  assert.match(q.jobs[1].prompt,/实现筛选/)
  await q.finish(1,'PASS','实施记录 12 项通过')
  assert.deepEqual(q.jobs.map(j=>j.agent),['antigravity','codex','antigravity'])
  assert.ok(q.jobs[2].prompt.includes(plan))
  assert.match(q.jobs[2].prompt,/实施记录 12 项通过/)
  await q.finish(2,'PASS','验收通过')
  assert.equal((await q.read()).state,'done')
})

test('automatic handoff stops on a failed plan',async t=>{
  const q=await setup(t,[node('plan'),node('build','work',['plan']),node('check','review',['build'])])
  await q.act('start')
  await q.tick()
  await q.finish(0,'FAIL','缺少文件')
  await q.tick()
  assert.equal((await q.read()).steps[0].state,'failed')
  assert.equal(q.jobs.length,1)
})

test('arbitrary sequence forwards prior results without assigning coding roles',async t=>{
  const q=await setup(t,['提纲','草稿','审读','润色'].map((title,i)=>node('s'+i,'task',i?['s'+(i-1)]:[],{title,prompt:title})))
  await q.act('start')
  await q.tick()
  for(let i=0;i<4;i++) {
    assert.equal(q.jobs.length,i+1)
    for(let j=0;j<i;j++) assert.ok(q.jobs[i].prompt.includes('成果'+j))
    assert.doesNotMatch(q.jobs[i].prompt,/代码|测试结果|独立验收/)
    await q.finish(i,'PASS','成果'+i)
  }
  assert.equal((await q.read()).state,'done')
})
