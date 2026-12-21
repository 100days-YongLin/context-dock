import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import {mobileAction} from '../context-dock-plugin/src/mobile-actions.mjs'
import {cloudAction} from '../context-dock-plugin/src/mobile-cloud.mjs'

const read=file=>fs.readFileSync(new URL('../mindflow-ui/'+file+'.js',import.meta.url),'utf8')
const nav=read('navigation')
const pc=vm.runInNewContext(nav.slice(nav.indexOf('  function needsAnswer'),nav.indexOf('  function isDirectTask'))+
  nav.slice(nav.indexOf('  function selfNodeRunning'),nav.indexOf('  function taskParentIds'))+
  read('overview')+'\n({collectActiveOverviewPartitions,overviewPage})',{deskKey:n=>n.id})
const device={hash:'fixture'}
const body={name:'mindflow.getSnapshot',input:{}}
const cloud=(snap,allPages=true)=>cloudAction({device,pageId:'p',allPages},body,()=>snap)
const lan=snap=>mobileAction(body,'p',()=>snap,device)

test('same roots, shared descendants, cycles and one-hour boundary as the PC forest',async t=>{
  const now=1800000000000
  t.mock.method(Date,'now',()=>now)
  const nodes=[
    {id:'child',parentId:'root',extraParentIds:['other','other'],orcaSessionId:'s',sessionHost:'w'},
    {id:'root'},{id:'other',extraParentIds:['linked']},{id:'linked'},{id:'old',updatedAt:now-3600001},
    {id:'cycle1',parentId:'cycle2'},{id:'cycle2',parentId:'cycle1',liveState:'working'},
    {id:'paused',queuePaused:true,messageQueue:[{text:'secret'}]},
    {id:'question',hasPendingQuestion:true},{id:'inactive',liveState:'offline',hasPendingQuestion:true},
    {id:'host-down',host:'down',liveState:'working'},{id:'plan',planId:'plan'},
    {id:'step',planStepState:'sending'},{id:'recent',createdAt:new Date(now-5000).toISOString()},
    {id:'r',kind:'resource',updatedAt:now}]
  const page={id:'p',nodes}
  const snap={pages:[page],plans:[{id:'plan',state:'running'}],catalog:{hosts:[{id:'down',online:false}]},
    orcaSessions:[{host:'w',orcaSessionId:'s',updatedAt:now-3600000}]}
  const original=structuredClone(snap)
  const [part]=pc.collectActiveOverviewPartitions(snap,now,{groups:[{items:[{page}]}]})
  const overview=(await lan(snap)).activeOverview
  assert.equal(overview.count,part.roots.length)
  const rows=overview.parts[0].nodes
  assert.deepEqual(rows.map(n=>[n.id,n.parentId]),Array.from(pc.overviewPage(part).nodes,n=>[n.id,n.parentId??null]))
  assert.equal(rows.find(n=>n.id==='child').lastActivityAt,now-3600000)
  assert.deepEqual(rows.find(n=>n.id==='child').extraParentIds,['other'])
  assert.equal(rows.find(n=>n.id==='paused').queueCount,1)
  assert.equal(rows.find(n=>n.id==='question').hasPendingQuestion,true)
  assert.deepEqual(snap,original)
})

test('filter before walking edges, never expose ungranted pages, hidden links or queue and chat bodies',async()=>{
  const blocked=[{private:true},{hidden:true},{readOnly:true},{archived:true},{repoHidden:true},
    {kind:'resource'},{agent:'codex-native'},{orcaSessionId:'hidden-sid'}]
    .map((x,i)=>({id:'secret-'+i,title:'secret title',liveState:'working',...x}))
  const snap={pages:[{id:'p',nodes:[]},{id:'b',nodes:[
    ...blocked,{id:'ambiguous',title:'secret',liveState:'working'},{id:'ambiguous'},
    {id:'ok',parentId:'secret-0',extraParentIds:[...blocked.map(n=>n.id),'ambiguous','ok','other'],
      title:'/private/secret',messageQueue:[{text:'secret'}],lastAssistantMessage:'secret',prompt:'secret',
      orcaSessionId:'safe',liveState:'done',workDir:'/private/secret',steerTurnId:'secret'}]},
    {id:'dup',nodes:blocked},{id:'dup',nodes:blocked}],
    orcaSessions:[{orcaSessionId:'hidden-sid',private:true}]}
  for (const view of [await lan(snap),await cloud(snap,false)]) {
    assert.deepEqual(view.activeOverview,{count:0,parts:[]})
    assert.doesNotMatch(JSON.stringify(view),/secret|safe|ambiguous/)
  }
  assert.deepEqual((await cloud(snap)).activeOverview,{count:1,parts:[{pageId:'b',nodes:[
    {id:'ok',title:'未命名任务',parentId:null,extraParentIds:[],liveState:'done',hasPendingQuestion:false,
      lastActivityAt:0,queueCount:1,queuePaused:false,queueFailed:false,blocked:false,orcaSessionId:'safe'}]}]})
})

test('long active chains use one snapshot and keep the wire cost independent of message history',async()=>{
  let calls=0
  const nodes=Array.from({length:3000},(_,i)=>({id:'n'+i,parentId:'n'+(i-1),title:'task',lastAssistantMessage:'x'.repeat(4000)}))
  nodes.at(-1).liveState='working'
  const result=await cloudAction({pageId:'p',device,allPages:true},body,()=>{
    calls++
    return {pages:[{id:'p',nodes:[]},{id:'other',nodes}]}
  })
  assert.equal(calls,1)
  assert.equal(result.activeOverview.count,1)
  assert.equal(result.activeOverview.parts[0].nodes.length,3000)
  const flags=Buffer.byteLength(',"queuePaused":false,"queueFailed":false,"blocked":false')
  assert.ok(Buffer.byteLength(JSON.stringify(result))<600000+nodes.length*flags)
})

test('LAN and cloud overview expose only boolean queue and blocking flags matching the card',async()=>{
  const queue=[{text:'secret'}]
  const cases=[
    [{queuePaused:true},true,false,false],
    [{queueFailure:'secret'},false,true,false],
    [{messageQueue:[{sendError:'secret'}]},false,true,false],
    [{messageQueue:[{expectedSessionId:'secret'}]},false,true,false],
    [{sessionBlocked:true,sessionBlockReason:'secret'},false,false,true],
    [{sessionOccupied:true},false,false,true],
    [{executionUnconfirmed:true},false,false,true],
    [{liveState:'blocked'},false,false,true],
    [{},false,false,false]]
  const nodes=cases.map(([patch],i)=>({id:'n'+i,liveState:'done',messageQueue:queue,...patch}))
  const snap={pages:[{id:'p',nodes}]}
  for (const view of [await lan(snap),await cloud(snap,false),await cloud(snap)]) {
    const {count,parts}=view.activeOverview
    assert.equal(count,cases.length)
    assert.doesNotMatch(JSON.stringify(parts),/secret|messageQueue|queuePreview|sendError|sessionBlockReason/)
    const flags=n=>[n.queuePaused,n.queueFailed,n.blocked]
    for (const [i,row] of parts[0].nodes.entries()) {
      assert.deepEqual(flags(row),cases[i].slice(1))
      assert.deepEqual(flags(row),flags(view.pages[0].nodes[i]))
    }
    const paused=parts[0].nodes[0]
    assert.equal(paused.queueCount,1)
    assert.equal(paused.liveState,'done')
    assert.equal(paused.queuePaused,true)
  }
})
