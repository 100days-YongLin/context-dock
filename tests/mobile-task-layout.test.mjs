import test from 'node:test'
import assert from 'node:assert/strict'
import {mobileAction} from '../context-dock-plugin/src/mobile-actions.mjs'

const snapshot='mindflow.getSnapshot'
const pageId='selected'
const task={id:'child',runtime:'direct',orcaSessionId:'sid',parentId:'primary',liveState:'done',
  offset:{x:-120,y:0,path:'private-path'},extraParentIds:['other','primary','other','child',
    'private-resource','private-readonly','private-native','private-cross-page','private-missing',null]}
const snap={pages:[
  {id:'another',nodes:[{id:'private-cross-page'}]},
  {id:pageId,nodes:[
    {id:'primary',liveState:'waiting',hasPendingQuestion:true},
    task,{id:'other',liveState:'working'},
    {id:'private-resource',kind:'resource'},{id:'private-readonly',readOnly:true},
    {id:'private-native',orcaSessionId:'codex-native:hidden'},
    {id:'root',parentId:'private-readonly',extraParentIds:['other'],sessionBlocked:true}
  ]}
]}

test('phone snapshot and mutation receipts keep only visible same-page task edges and relative coordinates',async()=>{
  const original=structuredClone(snap)
  for (const name of [snapshot,'mindflow.runNode','mindflow.stopNode']) {
    const input=name===snapshot?{pageId}:{pageId,nodeId:task.id,expectedSessionId:'sid'}
    if (name==='mindflow.runNode') Object.assign(input,{promptOverride:'sample',requestId:'once'})
    const call=async action=>action==='mindflow.stopNode'?{snapshot:snap}:snap
    const result=await mobileAction({name,input},pageId,call,{id:'fixture',sent:new Set()})
    assert.doesNotMatch(JSON.stringify(result),/private-|another/)
    const view=result.snapshot ?? result
    assert.deepEqual(view.pages.map(p=>p.id),[pageId])
    const nodes=view.pages[0].nodes
    assert.deepEqual(nodes.map(n=>n.id),['primary','child','other','root'])
    const [primary,child,other,root]=nodes
    assert.equal(primary.liveState,'waiting')
    assert.equal(primary.hasPendingQuestion,true)
    assert.equal(other.liveState,'working')
    assert.equal(child.parentId,'primary')
    assert.deepEqual(child.extraParentIds,['other'])
    assert.deepEqual(child.offset,{x:-120,y:0})
    assert.equal(root.parentId,null)
    assert.deepEqual(root.extraParentIds,['other'])
    assert.equal(root.sessionBlocked,true)
  }
  assert.deepEqual(snap,original)
})

test('phone skips invalid offsets and self links without fabricating an absolute position',async()=>{
  const nodes=[undefined,{x:1},{x:NaN,y:2},{x:0,y:Infinity},{x:100001,y:0},{x:0,y:'1'}]
    .map((offset,i)=>({id:String(i),parentId:String(i),extraParentIds:'private',offset}))
  const view=await mobileAction({name:snapshot},pageId,()=>({pages:[{id:pageId,nodes}]}))
  for (const node of view.pages[0].nodes) {
    assert.equal(node.parentId,null)
    assert.deepEqual(node.extraParentIds,[])
    assert.ok(!('offset' in node))
  }
})
