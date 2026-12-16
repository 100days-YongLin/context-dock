import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {once} from 'node:events'
import {createStandaloneHub} from '../mindflow-hub/server.mjs'
import {mergePage,mergedDestination,visibleProjects} from '../mindflow-hub/merge-page.mjs'
import {fallbackParent,resolveNodeTeam} from '../mindflow-hub/team.mjs'

process.env.CONTEXT_DOCK_DISABLE_ORCA_DB='1'
process.env.ORCA_CLI_COMMAND='/nonexistent/orca'
const input={op:'mergePage',pageId:'a',targetPageId:'b'}
function fixture(t,host='local') {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'merge-page-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  const pages=['a','b'].map(id=>{
    const workDir=path.join(dir,id)
    fs.mkdirSync(workDir)
    fs.writeFileSync(path.join(workDir,'keep'),id)
    return {id,title:id,workDir,projectHost:host,selectedNodeId:id,dismissedSessions:['old-'+id],
      nodes:[{id,title:id,host,orcaSessionId:'sid-'+id,launchedHost:host}]}
  })
  pages[0].nodes[0].upstreamIds=['r']
  pages[0].nodes.push({id:'r',kind:'resource',anchorTaskId:'a',resourceType:'document',title:'ref'})
  for(let i=0;i<5;i++) pages[0].nodes.push({id:'child'+i,parentId:'a',host,inputs:[],outputs:[]})
  Object.assign(pages[0].nodes[2],{workDir:'/other',host:'other',workDirHost:'other',offset:{x:13,y:-50}})
  pages[1].nodes[0].offset={x:120,y:226}
  const projects=pages.map(({id,workDir})=>({id,title:id,hostId:host,groupId:'g',workDir}))
  const state={pages,activePageId:'a',selectedNodeId:'a',botDeliveryLedger:{'["a","a","bot"]':{status:'done'}}}
  const file=path.join(dir,host==='local'?'mindflow.json':'hub-state.json')
  fs.writeFileSync(file,JSON.stringify(state))
  return {state,dir,file,projects,read:()=>JSON.parse(fs.readFileSync(file,'utf8'))}
}

function verify(snapshot,{projects,read}) {
  assert.equal(snapshot.activePageId,'b')
  assert.equal(snapshot.selectedNodeId,'b')
  assert.equal(snapshot.pages.length,1)
  const [page]=snapshot.pages
  assert.equal(page.nodes.length,8)
  assert.equal(page.workDir,projects[1].workDir)
  const [b,a,r,child]=page.nodes
  assert.deepEqual(b.offset,{x:120,y:226})
  assert.deepEqual(a.offset,{x:0,y:276})
  assert.deepEqual(child.offset,{x:13,y:226})
  assert.equal(child.parentId,'a')
  assert.equal(child.workDir,'/other')
  assert.equal(child.host,'other')
  assert.equal(child.workDirHost,'other')
  assert.deepEqual(a.upstreamIds,[r.id])
  assert.equal(r.anchorTaskId,a.id)
  assert.equal(a.workDir,projects[0].workDir)
  assert.equal(a.host,projects[0].hostId)
  assert.equal(a.orcaSessionId,'sid-a')
  assert.equal(b.orcaSessionId,'sid-b')
  assert.ok(!a.parentId && !b.parentId)
  assert.equal(resolveNodeTeam(snapshot,{workDir:a.workDir}).selfNode.id,'a')
  assert.equal(fallbackParent(page,new Map(),a.workDir).id,'a')
  for (const p of projects) assert.equal(fs.readFileSync(path.join(p.workDir,'keep'),'utf8'),p.id)
  assert.deepEqual(read().pages[0].dismissedSessions,['old-b','old-a'])
  assert.deepEqual(read().botDeliveryLedger,{'["b","a","bot"]':{status:'done'}})
}

async function hub(t,dir) {
  const {server,buildSnapshot}=createStandaloneHub({dataDir:dir,authToken:'test'})
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(()=>{server.closeAllConnections();server.close()})
  const api=async(route,body)=>(await fetch('http://127.0.0.1:'+server.address().port+'/api/'+route,{
    method:'POST',headers:{Authorization:'Bearer test','Content-Type':'application/json'},
    body:JSON.stringify(body),signal:AbortSignal.timeout(4000)
  })).json()
  return {buildSnapshot,beat:body=>api('worker/heartbeat',{workerId:'mac',...body}),
    mutate:input=>api('request',{name:'mindflow.mutate',input})}
}

test('Hub preserves 7+1 across heartbeat, restart, and reopening the original project',async t=>{
  const f=fixture(t,'mac'), h=await hub(t,f.dir)
  const {projects}=f
  await h.beat({projects,agents:[{orcaSessionId:'sid-b',state:'working'}]})
  const before=fs.readFileSync(f.file)
  assert.match((await h.mutate(input)).error,/运行/)
  assert.deepEqual(fs.readFileSync(f.file),before)
  await h.beat({projects,agents:[]})
  const result=await h.mutate(input)
  assert.ok(result.output,result.error)
  verify(result.output,f)
  const agents=[{orcaSessionId:'sid-a',parentSessionId:'sid-b',state:'idle'}]
  await h.beat({projects,agents})
  verify(h.buildSnapshot(),f)
  const snap=createStandaloneHub({dataDir:f.dir}).buildSnapshot()
  assert.deepEqual(snap.catalog.projects.map(p=>p.id),['b'])
  assert.equal(snap.pages[0].nodes.length,8)
  const reopened=await h.mutate({op:'addPage',host:'mac',reuseProject:true,workDir:projects[0].workDir+'/'})
  assert.equal(reopened.output.pages.length,1)
  assert.equal(reopened.output.activePageId,'b')
  assert.match((await h.mutate(input)).error,/工作区/)
})

