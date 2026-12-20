import test from 'node:test'
import assert from 'node:assert/strict'
import {createMessageQueue} from '../queue.mjs'
import {mobileAction} from '../../context-dock-plugin/src/mobile-actions.mjs'

const target={pageId:'p',nodeId:'n'}
const input={...target,op:'enqueue',itemId:'q_client_123456',text:'fixture'}
function fixture(sid) {
  let state={pages:[{id:'p',nodes:[{id:'n',orcaSessionId:sid,liveState:'working',agent:'codex'}]}]}
  let changes=0
  const node=()=>state.pages[0].nodes[0]
  const read=()=>structuredClone(state)
  const open=(opts={})=>createMessageQueue({read,save:fn=>state=fn(read()),changed:()=>changes++,...opts})
  return {node,read,open,changes:()=>changes}
}

test('enqueue checks the locked binding after a stale optimistic read, before queue changes',async()=>{
  for (const [before,after] of [['old','new'],['old',undefined],['','new']]) {
    const f=fixture(before)
    const stale=f.read()
    f.node().orcaSessionId=after
    const current=f.read()
    const queue=f.open({read:()=>structuredClone(stale)})
    await assert.rejects(queue.mutate({...input,expectedSessionId:before}),/会话已切换/)
    assert.deepEqual(f.read(),current)
    assert.equal(f.changes(),0)
  }
})

test('explicit empty session pins an unbound task, legacy PC may omit the field',async()=>{
  const f=fixture()
  const queue=f.open()
  await queue.mutate({...input,expectedSessionId:''})
  f.node().orcaSessionId='new'
  await assert.rejects(queue.mutate({...input,expectedSessionId:''}),/会话已切换/)
  await assert.rejects(queue.mutate({...input,itemId:undefined,expectedSessionId:'old'}),/会话已切换/)
  await queue.mutate({...input,itemId:'q_client_654321'})
  assert.equal(f.node().messageQueue.length,2)
  assert.equal(f.changes(),2)
})

test('mobile cannot queue on an old or unspecified runtime even when the session is working',async()=>{
  for (const runtime of [undefined,'orca']) {
    const f=fixture('legacy')
    if (runtime) f.node().runtime=runtime
    const before=f.read()
    await assert.rejects(mobileAction({name:'mindflow.runNode',input:{...target,expectedSessionId:'legacy',
      requestId:'same-request',promptOverride:'fixture'}},'p',async name=>{
      assert.equal(name,'mindflow.getSnapshot')
      return f.read()
    },{id:'device',sent:new Set()}),{statusCode:409})
    assert.deepEqual(f.read(),before)
    assert.equal(f.changes(),0)
  }
})

test('mobile retry after device cache loss reuses one durable item, including after withdrawal',async()=>{
  const sid='11111111-1111-8111-8111-111111111111'
  const f=fixture(sid)
  f.node().runtime='direct'
  const ids=[]
  const retry=()=>mobileAction({name:'mindflow.runNode',input:{...target,expectedSessionId:sid,
    requestId:'same-request',promptOverride:'fixture'}},'p',async(name,args)=>{
    if (name==='mindflow.getSnapshot') return f.read()
    assert.equal(name,'mindflow.queue')
    assert.equal(args.expectedSessionId,sid)
    ids.push(args.itemId)
    await f.open().mutate(args)
    return {snapshot:f.read()}
  },{id:'device',sent:new Set()})
  await retry()
  await retry()
  assert.deepEqual(f.node().messageQueue.map(item=>item.id),[ids[0]])
  assert.equal(f.node().queueRevision,1)
  await f.open().mutate({...target,op:'withdraw',itemId:ids[0]})
  await retry()
  assert.equal(new Set(ids).size,1)
  assert.equal(f.node().messageQueue.length,0)
  assert.equal(f.changes(),2)
})
