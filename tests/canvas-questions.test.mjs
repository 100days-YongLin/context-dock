import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

const source=name=>fs.readFileSync(new URL('../mindflow-ui/'+name+'.js',import.meta.url),'utf8')
function fixture() {
  const node={id:'parent',orcaSessionId:'session',sessionHost:'mini',liveState:'working',
    hasPendingQuestion:true,pendingQuestionKey:'session:42'}
  const page={id:'owner',nodes:[node]}
  const field={},submit={},close={}
  const rows=Array.from({length:3},()=>({classList:{toggle(){}},firstElementChild:{},setAttribute(){}}))
  const form={dataset:{},isConnected:true,replaceChildren(){},
    querySelectorAll:()=>[{querySelector:()=>field,querySelectorAll:()=>rows}],
    querySelector:s=>s==='.question-submit'?submit:close}
  const drawer={dataset:{key:'unrelated:7'},replaceChildren(){assert.fail('unrelated drawer was cleared')}}
  const chat={state:'working',orcaSessionId:'session',entries:[{role:'user'}],
    pendingQuestion:{id:'call',ordinal:42,questions:[{title:'选项',multiSelect:true,options:[{label:'甲'},{label:'乙'}]}]}}
  const sent=[],requests=[],optimisticSends=new Map()
  const ui={snap:{pages:[page]},activeOverview:true,inspectorNodeId:'other'}
  const c=vm.createContext({ui,activePage:()=>({id:'other',nodes:[]}),esc:String,markdown:{renderInline:String},
    requestAnimationFrame(){},drawEdges(){},renderAll(){},optimisticSends,
    getNodeOptimisticSends:id=>optimisticSends.get(id)||[],dispatchOptimisticSend:async entry=>{sent.push(entry)},
    callHub:async(name,input)=>{requests.push([name,{...input}]);return chat}})
  vm.runInContext(source('navigation').split('  function locateTask')[0]+source('questions'),c)
  c.document={getElementById(id){assert.equal(id,'pending-question-card');return drawer}}
  const load=()=>c.loadCanvasQuestion(form,page,node,c.canvasQuestionKey(node))
  return {node,page,form,chat,load,requests,field,submit,rows,sent,c}
}

test('only the original root with a live, undismissed question can show a bubble',()=>{
  const {c,node}=fixture()
  assert.equal(c.canvasQuestionKey(node),'session:42')
  for (const patch of [{parentId:'p'},{kind:'resource'},{orcaSessionId:''},{liveState:'failed'},
    {liveState:'offline'},{hasPendingQuestion:false},{pendingQuestionKey:''}]) {
    assert.equal(c.canvasQuestionKey({...node,...patch}),'')
  }
  c.hideQuestion({replaceChildren(){}},{id:'call'},node.pendingQuestionKey)
  assert.equal(c.canvasQuestionKey(node),'')
})

test('overview answers the owning page once without using the open inspector or its history',async()=>{
  const {load,requests,rows,field,submit,sent,form}=fixture()
  await load()
  assert.deepEqual(requests,[['mindflow.readChat',{pageId:'owner',nodeId:'parent',sessionHost:'mini',expectedSessionId:'session'}]])
  rows[1].onclick()
  field.value='补充'
  field.oninput()
  await submit.onclick()
  await submit.onclick()
  assert.equal(sent.length,1)
  assert.deepEqual([sent[0].pageId,sent[0].nodeId,sent[0].steer,sent[0].baselineUserCount,sent[0].text],
    ['owner','parent',true,1,'> 选项\n\n乙、补充'])
  assert.equal(form.hidden,true)
})

test('a stale read or detached control cannot answer another session or question',async()=>{
  const stale=fixture()
  stale.chat.pendingQuestion.ordinal=100
  await stale.load()
  assert.match(stale.form.innerHTML,/重试/)
  assert.equal(stale.submit.onclick,undefined)
  for (const invalidate of [
    f=>{f.node.pendingQuestionKey='session:43'},
    f=>{f.node.parentId='p'},
    f=>{f.form.isConnected=false},
    f=>{f.page.nodes=[{...f.node,orcaSessionId:'new'}]}
  ]) {
    const f=fixture()
    await f.load()
    f.rows[0].onclick()
    invalidate(f)
    await f.submit.onclick()
    assert.deepEqual(f.sent,[])
  }
})

test('an unsuccessful direct send restores eligibility for the question',async()=>{
  const {c,load,node,rows,submit}=fixture()
  c.dispatchOptimisticSend=async entry=>{entry.state='failed'}
  await load()
  rows[0].onclick()
  await submit.onclick()
  assert.equal(c.canvasQuestionKey(node),'session:42')
})
