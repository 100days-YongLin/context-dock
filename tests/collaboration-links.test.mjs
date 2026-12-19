import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {parentMaterials} from '../mindflow-hub/context.mjs'
import {definition,dependency,inheritedSteps,repairBranch,generatedDefinition} from '../mindflow-hub/plan-graph.mjs'
import {workflows} from '../mindflow-hub/workflows.mjs'

const step=(id,deps=[],extra={})=>({id,title:id,kind:'human',deps:deps.map(id=>({id})),...extra})
const plan=(steps)=>({title:'任务',goal:'核对',mode:'auto',steps})

test('only explicit parent outcomes are offered, grouped per sender, with every file',()=>{
  const task={id:'t',parentId:'a',extraParentIds:['b','b','missing','t']}
  const parent=(id,paths)=>({id,title:id,inputs:[{content:'secret'}],lastAssistantMessage:'private',
    outputs:paths.map(filePath=>({filePath,summary:'same',title:filePath}))})
  const page={nodes:[task,parent('a',['a1','a2']),parent('b',['b1']),parent('other',['x'])]}
  const before=structuredClone(page)
  assert.deepEqual(parentMaterials(page,task),[
    {title:'a · 上游成果 · 2 项',content:'same\n参考文件：a1\n参考文件：a2'},
    {title:'b · b1',content:'same\n参考文件：b1'}])
  assert.deepEqual(page,before)
})

test('legacy all, conditional any and generated manual joins reject forged runtime choices',()=>{
  const input=plan([step('a'),step('b'),step('c',[],{deps:[{id:'a',on:'pass'},{id:'b'}],selectedParent:'a'})])
  const p=definition(input)
  const [a,b,c]=p.steps
  assert.equal(c.selectedParent,undefined)
  Object.assign(a,{state:'done',verdict:'fail'})
  assert.equal(dependency(p,c),'wait')
  c.waitFor='any'
  assert.equal(dependency(p,c),'wait')
  b.state='skipped'
  assert.equal(dependency(p,c),'skip')
  b.state='done'
  assert.equal(dependency(p,c),'ready')
  c.waitFor='all'
  assert.equal(dependency(p,c),'skip')
  c.waitFor='bogus'
  assert.throws(()=>definition(p),/等待方式/)
  const generated=generatedDefinition(p,JSON.stringify([step('a'),step('b'),step('c',[],{deps:['a','b'],waitFor:'any'})]))
  assert.equal(generated.steps[2].waitFor,'manual')
})

test('inherit only consumed branches, deduplicate diamonds and isolate late repairs',()=>{
  const p=definition(plan([step('root'),step('late',['root']),step('winner',['root']),
    step('join',['late','winner'],{waitFor:'any'}),step('end',['join','root'])]))
  for(const s of p.steps) s.state='done'
  p.steps[3].selectedParent='winner'
  assert.deepEqual(inheritedSteps(p,p.steps[4]).map(n=>n.id),['root','winner','join'])
  assert.deepEqual([...repairBranch(p,'late')],['late'])
  assert.deepEqual([...repairBranch(p,'winner')],['winner','join','end'])
})

for (const waitFor of ['manual','any','all']) test(waitFor+' respects approvals and restarts without duplicate dispatch',async t=>{
  const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'mf-links-'))
  t.after(()=>fs.rmSync(dataDir,{recursive:true,force:true}))
  const calls=[]
  const open=()=>workflows({dataDir,pages:()=>[{id:'p'}],changed:()=>{},
    write:(file,data)=>fs.writeFileSync(file,JSON.stringify(data)),
    worker:()=>({projects:[{workDir:'/demo'}],models:[{value:'codex::test'}],agents:[]}),
    dispatch:async(host,op,{node})=>{calls.push(node.prompt);return {orcaSessionId:'test'}}})
  let app=open()
  let state=await app.action({op:'save',pageId:'p',plan:plan([step('a'),step('b'),
    step('join',['a','b'],{kind:'summary',host:'mac',model:'codex::test',dir:'/demo',waitFor,confirm:waitFor==='any'})])})
  async function act(op,stepId,note) {
    state=await app.action({op,stepId,note,id:state.id,rev:state.rev})
  }
  await act('start')
  await act('approve','b','first-result')
  assert.equal(state.steps[2].state,waitFor==='any'?'approval':'pending')
  assert.equal(calls.length,0)
  app=open()
  await act('approve','a','late-result')
  if(waitFor!=='all') {
    assert.equal(calls.length,0)
    await act('approve','join')
  }
  app.tick()
  assert.equal(calls.length,1)
  assert.match(calls[0],/first-result/)
  assert.equal(calls[0].includes('late-result'),waitFor!=='any')
})
