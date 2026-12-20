import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {spawnSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'

const script=fileURLToPath(new URL('../scripts/plan-direct-migration.mjs',import.meta.url))
function fixture(t,host='local') {
  const home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'plan-direct-')))
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}))
  const out=path.join(home,'plan'),file=path.join(home,'snapshot'),mock=path.join(home,'mock.mjs')
  const device={id:host,online:true,directEngines:{codex:true,antigravity:true},
    directStatus:{codex:'unknown',antigravity:'ready'},
    directModels:{codex:[{id:'exact',label:'Model',efforts:['high']}],antigravity:[]}}
  const page={id:'p',projectHost:host,workDir:home,nodes:[]}
  const snap={catalog:{hosts:[device]},pages:[page],orcaSessions:[],hubConfig:{token:'private-marker'}}
  function add(change={},session={}) {
    const node={id:'n'+page.nodes.length,host,agent:'codex',model:'exact',effort:'high',
      prompt:'private-marker',title:'private-marker',orcaSessionId:randomUUID(),liveState:'done',...change}
    page.nodes.push(node)
    if (node.orcaSessionId && session) snap.orcaSessions.push({host,orcaSessionId:node.orcaSessionId,agent:node.agent,
      workDir:home,state:'done',lastPreview:'private-marker',...session})
    return node
  }
  fs.writeFileSync(mock,`
    import fs from 'node:fs'
    import assert from 'node:assert/strict'
    globalThis.fetch=async(url,options)=>{
      assert.equal(url,'http://127.0.0.1:18960/api/request')
      assert.equal(options.method,'POST')
      assert.equal(options.redirect,'error')
      assert.equal(options.headers.origin,new URL(url).origin)
      assert.deepEqual(JSON.parse(options.body),{name:'mindflow.getSnapshot',input:{host:'local',refreshDirect:true}})
      return Response.json({ok:true,output:JSON.parse(fs.readFileSync('snapshot','utf8'))})
    }`)
  function run({dashboard=false,fail=false}={}) {
    const data=JSON.stringify(snap)
    fs.writeFileSync(file,data)
    const args=['--import',mock,script,'--host',host,'--out',out,...(dashboard?[]:['--snapshot',file])]
    const result=spawnSync(process.execPath,args,{cwd:home,env:{HOME:home,PATH:'/usr/bin:/bin'},encoding:'utf8',timeout:8000})
    assert.equal(result.status,fail?1:0,result.stderr)
    assert.equal(fs.readFileSync(file,'utf8'),data)
    const log=result.stdout+result.stderr
    for (const secret of [home,'private-marker',...snap.orcaSessions.map(s=>s.orcaSessionId).filter(Boolean)])
      assert.ok(!log.includes(secret))
    if (!fail) return JSON.parse(result.stdout)
  }
  return {run,add,home,device,page,snap,out,read:()=>JSON.parse(fs.readFileSync(out)),sids:()=>JSON.parse(fs.readFileSync(out+'.sids'))}
}

test('Dashboard plan keeps exact choices, resolves cwd from the live session and omits unbound IDs',t=>{
  const f=fixture(t)
  const node=f.add({workDir:''})
  f.add({runtime:'orca',orcaSessionId:'',agent:'antigravity',model:'default',effort:'',liveState:'idle'})
  const stats=f.run({dashboard:true})
  assert.deepEqual(stats,{total:2,planned:2,bound:1,unbound:1,skipped:0,reasons:{}})
  assert.deepEqual(f.read(),{version:1,items:[
    {pageId:'p',nodeId:'n0',host:'local',sourceSid:node.orcaSessionId,agent:'codex',model:'exact',effort:'high',cwd:f.home},
    {pageId:'p',nodeId:'n1',host:'local',sourceSid:'',agent:'antigravity',model:'default',effort:'',cwd:f.home}
  ]})
  assert.deepEqual(f.sids(),[node.orcaSessionId])
  for (const file of [f.out,f.out+'.sids']) assert.equal(fs.statSync(file).mode&0o777,0o600)
})

