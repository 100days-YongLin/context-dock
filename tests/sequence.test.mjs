import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import {definition,instruction} from '../mindflow-hub/plan-graph.mjs'

function editor() {
  let id=0
  const c=vm.createContext({
    planStep:(kind,prev,host,dir,agent)=>({kind,host,dir,runtime:'direct',model:agent+'::default',id:'s'+(++id)}),
    findHostMeta:()=>({modelKeys:['codex::test','antigravity::gemini']})
  })
  for(const name of ['plan-map','sequence'])vm.runInContext(fs.readFileSync('mindflow-ui/'+name+'.js','utf8'),c)
  return c
}

test('custom steps retain their own instructions and models after moving and removing',()=>{
  const ui=editor()
  const steps=ui.presetSequence('free','mac','/research')
  assert.equal(steps.length,1)
  steps[0].prompt='整理访谈'
  const second=ui.editSequence(steps,'append')
  second.prompt='撰写摘要'
  const third=ui.editSequence(steps,'append')
  third.prompt='整理关键词'
  third.model='antigravity::gemini'
  ui.editSequence(steps,'earlier',third.id)
  ui.editSequence(steps,'drop',steps[0].id)
  assert.equal(steps[0].model,'antigravity::gemini')
  assert.equal(steps[1].prompt,'撰写摘要')
  assert.ok(ui.linearSequence(steps))
  assert.equal(steps[1].deps[0].id,third.id)
  ui.editSequence(steps,'drop',second.id)
  ui.editSequence(steps,'drop',third.id)
  assert.equal(steps.length,1)
  assert.equal(steps[0].deps.length,0)
})

test('paper and development presets seed generic tasks with no hidden coding instructions',()=>{
  const ui=editor()
  for(const key of ['dev','paper']) {
    const p=definition({title:'任务',goal:'完成任务',steps:ui.presetSequence(key,'mac','/research')})
    assert.ok(ui.linearSequence(p.steps))
    for(const s of p.steps) {
      assert.equal(s.kind,'task')
      s.prompt='归纳研究问题'
      const prompt=instruction(p,s)
      assert.match(prompt,/归纳研究问题/)
      assert.doesNotMatch(prompt,/实施|运行必要测试|改代码|测试结果|独立验收/)
    }
  }
})
