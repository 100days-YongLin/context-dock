import test from 'node:test'
import assert from 'node:assert/strict'
import {once} from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import {createStandaloneHub} from '../mindflow-hub/server.mjs'

const host='macbook-pro'
const opaque=n=>'mf-'+n.repeat(24)
const key=id=>'project:'+JSON.stringify([host,id])
const source=name=>fs.readFileSync(new URL('../mindflow-ui/'+name+'.js',import.meta.url),'utf8')
const pc=vm.runInNewContext(source('projects')+'\nprojectGroups')
const items=snap=>Array.from(pc(snap)).flatMap(g=>Array.from(g.items))
const project=(id,workDir,title=id)=>({id,workDir,title,hostId:host,hostLabel:'测试电脑'})
const page=(id,workDir,title)=>({id,workDir,title,projectHost:host,nodes:[]})

test('PC chooses readable titles without changing native routing keys, aliases or page ownership',()=>{
  const a=opaque('a'),b=opaque('b')
  const snap={
    pages:[page('one','/fixture/one','主画布'),page('free','/fixture/独立画布',opaque('c'))],
    catalog:{projects:[project(a,'/fixture/one'),project(b,'/fixture/分支乙'),
      {...project('repo','/fixture/three',opaque('d')),fullName:'中文项目'},
      project('normal','/fixture/four','mf-公开样例')]},
    tabOrders:{['items:'+JSON.stringify([host,''])]:[key(b),key(a)]}
  }
  const before=structuredClone(snap)
  const rows=items(snap)
  assert.deepEqual(rows.map(i=>i.label),['分支乙','主画布','中文项目','mf-公开样例','独立画布'])
  assert.deepEqual(rows.slice(0,2).map(i=>i.editKey),[key(b),key(a)])
  assert.equal(rows[1].page,snap.pages[0])
  assert.deepEqual(snap,before)
  snap.tabLabels={[key(a)]:'自定义别名'}
  assert.equal(items(snap).find(i=>i.editKey===key(a)).label,'自定义别名')
})

test('PC disambiguates duplicate worktrees without displaying an opaque parent or group name',()=>{
  const projects=['a','b'].map(n=>({...project(opaque(n),'/fixture/'+opaque(n)+'/同名','同名'),
    groupName:opaque('f')}))
  const groups=pc({catalog:{projects},pages:[]})
  const labels=Array.from(groups[0].items,i=>i.label)
  assert.equal(new Set(labels).size,2)
  assert.doesNotMatch([groups[0].label,...labels].join(' '),/mf-[a-f0-9]{24}/i)
})

test('opening a catalog-only tab uses its readable title with the original host and path',()=>{
  const calls=[],noop=()=>{}
  const ctx=vm.createContext({ui:{},activePage:()=>({id:'home'}),byId:()=>({}),
    closePopMenu:noop,closeInspector:noop,renderChrome:noop,
    callHub:(name,input)=>{calls.push({name,...input});return new Promise(()=>{})}})
  const open=vm.runInContext(source('projects')+'\nopenProject',ctx)
  const workDir='/fixture/样例分支'
  open(items({pages:[],catalog:{projects:[project(opaque('a'),workDir)]}})[0])
  assert.deepEqual(calls,[{name:'mindflow.mutate',op:'addPage',reuseProject:true,title:'样例分支',workDir,host}])
})

// A pre-migration catalog contains two worktrees but only one has an open page.
// An older native Worker advertises its grant as both the ID and the title.
test('native heartbeat keeps the worktree catalog visible across refresh and Hub restart',async t=>{
  const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'pc-catalog-'))
  const file=path.join(dataDir,'hub-state.json')
  const dir='/fixture/根目录',branch='/fixture/功能分支'
  const projects=[{id:'main',title:'研发主树',workDir:dir},{id:'feature',title:'功能分支',workDir:branch}]
    .map((p,i)=>({...p,groupId:'research',groupName:'项目组',groupOrder:1,projectOrder:i}))
  fs.writeFileSync(file,JSON.stringify({pages:[page('one',dir,'研发主树')],activePageId:'one',
    knownWorkers:{[host]:{label:'测试电脑',projects}}}))
  const start=()=>createStandaloneHub({dataDir,authToken:'fixture',nativeOnly:true,defaultWorker:host})
  const {server,buildSnapshot}=start()
  t.after(async()=>{
    server.closeAllConnections()
    await new Promise(resolve=>server.close(resolve))
    fs.rmSync(dataDir,{recursive:true,force:true})
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  const view=snap=>Array.from(pc(snap),g=>[g.label,Array.from(g.items,i=>[i.label,i.dir,i.page?.id])])
  const before=view(buildSnapshot())
  assert.deepEqual(before,[['项目组',[['研发主树',dir,'one'],['功能分支',branch,undefined]]]])
  const id=opaque('c')
  for (let i=0;i<2;i++) {
    const response=await fetch('http://127.0.0.1:'+server.address().port+'/api/worker/heartbeat',{
      method:'POST',headers:{authorization:'Bearer fixture'},signal:AbortSignal.timeout(5000),
      body:JSON.stringify({workerId:host,label:'测试电脑',agents:[],projects:[{id,title:id,workDir:dir}],
        capabilities:{nativeOnly:true,orcaAvailable:false,snapshotProjects:[id],projectSync:true}})})
    const result=await response.json()
    assert.equal(result.ok,true,result.error)
    assert.deepEqual(result.projectSync || [],[])
    const snap=buildSnapshot()
    assert.deepEqual(view(snap),before)
    assert.equal(snap.pages.length,1)
    assert.equal(items(snap).find(i=>i.dir===dir).project.id,id)
  }
  assert.deepEqual(view(start().buildSnapshot()),before)
})