test('busy, blocked, ambiguous, unverified and incompatible nodes never reach either output',t=>{
  const f=fixture(t)
  const kept=f.add()
  for (const change of [{kind:'resource'},{planId:'plan'},{parentPlanId:'plan'},{runtime:'direct'},
    {orcaSessionId:'11111111-1111-8111-8111-111111111111'},{orcaSessionId:'not-a-session-id'},{readOnly:true},
    {liveState:'working'},{liveState:'offline'},{sessionBlocked:true},{recovery:{state:'checking'}},
    {messageQueue:[{}]},{queuePaused:true},{queueFailure:'failed'},{hasPendingQuestion:true},{pendingApproval:{}},
    {launching:true},{working:true},{lastError:'failed'},{pendingQuestionTitle:'q'},
    {host:'wrong'},{launchedHost:'wrong'},{sessionHost:'wrong'},{launchedEffort:'low'},
    {model:'unlisted'},{effort:'low'},{agent:'native'},{workDir:'relative'},
    {workDir:f.home,workDirHost:'wrong'},{workDir:f.home+'/other'}]) f.add(change)
  for (const change of [null,{state:'working'},{state:'waiting'},{state:'blocked'},{state:'unknown'},
    {pendingQuestionKey:'q'},{hasPendingQueue:true},{sessionOccupied:true},{host:'other'},{agent:'antigravity'},
    {workDir:''},{workDir:f.home+'/absent'}]) f.add({},change)
  const dup=f.add()
  f.add({orcaSessionId:dup.orcaSessionId},null)
  f.add()
  f.snap.orcaSessions.push({...f.snap.orcaSessions.at(-1),host:'other'})
  const stats=f.run()
  assert.equal(stats.planned,1)
  assert.equal(stats.skipped,f.page.nodes.length-1)
  assert.equal(Object.values(stats.reasons).reduce((a,b)=>a+b,0),stats.skipped)
  assert.deepEqual(f.sids(),[kept.orcaSessionId])
  assert.deepEqual(f.read().items.map(i=>i.nodeId),[kept.id])
})

test('remote directories are device-scoped and unavailable catalogs cannot change a selection',t=>{
  const f=fixture(t,'worker')
  f.device.directStatus.antigravity='signed-out'
  f.add({agent:'antigravity',model:'default',effort:''})
  f.add({}, {workDir:'/remote/project'})
  f.page.projectHost='foreign'
  f.add({orcaSessionId:''})
  assert.equal(f.run().planned,1)
  assert.equal(f.read().items[0].cwd,'/remote/project')
})

test('a bridged Dashboard verifies its own worker’s empty task directories on disk',t=>{
  const f=fixture(t,'worker')
  Object.assign(f.snap,{hubMode:'remote-bridged',hubConfig:{workerId:'worker'}})
  f.add({orcaSessionId:'',workDir:f.home+'/absent'})
  f.add({orcaSessionId:'',workDir:f.home})
  assert.equal(f.run().unbound,1)
  assert.equal(f.read().items[0].nodeId,'n1')
  assert.deepEqual(f.sids(),[])
})

test('stale snapshots, offline hosts and output collisions leave existing paths untouched',t=>{
  const f=fixture(t)
  f.add()
  f.snap.remoteUnavailable=true
  f.run({fail:true})
  delete f.snap.remoteUnavailable
  f.device.online=false
  f.run({fail:true})
  f.device.online=true
  assert.equal(fs.existsSync(f.out),false)
  fs.writeFileSync(f.out,'original')
  f.run({fail:true})
  assert.equal(fs.readFileSync(f.out,'utf8'),'original')
  assert.equal(fs.existsSync(f.out+'.sids'),false)
  fs.unlinkSync(f.out)
  fs.symlinkSync('missing',f.out+'.sids')
  f.run({fail:true})
  assert.equal(fs.existsSync(f.out),false)
  assert.equal(fs.readlinkSync(f.out+'.sids'),'missing')
})