test('local merge is atomic, checks draft plans, and does not recreate a page',async t=>{
  const f=fixture(t)
  const cli=path.join(f.dir,'mock-orca')
  const repos=f.projects.map(p=>({id:p.id,path:p.workDir}))
  fs.writeFileSync(cli+'.repos',JSON.stringify({repos}))
  fs.writeFileSync(cli,`#!/bin/sh
case "$1 $2" in
  "repo list") cat "$0.repos" ;;
  "agent list") if test -f "$0.pending"; then echo '{"agents":[{"orcaSessionId":"sid-a","state":"idle","hasPendingQuestion":true}]}'; else echo '{}'; fi ;;
  *) echo '{}' ;;
esac`,{mode:0o700})
  process.env.ORCA_CLI_COMMAND=cli
  const {mutateMindflowGraph,getMindflowSnapshot}=await import('../context-dock-plugin/src/mindflow-core.mjs')
  const run=payload=>mutateMindflowGraph(f.dir,{op:payload.op,payload})
  const plans=path.join(f.dir,'plans.json')
  const before=fs.readFileSync(f.file)
  fs.writeFileSync(plans,JSON.stringify({plans:[{pageId:'b',state:'draft'}]}))
  await assert.rejects(run(input),/计划/)
  assert.deepEqual(fs.readFileSync(f.file),before)
  fs.writeFileSync(plans,JSON.stringify({plans:[]}))
  const pending=cli+'.pending'
  fs.writeFileSync(pending,'')
  await assert.rejects(run(input),/审批/)
  assert.deepEqual(fs.readFileSync(f.file),before)
  fs.unlinkSync(pending)
  verify(await run(input),f)
  const reloaded=await getMindflowSnapshot(f.dir,{forceCatalog:true})
  verify(reloaded,f)
  assert.deepEqual(reloaded.catalog.projects.map(p=>p.id),['b'])
  const reopened=await run({op:'addPage',reuseProject:true,workDir:f.projects[0].workDir})
  assert.equal(reopened.pages.length,1)
})

test('protect both sides before moving anything',t=>{
  const {state}=fixture(t)
  for (const [index,patch,context={}] of [
    [1,{id:'child1'}],[0,{orcaSessionId:'sid-b'}],[0,{parentId:'b'}],
    [0,{messageQueue:[{id:'m'}],queuePaused:true}],[1,{hasPendingQuestion:true}],
    [0,{planId:'p'}],[1,{parentPlanId:'p'}],[0,{planStepState:'sending'}],
    [0,{}, {locks:new Set(['b::b'])}],[1,{}, {live:new Map([['sid-a',{state:'waiting'}]])}],
    [1,{}, {live:new Map([['sid-b',{hasPendingApproval:true}]])}]
  ]) {
    const copy=structuredClone(state)
    Object.assign(copy.pages[index].nodes[0],patch)
    const before=structuredClone(copy)
    assert.throws(()=>mergePage(copy,input,context))
    assert.deepEqual(copy,before)
  }
  for (const targetPageId of ['a','missing','']) assert.throws(()=>mergePage(state,{...input,targetPageId}))
})

test('effective groups, reverse direction, host-scoped redirects and chained merges',t=>{
  const {state,projects}=fixture(t,'mac')
  projects[1].groupId='different'
  assert.throws(()=>mergePage(state,input,{projects}),/分组/)
  state.customGroups=[{id:'same'}]
  state.tabGroups={'project:["mac","a"]':'custom:same','project:["mac","b"]':'custom:same'}
  mergePage(state,{pageId:'b',targetPageId:'a'},{projects})
  assert.equal(state.pages[0].nodes.length,8)
  assert.deepEqual(state.pages[0].nodes.at(-1).offset,{x:120,y:226})
  assert.equal(state.tabGroups['project:["mac","b"]'],undefined)
  state.pages.push({id:'c',workDir:'/c',nodes:[]})
  state.tabGroups['page:c']='custom:same'
  mergePage(state,{pageId:'a',targetPageId:'c'},{projects:visibleProjects(state,projects)})
  for (const p of projects) assert.equal(mergedDestination(state,'mac',p.workDir).id,'c')
  assert.deepEqual(visibleProjects(state,[...projects,{...projects[0],hostId:'other'}]).map(p=>p.hostId),['other'])
})

test('worker bootstrap cannot replace a merged default canvas',async t=>{
  const f=fixture(t,'mac')
  const [source,target]=f.state.pages
  target.id='page_default'
  target.workDir=''
  fs.writeFileSync(f.file,JSON.stringify(f.state))
  const h=await hub(t,f.dir)
  const res=await h.mutate({...input,targetPageId:target.id})
  assert.ok(res.output,res.error)
  await h.beat({seedPages:[source],projects:f.projects})
  const snap=h.buildSnapshot()
  assert.equal(snap.pages[0].id,target.id)
  assert.equal(snap.pages[0].nodes.length,8)
  assert.deepEqual(snap.catalog.projects.map(p=>p.id),['b'])
})
