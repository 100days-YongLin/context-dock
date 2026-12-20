import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {createBotService} from '../mindflow-hub/feishu-bot.mjs'

function fixture(t,settleMs=0) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'bot-replay-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  const root={id:'task',title:'Task',orcaSessionId:'old',liveState:'done',lastAssistantMessage:'完成 了。'}
  const child={id:'child',parentId:'task',orcaSessionId:'other',liveState:'done',lastAssistantMessage:'子任务完成'}
  const state={activePageId:'p',pages:[{id:'p',title:'Fixture',nodes:[root,child]}]}
  let calls=0,clock=1,service
  const restart=()=>{
    service=createBotService({file:path.join(dir,'private'),read:()=>state,save:fn=>fn(state),
      settleMs,now:()=>clock,fetcher:async()=>{calls++;return Response.json({code:0})}})
  }
  restart()
  service.mutate(state,'upsertBotTarget',{name:'mock',hookToken:'mock_private_hook_ab12',connectToTaskId:'task'},()=> 'r')
  const ledger=()=>Object.values(state.botDeliveryLedger)[0]
  async function pulse(time,{status='done',text=root.lastAssistantMessage,offline=false,stamp=time}={}) {
    clock=time
    Object.assign(root,{liveState:status,lastAssistantMessage:text})
    const orcaSessions=offline?[]:[root,child].map((n,i)=>({orcaSessionId:n.orcaSessionId,
      messageVersion:'raw:'+n.lastAssistantMessage,updatedAt:i?1:stamp}))
    await service.evaluateBotNotifications({...state,orcaSessions})
    return calls
  }
  return {state,root,child,pulse,ledger,restart}
}

test('legacy quiet claim, migration whitespace, child rebinding and restart are not completions',async t=>{
  const {state,root,child,pulse,ledger,restart}=fixture(t)
  await pulse(1)
  const key=Object.keys(state.botDeliveryLedger)[0]
  state.botDeliveryLedger[key]={version:'legacy',active:false,sequence:3,status:'ready',deliveryId:'old-claim'}
  root.orcaSessionId='direct'
  restart()
  assert.equal(await pulse(2,{offline:true}),0)
  assert.equal(await pulse(3,{text:'完 成\n了。'}),0)
  child.orcaSessionId='direct-child'
  assert.equal(await pulse(4),0)
  restart()
  assert.equal(await pulse(5,{text:'完成了。'}),0)
  assert.equal(ledger().sequence,3)
  assert.equal(ledger().deliveryId,'old-claim')
  assert.equal(await pulse(6,{status:'working'}),0)
  restart()
  assert.equal(await pulse(7,{offline:true}),0)
  assert.equal(await pulse(8),1)
  assert.equal(await pulse(9),1)
  assert.equal(ledger().sequence,4)
})

test('replayed old heartbeat never rewinds a settled turn; unseen fast completion still fires',async t=>{
  const {pulse,restart}=fixture(t)
  await pulse(1)
  assert.equal(await pulse(2,{text:'新的结论'}),1)
  restart()
  await pulse(3,{offline:true})
  assert.equal(await pulse(4,{text:'之前的结论',stamp:1}),1)
  assert.equal(await pulse(5,{text:'新的结论',stamp:2}),1)
  assert.equal(await pulse(6,{text:'完成 了。',stamp:0}),1)
  assert.equal(await pulse(7,{text:'新的结论',stamp:0}),1)
  assert.equal(await pulse(8,{text:'离线期间已完成的新结果'}),2)
  assert.equal(await pulse(9,{status:'working'}),2)
  assert.equal(await pulse(10,{text:'新的结论'}),3)
})

test('upgrade preserves active turns and a settled claim cannot be repeated after disconnect',async t=>{
  const {state,pulse,restart,ledger}=fixture(t,3500)
  await pulse(1)
  state.botDeliveryLedger[Object.keys(state.botDeliveryLedger)[0]]={active:true,version:'old',sequence:1}
  await pulse(2)
  restart()
  assert.equal(await pulse(3502),1)
  assert.equal(ledger().sequence,2)
  await pulse(4000,{offline:true})
  await pulse(5000,{text:'完 成 了。'})
  assert.equal(await pulse(8500),1)
})

test('offline baseline is consumed once without consuming a genuine manual suppression',async t=>{
  const {pulse,ledger,root}=fixture(t)
  await pulse(1)
  Object.assign(ledger(),{migrationBaseline:true,manualTurnSuppression:true})
  root.orcaSessionId='direct'
  await pulse(2,{status:'working'})
  assert.equal(await pulse(3),1)
  Object.assign(ledger(),{manualTurnSuppression:true,manualHash:'manual'})
  root.orcaSessionId='second'
  assert.equal(await pulse(4),1)
  assert.equal(ledger().manualHash,'manual')
  await pulse(5,{status:'working'})
  assert.equal(await pulse(6),1)
  await pulse(7,{status:'working'})
  assert.equal(await pulse(8),2)
})

test('a direct history refresh with 117→118 and 167→170 whitespace changes never creates a new claim',async t=>{
  for (const [length,padding] of [[117,'\n'],[167,' \n ']]) {
    const {ledger,pulse,restart,root}=fixture(t)
    const original='甲'.repeat(length-1)+'乙'
    await pulse(1,{text:original})
    root.orcaSessionId='direct'
    const refreshed=original.slice(0,60)+padding+original.slice(60)
    restart()
    assert.equal(await pulse(2,{text:refreshed}),0)
    assert.equal(await pulse(3,{text:original}),0)
    assert.equal(await pulse(4,{text:refreshed}),0)
    assert.equal(JSON.stringify(ledger()).includes('甲'),false)
    await pulse(5,{status:'working'})
    assert.equal(await pulse(6,{text:original}),1)
  }
})
