import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {setImmediate as flush} from 'node:timers/promises'
import {definition,generatedDefinition} from '../mindflow-hub/plan-graph.mjs'
import {workflows,planTree} from '../mindflow-hub/workflows.mjs'

const direct=(id,agent='codex')=>({id,title:id,kind:'task',runtime:'direct',host:'mac',model:agent+'::default',dir:'/unregistered'})
const plan=steps=>({title:'QA',goal:'verify',mode:'auto',steps})
const sid=i=>'00000000-0000-8000-a000-'+String(i).padStart(12,'0')

test('direct plan definitions preserve runtime and never accept engine or device choices from generated JSON',()=>{
  const first=direct('planner')
  assert.throws(()=>definition(plan([{...first,runtime:'unknown'}])))
  assert.throws(()=>definition(plan([{...first,model:'codex::bad::id'}])))
  const p=definition(plan([first]))
  const items=[{id:'a',title:'work',kind:'work',host:'foreign',runtime:'orca',model:'fake'},
    {id:'b',title:'check',kind:'review',deps:['a'],runtime:'orca'}]
  const result=generatedDefinition({...p,implementModel:'antigravity::default',implementRuntime:'direct'},JSON.stringify(items))
  assert.deepEqual(result.steps.map(s=>[s.host,s.runtime,s.model]),[
    ['mac','direct','antigravity::default'],['mac','direct','codex::default']])
})

function setup(t) {
  const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'direct-plans-'))
  t.after(()=>fs.rmSync(dataDir,{recursive:true,force:true}))
  const state={pages:[{id:'p',nodes:[]}]}
  const worker={directEngines:{codex:true,antigravity:true},models:[{value:'codex::legacy'}],projects:[{workDir:'/repo'}],agents:[]}
  const calls=[]
  const init=()=>workflows({dataDir,worker:()=>worker,pages:()=>state.pages,changed(){},
    onPlanSync:planTree(fn=>fn(state),new Set()),
    write:(file,data)=>fs.writeFileSync(file,JSON.stringify(data)),
    dispatch:async(host,type,payload)=>{
      if(type==='readChat') return {orcaSessionId:payload.orcaSessionId}
      const {node}=payload
      calls.push(payload)
      const id=node.orcaSessionId || (node.runtime==='direct'?sid(calls.length):'orca')
      if (!node.orcaSessionId) worker.agents.push({orcaSessionId:id})
      worker.agents.find(a=>a.orcaSessionId===id).state='working'
      return {orcaSessionId:id}
    }})
  let app=init(),id
  const read=()=>app.action({op:'get',id})
  const action=async(op,extra)=>app.action({op,id,rev:(await read()).rev,...extra})
  async function save(steps) { id=(await app.action({op:'save',pageId:'p',plan:plan(steps)})).id }
  const tick=async()=>{await flush();app.tick();await flush()}
  async function finish(index) {
    const {node}=calls[index]
    const agent=worker.agents.find(a=>a.orcaSessionId===(node.orcaSessionId || (node.runtime==='direct'?sid(index+1):'orca')))
    agent.state='done'
    agent.lastAssistantMessage='result-'+index+'\n'+node.prompt.match(/MF_[a-f0-9]+/)[0]+' PASS'
    await tick()
  }
  return {calls,worker,state,save,action,read,tick,finish,restart:()=>{app=init()}}
}

test('mixed plans queue supplements across restart, resume once and preserve legacy routing',async t=>{
  const q=setup(t)
  await q.save([direct('a'),{...direct('b','antigravity'),deps:[{id:'a'}]},
    {id:'old',title:'old',kind:'task',model:'codex::legacy',host:'mac',dir:'/repo',deps:[{id:'b'}]}])
  await q.action('start')
  await q.tick()
  await q.action('steer',{stepId:'a',note:'additional'})
  await q.action('pause')
  q.restart()
  await q.finish(0)
  assert.equal(q.calls.length,1)
  await q.action('resume')
  await q.tick()
  assert.equal(q.calls.length,2)
  assert.match(q.calls[1].node.prompt,/additional/)
  assert.equal(q.calls[1].node.orcaSessionId,sid(1))
  assert.notEqual(q.calls[0].requestId,q.calls[1].requestId)
  await q.finish(1)
  assert.match(q.calls[2].node.prompt,/result-1/)
  assert.equal(q.state.pages[0].nodes.find(n=>n.planStepId==='b').runtime,'direct')
  assert.equal((await q.action('chat',{sid:sid(3)})).orcaSessionId,sid(3))
  await q.finish(2)
  await q.finish(3)
  assert.deepEqual(q.calls.map(c=>[c.node.runtime,c.node.agent,c.node.model]),[
    ['direct','codex','default'],['direct','codex','default'],['direct','antigravity','default'],['orca','codex','legacy']])
  assert.equal((await q.read()).state,'done')
})

test('missing engine blocks launch and interruption halts downstream work',async t=>{
  const q=setup(t)
  await q.save([direct('a'),{...direct('b'),deps:[{id:'a'}]}])
  q.worker.directEngines.codex=false
  await assert.rejects(q.action('start'),/直连引擎/)
  assert.equal(q.calls.length,0)
  q.worker.directEngines.codex=true
  await q.action('start')
  q.worker.agents[0].state='interrupted'
  await q.tick()
  assert.equal((await q.read()).steps[0].state,'failed')
  assert.equal(q.calls.length,1)
})

test('plan model and effort must be available on the selected worker, including resumed turns',async t=>{
  const q=setup(t)
  const step={...direct('a'),model:'codex::specific',effort:'ultra'}
  await q.save([step])
  await assert.rejects(q.action('start'),/目录/)
  q.worker.directStatus={codex:'ready'}
  q.worker.directModels={codex:[{id:'specific',efforts:['low']}]}
  await assert.rejects(q.action('start'),/强度/)
  assert.equal(q.calls.length,0)
  q.worker.directModels.codex[0].efforts.push('ultra')
  await q.action('start')
  await q.tick()
  await q.action('steer',{stepId:'a',note:'supplement'})
  await q.finish(0)
  assert.deepEqual(q.calls.map(c=>[c.node.model,c.node.effort]),[['specific','ultra'],['specific','ultra']])
})
