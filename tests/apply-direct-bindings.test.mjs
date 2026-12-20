import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {spawnSync} from 'node:child_process'
import {randomUUID,createHash} from 'node:crypto'

const script=fileURLToPath(new URL('../scripts/apply-direct-bindings.mjs',import.meta.url))
const direct=()=>randomUUID().replace(/^(.{14})4/,(_,prefix)=>prefix+'8')
const read=file=>JSON.parse(fs.readFileSync(file,'utf8'))
const write=(file,data)=>fs.writeFileSync(file,JSON.stringify(data))
function fixture(t,version=2) {
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'mf-binding-'))
  t.after(()=>fs.rmSync(home,{force:true,recursive:true}))
  const at=file=>path.join(home,file)
  const host=version===1?'local':'worker-b'
  const page={id:'p',workDir:'/fixture',projectHost:host,nodes:[],groups:[{id:'group',nodeIds:['n0','n1']}]}
  const state={version,updatedAt:123,pages:[page],knownWorkers:{},selectedNodeId:'n0',queueReceipts:{legacy:'saved'}}
  const receipt={version:1,items:[]}
  function add(overrides={},bound=true) {
    const n={id:'n'+page.nodes.length,host,agent:'codex',model:'m-1',effort:'high',workDir:'/fixture',
      orcaSessionId:bound?randomUUID():'',x:42,y:-10,inputs:['link'],outputs:['old-artifact'],...overrides}
    page.nodes.push(n)
    const item={pageId:page.id,nodeId:n.id,host,agent:n.agent,model:n.model,effort:n.effort,
      sourceSid:n.orcaSessionId,sid:bound?direct():'',cwd:'/fixture'}
    receipt.items.push(item)
    return {n,item}
  }
  const input=at('state'),proof=at('receipt'),out=at('out')
  function run(from=input,to=out,fail=false,extra=[]) {
    if (from===input) write(input,state)
    write(proof,receipt)
    const result=spawnSync(process.execPath,[script,'--state',from,'--receipt',proof,'--out',to,...extra],
      {encoding:'utf8',env:{HOME:home,PATH:''}})
    assert.equal(fs.readFileSync(input,'utf8'),JSON.stringify(state))
    assert.deepEqual(read(proof),receipt)
    assert.doesNotMatch(result.stdout+result.stderr,/SECRET|\/fixture|worker-b/)
    assert.equal(result.status,fail?1:0,result.stderr)
    if (!fail) return JSON.parse(result.stdout)
  }
  return {at,add,state,page,receipt,run,input,proof,out}
}

for (const version of [1,2]) test('v'+version+' keeps the DAG, artifacts and empty tasks, repeat is byte stable',t=>{
  const {add,page,run,out,state,at}=fixture(t,version)
  const {n,item}=add({workDir:'',liveState:'done',prompt:'SECRET'})
  const {n:child,item:second}=add({runtime:'orca',agent:'antigravity',parentId:'other',extraParentIds:[n.id],
    subagentFromSid:n.orcaSessionId,dispatchedBy:{nodeId:n.id,sessionId:n.orcaSessionId},prompt:n.orcaSessionId})
  const {n:empty}=add({model:'default',effort:'',workDir:''},false)
  page.nodes.push({id:'other',kind:'resource',path:'SECRET'})
  page.dismissedSessions=['existing']
  assert.deepEqual(run(),{ok:true,applied:3,unchanged:0,skipped:[]})
  assert.equal(fs.statSync(out).mode & 0o777,0o600)
  const saved=read(out)
  const expected=structuredClone(state),p=expected.pages[0]
  for (const [i,node] of p.nodes.slice(0,3).entries()) {
    Object.assign(node,{runtime:'direct',workDir:'/fixture',workDirHost:node.host})
    if (node.id===empty.id) continue
    p.dismissedSessions.push(node.orcaSessionId)
    Object.assign(node,{orcaSessionId:i?second.sid:item.sid,launchedHost:node.host,
      launchedAgent:node.agent,launchedModel:node.model,launchedEffort:node.effort})
    if (node.id===child.id) {
      node.subagentFromSid=item.sid
      node.dispatchedBy.sessionId=item.sid
    }
  }
  assert.deepEqual(saved,expected)
  assert.deepEqual(run(out,at('repeat')),{ok:true,applied:0,unchanged:3,skipped:[]})
  assert.deepEqual(fs.readFileSync(out),fs.readFileSync(at('repeat')))
})

