import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {createHash} from 'node:crypto'
import {hubProjects,sourceOf} from '../mindflow-hub/hub-projects.mjs'
import {hubExecution} from '../mindflow-hub/hub-execution.mjs'
import {hubAccess} from '../mindflow-hub/hub-access.mjs'
import {createProjectHistory} from '../mindflow-hub/project-history.mjs'

const host='macbook-pro',mini='mini'
const sha=s=>createHash('sha256').update(s,'utf8').digest('hex')
function fixture(t){
  const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'history-grants-'))
  t.after(()=>fs.rmSync(dataDir,{recursive:true,force:true}))
  const root=path.join(dataDir,'local-history-grants')
  fs.mkdirSync(root,{mode:0o700})
  const nodes=['one','two','three'].map(id=>({id,host,launchedHost:host,workDirHost:host,
    agent:'codex',orcaSessionId:'old-'+id,runtime:'orca'}))
  const page={id:'board',projectHost:host,nodes}
  const st={pages:[page],sessionProgress:{}}
  const history=createProjectHistory({dataDir})
  const workers=new Map([host,mini].map(id=>[id,{id,agents:[],queueRows:new Map(),historyOnly:true,
    accessMode:'default',snapshotProjects:[],projects:[],directEngines:{codex:true},
    directStatus:{codex:'ready'},directModels:{codex:[{id:'example',efforts:[],isDefault:true}]}}]))
  const args={dataDir,nativeOnly:true,workers,fresh:Boolean,online:Boolean,read:()=>structuredClone(st),
    save:()=>assert.fail('unexpected write'),dispatch:()=>assert.fail('unexpected dispatch'),changed:()=>{}}
  const projects=hubProjects(args)
  const execution=hubExecution({...args,projects,defaultWorker:host,locked:()=>false,access:hubAccess(args)})
  const cards=nodes.map((n,i)=>{
    const source=sourceOf(page,n),{pageId,nodeId,orcaSessionId}=source
    const progress=JSON.stringify([host,orcaSessionId])
    st.sessionProgress[progress]={state:'done'}
    const file=i===0?path.join(dataDir,'local-history-grant.json'):
      path.join(root,sha(JSON.stringify([pageId,nodeId,host,orcaSessionId]))+'.json')
    const workDir='/fixture/'+nodeId
    if (!i) n.workDir=workDir
    const grant={version:i?2:1,...source,workDir,...(i && {workDirVerifiedBy:host})}
    const archive=()=>{
      history.record(source,{orcaSessionId,state:'done',epoch:1,updatedAt:10,
        entries:[{kind:'message',role:'user',ordinal:1,text:'虚构历史 '+nodeId}]})
      grant.historyHash=sha(history.handoff(source))
    }
    const install=(patch={})=>fs.writeFileSync(file,JSON.stringify({...grant,...patch}),{mode:0o600})
    const query={pageId,nodeId,expectedSessionId:orcaSessionId}
    const options=()=>execution.action(query,false).workers.map(w=>w.workerId)
    const preview=()=>execution.publicNode(n,st,page)
    const pin=()=>{
      const copy=structuredClone(st)
      const p=copy.pages[0],node=p.nodes[i]
      execution.prepare(copy,p,node,{...query,promptOverride:'fixture'})
      return node.executionTarget
    }
    return {n,archive,install,grant,file,options,preview,pin,query,progress}
  })
  return {cards,root,st,page,execution,workers}
}

test('single and scoped grants coexist, with independent revocation and no client-supplied paths',t=>{
  const {cards,execution}=fixture(t)
  const [a,b,c]=cards
  for (const item of cards) {
    item.archive()
    assert.deepEqual(item.options(),[])
    item.install()
    assert.deepEqual(item.options(),[host])
    assert.equal(item.pin().workDir,item.grant.workDir)
    assert.equal(item.pin().localOnly,true)
    assert.equal(item.preview().executionWorkerId,host)
    assert.equal(item.preview().historyHash,undefined)
  }
  assert.equal(b.n.workDir,undefined)
  assert.equal(b.preview().workDir,undefined)
  assert.throws(()=>execution.action({...b.query,workDir:b.grant.workDir},false))
  assert.throws(()=>execution.action({...b.query,workerId:mini,model:'default'},true))
  fs.unlinkSync(b.file)
  assert.throws(b.pin)
  assert.deepEqual(a.options(),[host])
  assert.deepEqual(c.options(),[host])
  fs.copyFileSync(c.file,b.file)
  assert.deepEqual(b.options(),[])
  assert.deepEqual(c.options(),[host])
})

test('missing archive, unverified directory, stale source and missing idle evidence fail closed',t=>{
  const {cards:[a,b],page,st,workers}=fixture(t)
  b.install({historyHash:'a'.repeat(64)})
  assert.deepEqual(b.options(),[])
  b.archive()
  for (const patch of [{workDirVerifiedBy:undefined},{workDirVerifiedBy:mini},{version:1},
    {pageId:'other'},{nodeId:'other'},{host:mini},{orcaSessionId:'other'},{historyHash:'0'.repeat(64)},
    {workDir:'/'},{workDir:'relative'},{workDir:'/a/../b'},{workDir:'/a\n'},{extra:true}]) {
    b.install(patch)
    assert.deepEqual(b.options(),[])
  }
  b.install()
  assert.deepEqual(b.options(),[host])
  page.workDir='/different'
  assert.throws(b.pin)
  delete page.workDir
  st.sessionProgress[b.progress].state='working'
  assert.throws(b.pin)
  delete st.sessionProgress[b.progress]
  assert.throws(b.pin)
  st.sessionProgress[b.progress]={state:'done'}
  workers.get(mini).agents.push({orcaSessionId:b.n.orcaSessionId})
  assert.throws(b.pin)
  workers.get(mini).agents=[]
  assert.equal(b.pin().workDir,b.grant.workDir)
  a.archive()
  a.install()
  delete a.n.workDir
  assert.throws(a.pin)
})

test('scoped grants require private ownership modes and reject file and directory links',t=>{
  const {cards:[a,b],root}=fixture(t)
  a.archive()
  a.install()
  b.archive()
  b.install()
  fs.chmodSync(root,0o755)
  assert.throws(b.pin)
  assert.equal(a.pin().workDir,a.grant.workDir)
  fs.chmodSync(root,0o700)
  fs.chmodSync(b.file,0o644)
  assert.throws(b.pin)
  fs.chmodSync(b.file,0o600)
  fs.linkSync(b.file,b.file+'.backup')
  assert.throws(b.pin)
  fs.unlinkSync(b.file)
  fs.symlinkSync(b.file+'.backup',b.file)
  assert.throws(b.pin)
  fs.unlinkSync(b.file)
  fs.renameSync(b.file+'.backup',b.file)
  assert.equal(b.pin().workDir,b.grant.workDir)
  fs.renameSync(root,root+'.backup')
  fs.symlinkSync(root+'.backup',root)
  assert.throws(b.pin)
})
