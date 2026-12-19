import test from 'node:test'
import assert from 'node:assert/strict'
import { interruptSession, createDispatchRegistry, stopPlan } from '../mindflow-hub/stop.mjs'
import { unpackPrompt } from '../context-dock-plugin/src/prompt-decoder.mjs'
import { createMessageQueue } from '../mindflow-hub/queue.mjs'

const target={nodeId:'n',orcaSessionId:'s'}
test('stop sends a cooperative instruction only to active chat sessions and decodes it',async()=>{
  for (const state of ['working','waiting','blocked','done']) {
    const calls=[]
    const result=await interruptSession(async args=>{
      calls.push(args)
      return {kind:'chat',places:[{state}]}
    },createDispatchRegistry(),target)
    assert.deepEqual(calls[0],['agent','show','orca_session_id:s','--json'])
    if (state==='done') {
      assert.equal(calls.length,1)
      assert.equal(result.mode,'already_done')
    } else {
      const message=calls[1][3]
      assert.deepEqual(calls[1],['agent','send','orca_session_id:s',message,'--now','--json'])
      for (const prefix of ['','【当前节点团队拓扑】\n角色\n\n【用户指令】\n'])
        assert.equal(unpackPrompt(prefix+message),'⏹ 已请求停止当前对话')
    }
  }
})
test('unknown chat state uses paired history and never sends on done',async()=>{
  const calls=[]
  await interruptSession(async args=>{
    calls.push(args)
    return args[1]==='read'?{state:'done'}:{places:[]}
  },createDispatchRegistry(),{...target,environment:'mini'})
  assert.deepEqual(calls.map(a=>a[1]),['show','read'])
  assert.ok(calls.every(a=>a.includes('mini')))
})
test('terminal interrupt uses the active handle, retries only an unsupported flag without Enter',async()=>{
  const calls=[]
  await interruptSession(async args=>{
    calls.push(args)
    if (args.includes('--interrupt')) throw Error('unknown option --interrupt')
    return {kind:'terminal',places:[{kind:'terminal',terminalId:'T',state:'working'}]}
  },createDispatchRegistry(),target)
  assert.deepEqual(calls[1],['terminal','send','--terminal','T','--interrupt','--json'])
  assert.deepEqual(calls[2],['terminal','send','--terminal','T','--text','\x03','--json'])
})
test('stop aborts only owned pending dispatch and can stop a launch without a session',async()=>{
  const registry=createDispatchRegistry()
  const a=registry.begin({id:'a'}), b=registry.begin({id:'b',orcaSessionId:'s'})
  assert.equal((await interruptSession(assert.fail,registry,{nodeId:'a'})).mode,'aborted')
  assert.ok(a.signal.aborted && !b.signal.aborted)
  registry.abort(null,'s')
  assert.ok(b.signal.aborted)
  a.release()
  b.release()
  assert.equal(registry.abort('a','s'),false)
})
test('plan pauses at current revision before interrupting live steps on their owners',async()=>{
  const calls=[]
  const steps=['running','sending','done'].map((state,i)=>({state,sid:'s'+i,id:String(i),host:'w'+i}))
  await stopPlan({action:async a=>{calls.push(a);return {state:'running',steps,rev:3}}},'p',
    (host,payload)=>calls.push([host,payload.orcaSessionId]))
  assert.deepEqual(calls,[{op:'get',id:'p'},{op:'pause',id:'p',rev:3},['w0','s0'],['w1','s1']])
})
test('paused queue allows one explicit send without releasing other messages',async()=>{
  const node={id:'n'},state={pages:[{id:'p',nodes:[node]}]},calls=[]
  const queue=createMessageQueue({read:()=>state,save:fn=>fn(state),send:async args=>calls.push(args.promptOverride)})
  const input={pageId:'p',nodeId:'n'}
  await queue.mutate({...input,op:'enqueue',text:'old'})
  const old={...input,itemId:node.messageQueue[0].id}
  queue.setPaused(input,true)
  await queue.mutate({...input,op:'enqueue',text:'new'})
  assert.equal(node.queuePaused,true)
  await queue.mutate({...input,op:'sendNow',itemId:node.messageQueue[1].id})
  await queue.deliver(old)
  assert.equal(node.queuePaused,true)
  assert.deepEqual(calls,['new'])
  await queue.mutate({...input,op:'resume'})
  await queue.deliver(old)
  assert.deepEqual(calls,['new','old'])
})

test('failed turns pause queued commands until explicit resume, one acknowledgement per dispatch',async()=>{
  const node={id:'n',orcaSessionId:'sid'},state={pages:[{id:'p',nodes:[node]}]}
  const calls=[],input={pageId:'p',nodeId:'n'}
  const queue=createMessageQueue({read:()=>state,save:fn=>fn(state),send:async args=>calls.push(args)})
  const live={state:'failed',failureKey:'e:1'}
  for (const text of ['first','second']) await queue.mutate({...input,op:'enqueue',text})
  const head={...input,itemId:node.messageQueue[0].id}
  assert.ok(queue.guardFailure(input,node,live))
  await queue.deliver(head)
  assert.equal(calls.length,0)
  assert.equal(node.messageQueue.length,2)
  await queue.mutate({...input,op:'resume'})
  assert.equal(queue.guardFailure(input,node,live),false)
  await queue.deliver(head)
  assert.equal(calls.length,1)
  assert.ok(queue.guardFailure(input,node,{...live,failureKey:'e:2'}))
  assert.equal(node.queuePaused,true)
})