test('busy, queued, pending, pinned, stale, conflicting and uncertain deliveries are skipped',t=>{
  const {add,state,page,run,out}=fixture(t)
  for (const flags of [{liveState:'working'},{state:'waiting'},{pendingApproval:true},{pendingQuestionKey:'question'},
    {queuePaused:true},{messageQueue:[{text:'SECRET'}]},{queueFailure:'failed'},{sessionBlocked:true},
    {planStepId:'step'},{launching:true},{sessionHost:'other'},{launchedAgent:'other'},{workDirHost:'other'},
    {workDir:'/changed'},{readOnly:true},{recovery:{state:'checking'}},{runtime:'other'}]) add(flags)
  for (const patch of [{agent:'antigravity'},{model:'m-2'},{effort:''},{sourceSid:randomUUID()},{pageId:'other'}])
    Object.assign(add().item,patch)
  const pinned=add(),duplicate=add(),collision=add(),delivery=add(),pending=add(),parent=add()
  page.nodes.push({id:'child',handoffFrom:{nodeId:pinned.n.id,orcaSessionId:pinned.item.sourceSid}},
    {id:'queued',parentId:parent.n.id,messageQueue:[{text:'SECRET'}]})
  state.pages.push({id:'other-page',nodes:[{id:'a',orcaSessionId:'orca_session_id:'+duplicate.item.sourceSid.toUpperCase()},
    {id:'b',orcaSessionId:collision.item.sid.toUpperCase()}]})
  state.deliveryChecks={[createHash('sha256').update(JSON.stringify(['orca',delivery.item.sourceSid])).digest('hex')]:{}}
  state.contextUpdates={[JSON.stringify([pending.item.host,pending.item.sourceSid])]:{revision:1}}
  const handoff=add()
  state.legacyHandoffs={[JSON.stringify(['other-host',handoff.item.sourceSid])]:{pending:true}}
  add({launchedHost:'worker-b'},false)
  const good=add()
  const result=run(),saved=read(out)
  assert.equal(result.applied,1)
  assert.equal(result.skipped.length,page.nodes.length-3)
  assert.equal(saved.pages[0].nodes.pop().orcaSessionId,good.item.sid)
  page.nodes.pop()
  page.dismissedSessions=[good.item.sourceSid]
  assert.deepEqual(saved,state)
})

test('invalid or duplicate receipts fail as a unit, never publish partial results',t=>{
  const {add,receipt,run,out,state,page}=fixture(t)
  const {item}=add(),other=add().item
  const {effort,...partial}=other
  for (const invalid of [partial,{...other,sid:''},{...other,sourceSid:''},{...other,sourceSid:direct()},
    {...other,sid:randomUUID()},{...other,nodeId:item.nodeId},{...other,sid:item.sid.toUpperCase()},
    {...other,sourceSid:item.sourceSid.toUpperCase()},{...other,model:'bad::model'},{...other,cwd:'/fixture/../x'},
    {...other,cwd:'relative'},{...other,host:'auto'},{...other,agent:'unknown'},{...other,prompt:'SECRET'}]) {
    receipt.items=[item,invalid]
    run(undefined,undefined,true)
    assert.equal(fs.existsSync(out),false)
  }
  receipt.items=[item]
  state.pages.push(page)
  run(undefined,undefined,true)
  assert.equal(fs.existsSync(out),false)
})

test('existing output, input alias, link and repeated argument are never overwritten',t=>{
  const {add,at,run,input,out,proof}=fixture(t)
  add()
  fs.writeFileSync(out,'SECRET')
  fs.symlinkSync(out,at('link'))
  for (const dest of [input,proof,out,at('link')]) run(input,dest,true)
  run(input,at('new'),true,['--out',out])
  assert.equal(fs.readFileSync(out,'utf8'),'SECRET')
  assert.equal(fs.lstatSync(at('link')).isSymbolicLink(),true)
  assert.deepEqual(fs.readdirSync(path.dirname(out)).sort(),['link','out','receipt','state'])
})

test('offline guard covers both DAG ancestry paths and preserves unrelated and manual bot receipts',t=>{
  const {add,page,state,run,out,at}=fixture(t)
  const {n}=add({parentId:'left',extraParentIds:['right']})
  page.nodes.push({id:'left',parentId:'top'},{id:'right',parentId:'top'},{id:'top'},{id:'other'})
  const ledger=state.botDeliveryLedger={}
  const key=(id,bot='bot')=>JSON.stringify([page.id,id,bot])
  for (const id of [n.id,'left','right','top','other'])
    ledger[key(id)]={version:'previous',deliveryId:'claim',sequence:3,status:'ready',active:false}
  ledger[key('left','manual')]={manualTurnSuppression:true,manualHash:'manual',deliveryId:'manual-claim'}
  ledger[key('top','busy')]={active:true,version:'busy'}
  ledger[key('right','stop')]={stoppedTurn:'settled'}
  ledger[key('top','pending')]={candidateVersion:'new',candidateAt:123}
  ledger[JSON.stringify(['other-page','left','bot'])]={version:'other'}
  assert.equal(run().applied,1)
  const expected=structuredClone(ledger)
  for (const id of [n.id,'left','right','top'])
    Object.assign(expected[key(id)],{migrationBaseline:true,manualTurnSuppression:true})
  assert.deepEqual(read(out).botDeliveryLedger,expected)
  assert.equal(run(out,at('again')).unchanged,1)
  assert.deepEqual(read(at('again')).botDeliveryLedger,expected)
})
