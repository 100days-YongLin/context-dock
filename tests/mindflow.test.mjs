import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { once } from 'node:events'
import { createStandaloneHub } from '../mindflow-hub/server.mjs'
import * as vault from '../context-dock-plugin/src/vault-core.mjs'

process.env.CONTEXT_DOCK_DISABLE_ORCA_DB = '1'
process.env.ORCA_CLI_COMMAND = '/nonexistent/orca'
const { mutateMindflowGraph } = await import('../context-dock-plugin/src/mindflow-core.mjs')

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'mindflow-'))
  t.after(() => fs.rmSync(dir,{recursive:true,force:true}))
  return dir
}

test('sessions in one project read and archive to the same explicit tab', t => {
  const dir = fixture(t)
  for (const tabId of ['a','b']) {
    const nodeId = vault.ensureSessionNode(dir,{tabId,workDir:dir})
    vault.upsertMarkdownContext(dir,{nodeId,title:'rule',content:tabId})
  }
  for (const tabId of ['b','a']) {
    const opts = {tabId,cwd:dir}
    const read = vault.compileActiveContext(dir,opts)
    assert.deepEqual(read.mdSections.filter(m => m.title === 'rule').map(m => m.content.trim()),[tabId])
    assert.equal(vault.recordTaskOutput(dir,opts).nodeId,'session/'+tabId)
  }
})

test('local branch inherits the same archived outputs shown on its parent', async t => {
  const dir = fixture(t)
  vault.recordTaskOutput(dir,{nodeId:'session/structured-agent-session-a',title:'sample',summary:'handoff'})
  const page = {id:'p',nodes:[{id:'parent',orcaSessionId:'a',inputs:[],outputs:[]}]}
  fs.writeFileSync(path.join(dir,'mindflow.json'),JSON.stringify({pages:[page],activePageId:'p'}))
  const snap = await mutateMindflowGraph(dir,{op:'addNode',payload:{pageId:'p',parentId:'parent'}})
  const [parent,child] = snap.pages[0].nodes
  assert.equal(child.inputs.length,1)
  assert.equal(child.inputs[0].filePath,parent.outputs[0].filePath)
  assert.equal(child.inputs[0].content,'handoff')
  assert.equal(parent.outputs[0].title,'sample')
  assert.equal(child.inputs[0].title,'sample')
})

async function hub(t,dir=fixture(t)) {
  const {server,buildSnapshot} = createStandaloneHub({dataDir:dir,authToken:'test'})
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(() => {server.closeAllConnections();server.close()})
  async function api(route,body) {
    const res = await fetch('http://127.0.0.1:'+server.address().port+'/api/'+route,{
      method:body?'POST':'GET',body:JSON.stringify(body),
      headers:{Authorization:'Bearer test','Content-Type':'application/json'},signal:AbortSignal.timeout(4000)
    })
    return res.json()
  }
  return {dir,buildSnapshot,api,server}
}

test('old shelf survives upgrade and an empty worker heartbeat', async t => {
  const {dir,api,buildSnapshot} = await hub(t)
  const data = {pages:buildSnapshot().pages,shelf:[{key:'old',title:'legacy'}]}
  fs.writeFileSync(path.join(dir,'hub-state.json'),JSON.stringify(data))
  await api('worker/heartbeat',{workerId:'a',shelf:[],shelfAuthoritative:true})
  assert.equal(buildSnapshot().shelf[0].key,'old')
})

test('Hub dispatch, concurrent click rejection, output sync and machine handoff', async t => {
  const {api,buildSnapshot} = await hub(t)
  const beat = (workerId,extra={}) => api('worker/heartbeat',{workerId,...extra})
  await beat('a')
  await beat('b')
  const ids = {pageId:'page_default',nodeId:'node_root_1'}
  const run = () => api('request',{name:'mindflow.runNode',input:{...ids,promptOverride:'test'}})
  for (const workerId of ['a','b']) {
    const pending = run()
    const {jobs:[job]} = await api('worker/poll?workerId='+workerId)
    assert.equal(job.payload.modelChanged,workerId==='b')
    assert.equal((await run()).ok,false)
    await api('worker/result',{jobId:job.jobId,result:{workerId,orcaSessionId:'s'+workerId}})
    assert.equal((await pending).output.pages[0].nodes[0].orcaSessionId,'s'+workerId)
    if (workerId === 'a') {
      await beat('a',{agents:[{orcaSessionId:'sa',lastAssistantMessage:'done'}],outputsBySession:{sa:[{title:'report'}]}})
      assert.equal(buildSnapshot().pages[0].nodes[0].outputs.length,1)
      await api('request',{name:'mindflow.mutate',input:{...ids,op:'updateNode',host:'b'}})
    } else assert.equal(job.payload.node.lastAssistantMessage,'done')
  }
})

test('explicit unavailable machine remains selected and cannot silently fall back', async t => {
  const {api,buildSnapshot} = await hub(t)
  const ids = {pageId:'page_default',nodeId:'node_root_1'}
  await api('worker/heartbeat',{workerId:'online'})
  await api('request',{name:'mindflow.mutate',input:{...ids,op:'updateNode',host:'offline'}})
  assert.equal(buildSnapshot().pages[0].nodes[0].host,'offline')
  const res = await api('request',{name:'mindflow.runNode',input:{...ids,promptOverride:'test'}})
  assert.equal(res.ok,false)
  assert.match(res.error,/离线/)
  assert.deepEqual((await api('worker/heartbeat',{workerId:'online'})).jobs,[])
})

for (const mode of ['local','hub']) {
  test(mode+': drag, reorder and reset preserve hierarchy and session',async t => {
    const data = {pages:[{id:'p',nodes:[
      {id:'root',parentId:null,outputs:[]},
      {id:'a',parentId:'root',orcaSessionId:'s',inputs:[{id:'keep'}]},
      {id:'b',parentId:'root'}
    ]}],activePageId:'p'}
    const remote = mode === 'hub' ? await hub(t) : null
    const dir = remote?.dir || fixture(t)
    const file = path.join(dir,remote?'hub-state.json':'mindflow.json')
    fs.writeFileSync(file,JSON.stringify(data))
    async function move(change) {
      const payload = {pageId:'p',nodeId:'a',...change}
      if (remote) {
        const res = await remote.api('request',{name:'mindflow.mutate',input:{op:'layout',...payload}})
        if (!res.ok) throw Error(res.error)
      } else await mutateMindflowGraph(dir,{op:'layout',payload})
      return JSON.parse(fs.readFileSync(file)).pages[0].nodes
    }
    await move({x:90,y:-51})
    const sorted = await move({siblingId:'b',after:true})
    assert.deepEqual(sorted.map(n=>n.id),['root','b','a'])
    assert.deepEqual(sorted[2],{...data.pages[0].nodes[1],offset:{x:90,y:-51}})
    await assert.rejects(move({siblingId:'root'}),/同一父任务/)
    await assert.rejects(move({x:'bad',y:1}),/无效/)
    assert.deepEqual((await move({reset:true}))[2],data.pages[0].nodes[1])
  })
}

test('Orca index keeps empty structured chats without duplicating a live session', async () => {
  const { indexOrca } = await import('../context-dock-plugin/src/orca-index.mjs')
  const tabs = ['a','b'].map(id => ({id:'structured-agent-session-'+id,
    contentType:'agent-session',label:'Chat '+id,agentSessionAgent:'codex'}))
  const rows = ['repo','hidden'].map(id => ({domain:'workspaceSession',
    part_key:JSON.stringify(['unifiedTabs',id+'::/sample']),payload:JSON.stringify(tabs)}))
  const index = await indexOrca([{id:'repo'}],[{orcaSessionId:'a',state:'working'}],rows)
  assert.deepEqual(index.agents.map(a=>[a.orcaSessionId,a.state,a.worktreeId]),
    [['a','working','repo::/sample'],['b','idle','repo::/sample']])
})

test('project sessions beyond 25 survive, and opening twice keeps the same task',async t => {
  const {api,buildSnapshot} = await hub(t)
  const agents = Array.from({length:35},(_,i)=>({orcaSessionId:'s'+i,agent:'codex',
    title:'sample '+i,worktreeId:i===34?'p::/target':'q::/elsewhere',updatedAt:100-i}))
  await api('worker/heartbeat',{workerId:'mac',agents,projects:[{title:'target',workDir:'/target'}]})
  const s = buildSnapshot().orcaSessions.find(a=>a.workDir==='/target')
  assert.equal(s.orcaSessionId,'s34')
  for (let i=0;i<2;i++) {
    const res = await api('request',{name:'mindflow.mutate',input:{...s,op:'importSession',pageId:'page_default'}})
    assert.equal(res.ok,true)
    assert.equal(res.output.pages[0].nodes.length,2)
    assert.equal(res.output.pages[0].nodes[1].orcaSessionId,'s34')
    assert.equal(res.output.orcaSessions.length,35)
  }
})

test('project catalog survives Hub restart and opening a project twice reuses its page',async t=>{
  const {api,dir,buildSnapshot}=await hub(t)
  const project={id:'repo',groupName:'研发',groupOrder:3,projectOrder:2,title:'项目',workDir:'/work/app'}
  await api('worker/heartbeat',{workerId:'mac',projects:[project]})
  const afterRestart=createStandaloneHub({dataDir:dir}).buildSnapshot()
  assert.equal(afterRestart.catalog.projects[0].groupName,'研发')
  assert.equal(afterRestart.catalog.projects[0].hostOnline,false)
  const open=host=>api('request',{name:'mindflow.mutate',input:{op:'addPage',reuseProject:true,workDir:project.workDir,host}})
  const page=await open('mac')
  const count=buildSnapshot().pages.length
  assert.equal((await open('mac')).output.activePageId,page.output.activePageId)
  assert.equal(buildSnapshot().pages.length,count)
  await open('second')
  assert.equal(buildSnapshot().pages.length,count+1)
})

test('local folder workspaces keep group and tab identity, excluding archived and remote folders',async()=>{
  const {indexOrca}=await import('../context-dock-plugin/src/orca-index.mjs')
  const folder={id:'f',projectGroupId:'g',folderPath:'/course',name:'课程'}
  const rows=[
    {domain:'workspaceSession',part_key:'["unifiedTabs","folder:f"]',
      payload:'[{"id":"structured-agent-session-s","contentType":"agent-session"}]'},
    {domain:'projectGroups',payload:'[{"id":"g","name":"教学"}]'},
    {domain:'folderWorkspaces',payload:JSON.stringify([folder,
      {...folder,id:'a',isArchived:true},{...folder,id:'b',connectionId:'remote'}])}
  ]
  const {projects,agents}=await indexOrca([],[],rows)
  assert.deepEqual(projects.map(p=>[p.id,p.groupName,p.workDir]),[['folder:f','教学','/course']])
  assert.equal(agents[0].folderPath,'/course')
})

test('imported worktree and its child dispatch in the directory reported by Orca',async t=>{
  const {api}=await hub(t)
  const pageId='page_default'
  const agent={orcaSessionId:'s',worktreeId:'repo::/branch::workspace:1'}
  await api('worker/heartbeat',{workerId:'mac',agents:[agent]})
  const change=async input=>(await api('request',{name:'mindflow.mutate',input:{pageId,...input}})).output.pages[0].nodes.at(-1)
  const parent=await change({op:'importSession',orcaSessionId:'s',workDir:'/incorrect'})
  const child=await change({op:'addNode',parentId:parent.id})
  for(const node of [parent,child]){
    assert.equal(node.workDir,'/branch')
    const pending=api('request',{name:'mindflow.runNode',input:{pageId,nodeId:node.id,promptOverride:'test'}})
    const {jobs:[job]}=await api('worker/poll?workerId=mac')
    assert.equal(job.payload.workDir,'/branch')
    await api('worker/result',{jobId:job.jobId,result:{delivery:'confirmed',workerId:'mac',orcaSessionId:node.orcaSessionId||'child'}})
    assert.equal((await pending).ok,true)
  }
})

test('Mini can launch without source machine, with explicit project and device-specific model',async t=>{
  const {api,dir,buildSnapshot}=await hub(t)
  const ids={pageId:'p',nodeId:'n'}
  const old={id:'n',agent:'codex',model:'new',host:'mini',orcaSessionId:'old',launchedHost:'laptop',launchedModel:'new'}
  fs.writeFileSync(path.join(dir,'hub-state.json'),JSON.stringify({activePageId:'p',pages:[{id:'p',projectHost:'laptop',workDir:'/laptop',nodes:[old]}]}))
  await api('worker/heartbeat',{workerId:'mini',projects:[{workDir:'/mini',title:'test'}],models:[{value:'codex::sol'}]})
  const run=targetWorkDir=>api('request',{name:'mindflow.runNode',input:{...ids,targetWorkDir,promptOverride:'demo'}})
  assert.equal(buildSnapshot().pages[0].nodes[0].launchOptions.modelMissing,true)
  assert.match((await run('/mini')).error,/模型/)
  await api('request',{name:'mindflow.mutate',input:{...ids,op:'updateNode',model:'sol'}})
  assert.match((await run('/laptop')).error,/项目/)
  for(const ok of [false,true]){
    const pending=run('/mini')
    const {jobs:[job]}=await api('worker/poll?workerId=mini')
    assert.equal(job.payload.workDir,'/mini')
    assert.equal(job.payload.modelChanged,true)
    await api('worker/result',{jobId:job.jobId,ok,error:'Command failed: orca agent launch --prompt private',result:{workerId:'mini',orcaSessionId:'new'}})
    const result=await pending
    if(!ok)assert.doesNotMatch(result.error,/private|--prompt/)
    const node=buildSnapshot().pages[0].nodes[0]
    assert.equal(node.orcaSessionId,ok?'new':'old')
    if(ok)assert.equal(node.workDir,'/mini')
  }
})

for (const mode of ['local','hub']) {
  test(mode+': tab labels and task notes persist independently of prompts and session IDs',async t=>{
    const remote = mode === 'hub' ? await hub(t) : null
    const dir = remote?.dir || fixture(t)
    const file = path.join(dir,remote?'hub-state.json':'mindflow.json')
    const node={id:'n',title:'任务',prompt:'原指令',orcaSessionId:'s',host:'mac',launchedHost:'mac'}
    fs.writeFileSync(file,JSON.stringify({activePageId:'p',pages:[{id:'p',title:'原名',workDir:'/repo',nodes:[node]}]}))
    async function mutate(op,payload) {
      if (!remote) return mutateMindflowGraph(dir,{op,payload})
      const res=await remote.api('request',{name:'mindflow.mutate',input:{op,...payload}})
      if(!res.ok)throw Error(res.error)
      return res.output
    }
    const key='group:["mac","g"]'
    await mutate('setTabLabel',{key,label:'研究 - A'})
    await mutate('setTabLabel',{key:'project:["mac","r"]',label:'子项目'})
    const snap=await mutate('updateNode',{pageId:'p',nodeId:'n',title:'新名称',note:'自定义备注'})
    assert.equal(snap.tabLabels[key],'研究 - A')
    const page=JSON.parse(fs.readFileSync(file)).pages[0]
    assert.deepEqual(page.nodes[0],{...node,title:'新名称',note:'自定义备注'})
    assert.equal(page.title,'原名')
    assert.equal(page.workDir,'/repo')
    await assert.rejects(mutate('setTabLabel',{key:'__proto__',label:'x'}),/标识/)
    const reset=await mutate('setTabLabel',{key,label:''})
    assert.deepEqual(reset.tabLabels,{'project:["mac","r"]':'子项目'})
  })
}

test('rename is pinned to the current chat owner, with no local write on failure', async t => {
  const {api,dir,buildSnapshot} = await hub(t)
  const node = {id:'n',title:'old',orcaSessionId:'s',host:'next',launchedHost:'mac'}
  fs.writeFileSync(path.join(dir,'hub-state.json'),JSON.stringify({
    pages:[{id:'p',nodes:[node]}],activePageId:'p'
  }))
  await api('worker/heartbeat',{workerId:'next'})
  await api('worker/heartbeat',{workerId:'mac',capabilities:{rename:true},
    agents:[{orcaSessionId:'s',kind:'chat'}],projects:[{id:'repo',workDir:'/test',title:'old'}]})
  const mutate = input => api('request',{name:'mindflow.mutate',input:{syncOrca:true,...input}})
  const change = {op:'updateNode',pageId:'p',nodeId:'n',title:'new',expectedSessionId:'s',expectedHost:'mac'}
  assert.equal((await mutate({...change,expectedHost:'next'})).ok,false)
  assert.equal((await mutate({...change,expectedSessionId:'other'})).ok,false)
  assert.equal((await mutate({op:'setTabLabel',key:'group:g',label:'new'})).ok,false)
  for (const ok of [false,true]) {
    const request = mutate(change)
    const {jobs:[job]} = await api('worker/poll?workerId=mac')
    assert.equal(job.type,'renameOrca')
    assert.deepEqual(job.payload,{kind:'chat',id:'s',label:'new'})
    await api('worker/result',{jobId:job.jobId,ok,result:{renamed:ok}})
    assert.equal((await request).ok,ok)
    assert.equal(buildSnapshot().pages[0].nodes[0].title,ok?'new':'old')
  }
  const key = 'project:["mac","repo"]'
  const request = mutate({op:'setTabLabel',key,label:'new'})
  const {jobs:[job]} = await api('worker/poll?workerId=mac')
  assert.deepEqual(job.payload,{kind:'project',id:'repo',label:'new'})
  await api('worker/result',{jobId:job.jobId,result:{renamed:true}})
  assert.equal((await request).ok,true)
  assert.equal(buildSnapshot().catalog.projects[0].title,'new')
  assert.equal(buildSnapshot().tabLabels[key],undefined)
})

test('Orca CLI rename uses local immutable IDs and display fields only', async () => {
  const {renameOrca} = await import('../mindflow-hub/labels.mjs')
  const calls = []
  const run = async args => {
    calls.push(args)
    return {setups:[{id:'setup',repoId:'repo',hostId:'local'}]}
  }
  const label = '开题 - PhD'
  await renameOrca(run,{kind:'chat',id:'s',label})
  await renameOrca(run,{kind:'project',id:'folder:f',label})
  await renameOrca(run,{kind:'project',id:'repo',label})
  assert.deepEqual(calls,[
    ['chat','rename','--session','s','--name',label,'--environment','local'],
    ['worktree','set','--worktree','folder:f','--display-name',label,'--environment','local'],
    ['project','setups','--environment','local'],
    ['project','setup-update','--setup','setup','--host','local','--display-name',label,'--environment','local']
  ])
  await assert.rejects(renameOrca(run,{kind:'project',id:'missing',label}))
  assert.equal(calls.length,5)
})

test('group inherited summaries while retaining all file references and original IDs', async () => {
  const {contextHeader,compactInputs} = await import('../mindflow-hub/context.mjs')
  const inputs = Array.from({length:44},(_,id)=>({kind:'output',id,title:'file'+id,
    content:'unique summary '+(id%11),filePath:'/test/'+id+'.md'}))
  const header = contextHeader(inputs)
  assert.equal((header.match(/unique summary/g)||[]).length,11)
  assert.equal(compactInputs(inputs).length,11)
  assert.equal(inputs.length,44)
  for (const item of inputs) assert(header.includes(item.filePath))
})

test('session selection is replaced without deleting unrelated checked context or leaking to other sessions', t => {
  const root=fixture(t)
  const tabId='structured-agent-session-a'
  const nodeId=vault.ensureSessionNode(root,{tabId,workDir:root})
  vault.upsertMarkdownContext(root,{nodeId,title:'manual',content:'keep me'})
  vault.upsertMarkdownContext(root,{nodeId,title:'legacy',content:'old summary'})
  const previous=[{kind:'output',id:'legacy',title:'legacy',content:'old summary'}]
  const inputs=[{kind:'output',id:'source',title:'new',content:'new summary',filePath:'/example'}]
  const read=()=>vault.compileActiveContext(root,{tabId,cwd:root}).compiledMarkdown
  vault.syncSessionInputs(root,'a','test',root,inputs,previous)
  assert(!read().includes('old summary'))
  assert(read().includes('new summary'))
  assert(read().includes('keep me'))
  assert(!vault.compileActiveContext(root,{tabId:'structured-agent-session-b',cwd:root}).compiledMarkdown.includes('new summary'))
  vault.syncSessionInputs(root,'a','test',root,[])
  assert(!read().includes('new summary'))
  assert(!read().includes('old summary'))
  assert(read().includes('keep me'))
  assert(vault.getFullSnapshot(root).nodes.find(n=>n.id===nodeId).items.some(i=>i.title==='legacy'))
})

test('offline input removal retries until owner acknowledges latest selection, ignores stale ACK',async t=>{
  const {dir,api}=await hub(t)
  const node={id:'n',host:'next',launchedHost:'mac',orcaSessionId:'s',inputs:[{id:'a',title:'A'},{id:'b',title:'B'}]}
  fs.writeFileSync(path.join(dir,'hub-state.json'),JSON.stringify({pages:[{id:'p',nodes:[node]}],activePageId:'p'}))
  const detach=inputId=>api('request',{name:'mindflow.mutate',input:{op:'detachInput',pageId:'p',nodeId:'n',inputId}})
  const beat=(workerId,selectionAck=[])=>api('worker/heartbeat',{workerId,capabilities:{managedInputs:true},selectionAck})
  assert((await detach('a')).ok)
  assert.deepEqual((await beat('next')).selections,[])
  const [first]=(await beat('mac')).selections
  assert.equal(first.inputs.length,1)
  assert((await detach('b')).ok)
  const [last]=(await beat('mac',[first.revision])).selections
  assert.deepEqual(last.inputs,[])
  assert.equal(last.previousInputs.length,2)
  assert.deepEqual((await beat('mac',[last.revision])).selections,[])
})

test('desk pins and archive persist independently of Orca sessions', async t=>{
  const {api,buildSnapshot}=await hub(t)
  const key='chat:["mac","s"]'
  const change=(flag,value)=>api('request',{name:'mindflow.mutate',input:{op:'setDeskFlag',key,flag,value}})
  for(const flag of ['pinned','archived']) assert((await change(flag,true)).ok)
  assert.deepEqual(buildSnapshot().desk[key],{pinned:true,archived:true})
  await change('archived',false)
  assert.deepEqual(buildSnapshot().desk[key],{pinned:true})
  assert.equal((await change('unrecognized',true)).ok,false)
})

test('Hub rejects legacy workers, delivers images without putting base64 in state and routes previews to owner',async t=>{
  const {api,dir}=await hub(t)
  const ids={pageId:'page_default',nodeId:'node_root_1'}
  const images=[{dataUrl:'data:image/png;base64,iVBORw0KGgo='}]
  const run=()=>api('request',{name:'mindflow.runNode',input:{...ids,images}})
  await api('worker/heartbeat',{workerId:'a'})
  assert.match((await run()).error,/尚未升级图片接收能力/)
  await api('worker/heartbeat',{workerId:'a',capabilities:{pasteImages:true}})
  const request=run()
  const {jobs:[job]}=await api('worker/poll?workerId=a')
  assert.deepEqual(job.payload.images,images)
  await api('worker/result',{jobId:job.jobId,result:{workerId:'a',orcaSessionId:'sid'}})
  assert.equal((await request).output.pages[0].nodes[0].prompt,'［附图］')
  assert.doesNotMatch(fs.readFileSync(path.join(dir,'hub-state.json'),'utf8'),/base64/)
  const preview=api('request',{name:'mindflow.readImage',input:{...ids,path:'/test.png'}})
  const {jobs:[read]}=await api('worker/poll?workerId=a')
  assert.equal(read.type,'readImage')
  assert.equal(read.payload.orcaSessionId,'sid')
  await api('worker/result',{jobId:read.jobId,result:images[0]})
  assert.deepEqual((await preview).output,images[0])
  const file=api('request',{name:'mindflow.readTaskFile',input:{...ids,host:'other',workDir:'/invalid',filePath:'./README.md'}})
  const {jobs:[fileJob]}=await api('worker/poll?workerId=a')
  assert.equal(fileJob.type,'readTaskFile')
  assert.equal(fileJob.payload.orcaSessionId,'sid')
  assert.notEqual(fileJob.payload.workDir,'/invalid')
  await api('worker/result',{jobId:fileJob.jobId,result:{text:'文件内容'}})
  assert.equal((await file).output.text,'文件内容')
})

test('Hub binds blank nodes, preserves sessions and titles, inherits results and cancels nested dispatches',async t=>{
  const {api,dir,buildSnapshot}=await hub(t)
  const pageId='p'
  const parent={id:'chat',title:'已有对话',orcaSessionId:'sid',outputs:[{title:'文档',summary:'摘要'}]}
  const nodes=[parent,{id:'empty',parentId:'chat',title:'新子任务',inputs:[{kind:'output',content:'上级摘要'}]},
    {id:'named',title:'我的任务',inputs:[]}]
  fs.writeFileSync(path.join(dir,'hub-state.json'),JSON.stringify({activePageId:pageId,pages:[{id:pageId,nodes}]}))
  const call=async(name,input)=>{
    const r=await api('request',{name,input:{pageId,...input}})
    assert.ok(r.ok,r.error)
    return r.output
  }
  const plan={title:'验收',goal:'核实',steps:[{kind:'human',id:'s',title:'核实'}]}
  const save=source=>call('mindflow.plan',{op:'save',plan,source})
  const act=(p,op)=>call('mindflow.plan',{id:p.id,rev:p.rev,op,stepId:'s',note:'可交接的结论'})
  const node=id=>buildSnapshot().pages[0].nodes.find(n=>n.id===id)
  const first=await save('empty')
  assert.equal(first.nodeId,'empty')
  assert.equal(first.parentId,'chat')
  assert.equal(node('empty').title,'验收')
  assert.equal(first.steps[0].materials[0].body,'上级摘要')
  assert.equal(node((await save('named')).nodeId).title,'我的任务')
  assert.equal(node((await save()).nodeId).parentId,null)
  const child=await save('chat')
  assert.equal(node('chat').orcaSessionId,'sid')
  assert.equal(node(child.nodeId).parentId,'chat')
  assert.equal(node(child.nodeId).planId,child.id)
  assert.equal(node(child.nodeId).inputs[0].content,'摘要')
  assert.equal(buildSnapshot().selectedNodeId,child.nodeId)
  const finished=await act(await act(child,'start'),'approve')
  assert.equal(finished.state,'done')
  assert.equal(node(child.nodeId).lastAssistantMessage,'可交接的结论')
  await call('mindflow.mutate',{op:'addNode',parentId:child.nodeId})
  assert.equal(node(buildSnapshot().selectedNodeId).inputs[0].content,'可交接的结论')
  const nested=await save(child.nodeId)
  assert.equal(node(child.nodeId).planId,child.id)
  assert.equal(nested.parentId,child.nodeId)
  await act(await act(nested,'start'),'pause')
  await act(first,'start')
  await call('mindflow.mutate',{op:'deleteNode',nodeId:'chat'})
  for (const id of [nested.id,first.id]) assert.equal(buildSnapshot().plans.find(p=>p.id===id).state,'cancelled')
})

test('AI generation reuses the saved tree binding and inherited materials stay within the per-step limit',async t=>{
  const {api,dir,buildSnapshot}=await hub(t)
  const inputs=Array.from({length:18},(_,id)=>({kind:'output',title:'摘要',content:id+'x'.repeat(3000)}))
  const node={id:'n',title:'新任务',inputs}
  fs.writeFileSync(path.join(dir,'hub-state.json'),JSON.stringify({activePageId:'p',pages:[{id:'p',title:'test',workDir:'/demo',nodes:[node]}]}))
  await api('worker/heartbeat',{workerId:'a',projects:[{workDir:'/demo'}],models:[{value:'codex::test'}]})
  const plan={title:'项目规划',goal:'规划',steps:[{kind:'plan',id:'s',title:'规划',host:'a',dir:'/demo',model:'codex::test'}]}
  const call=async input=>{
    const res=await api('request',{name:'mindflow.plan',input:{nodeId:'n',pageId:'p',...input}})
    assert.ok(res.ok,res.error)
    return res.output
  }
  const draft=await call({op:'save',plan})
  assert.equal(draft.steps[0].materials.reduce((n,i)=>n+i.body.length,0),24000)
  const generated=await call({op:'generate',id:draft.id,rev:draft.rev,plan:draft})
  assert.equal(generated.id,draft.id)
  assert.equal(generated.nodeId,'n')
  assert.equal(buildSnapshot().pages[0].nodes.length,1)
  assert.equal(buildSnapshot().plans.length,1)
  const {jobs:[job]}=await api('worker/poll?workerId=a')
  assert.match(job.payload.node.prompt,/参考资料/)
  await api('worker/result',{jobId:job.jobId,result:{workerId:'a',orcaSessionId:'generated'}})
})

test('resolveSubagentModel fuzzy-matches astra6.3 and Hub mindflow.spawnSubagent auto-branches child subagent from parent session', async t => {
  const { resolveSubagentModel } = await import('../mindflow-hub/subagent.mjs')
  const workerModels = [
    { value: 'antigravity::gemini-4-carbon', agent: 'antigravity', model: 'gemini-4-carbon', label: 'Gemini 4 Carbon' },
    { value: 'codex::gpt-6.3-astra', agent: 'codex', model: 'gpt-6.3-astra', label: 'Codex · GPT-6.3-Astra' },
    { value: 'codex::gpt-6.2-astra', agent: 'codex', model: 'gpt-6.2-astra', label: 'Codex · GPT-6.2-Astra' }
  ]
  for (const alias of ['astra6.3', 'astra 6.3', 'GPT-6.3-Astra', 'astra', 'codex']) {
    const hit = resolveSubagentModel(alias, workerModels)
    assert.equal(hit.agent, 'codex', alias)
    assert.equal(hit.model, 'gpt-6.3-astra', alias)
    assert.equal(hit.shortLabel, 'GPT-6.3-Astra', alias)
  }
  assert.equal(resolveSubagentModel('astra6.2', workerModels).model, 'gpt-6.2-astra')
  assert.equal(resolveSubagentModel('carbon', workerModels).model, 'gemini-4-carbon')

  const { api, buildSnapshot } = await hub(t)
  await api('worker/heartbeat', {
    workerId: 'macbook-pro',
    label: 'MacBook Pro',
    models: workerModels,
    projects: [{ id: 'cd', title: 'ContextDock', workDir: '/work/cd' }],
    agents: [
      {
        orcaSessionId: 'parent_chat_1',
        agent: 'antigravity',
        model: 'gemini-4-carbon',
        title: '主对话规划',
        state: 'working',
        worktreeId: 'cd::/work/cd',
        lastAssistantMessage: '第一阶段 Plan：1. 顶栏通知 2. Astra6.3 子代理连线'
      }
    ]
  })

  // Spawn sub-agent referencing parentSessionId not yet imported onto canvas
  const pending = api('request', {
    name: 'mindflow.spawnSubagent',
    input: {
      parentSessionId: 'parent_chat_1',childNodeId:'node_client_spawn',host:'macbook-pro',effort:'xhigh',duty:' 代码 ',note:'  测试备注  ',
      workDir: '/work/cd',
      modelQuery: 'astra6.3',
      title: '按规划实现顶栏通知与子代理连线',
      prompt: '严格按照上级 Plan 实施并测试'
    }
  })

  const { jobs: [job] } = await api('worker/poll?workerId=macbook-pro')
  assert.equal(job.type, 'runNode')
  assert.equal(job.payload.node.agent, 'codex')
  assert.equal(job.payload.node.model, 'gpt-6.3-astra')
  assert.equal(job.payload.node.subagent, true)
  // Upstream plan summary is automatically inherited as context input
  assert.ok(job.payload.node.inputs.some(i => i.content.includes('第一阶段 Plan')))

  await api('worker/heartbeat',{workerId:'macbook-pro',agents:[
    {orcaSessionId:'parent_chat_1',state:'working'},
    {orcaSessionId:'astra_child_sid',parentSessionId:'parent_chat_1',state:'working'}
  ]})
  assert.equal(buildSnapshot().pages.flatMap(p=>p.nodes).filter(n=>n.orcaSessionId==='astra_child_sid').length,0)
  await api('worker/result', { jobId: job.jobId, result: { workerId: 'macbook-pro', orcaSessionId: 'astra_child_sid' } })
  const res = await pending
  assert.equal(res.ok, true)
  assert.equal(res.output.orcaSessionId, 'astra_child_sid')
  assert.equal(res.output.modelLabel, 'GPT-6.3-Astra')

  const snap = buildSnapshot()
  const page = snap.pages.find(p => p.id === res.output.pageId)
  const parentNode = page.nodes.find(n => n.id === res.output.parentNodeId)
  const childNode = page.nodes.find(n => n.id === res.output.childNodeId)
  assert.equal(parentNode.orcaSessionId, 'parent_chat_1')
  assert.equal(childNode.parentId, parentNode.id)
  assert.equal(job.payload.node.effort,'xhigh')
  assert.equal(childNode.id,'node_client_spawn')
  assert.equal(childNode.note,'测试备注')
  assert.equal(childNode.duty,'代码')
  assert.equal(job.payload.node.duty,'代码')
  assert.equal(childNode.launchedEffort,'xhigh')
  assert.equal(childNode.subagent, true)
  assert.equal(childNode.orcaSessionId, 'astra_child_sid')
  assert.equal(page.nodes.filter(n=>n.orcaSessionId==='astra_child_sid').length,1)
  // Optimistic working state prevents premature 'done' flicker before next heartbeat
  assert.equal(childNode.liveState, 'working')
})

test('Hub messageQueue supports enqueue with files (zero base64 in state), reorder, withdraw, steer sendNow, and auto-dequeue on turn completion', async t => {
  const { api, dir, buildSnapshot } = await hub(t)
  const pageId = 'page_default'
  const nodeId = 'node_root_1'
  await api('worker/heartbeat', {
    workerId: 'macbook-pro',
    label: 'MacBook Pro',
    capabilities: { pasteImages: true, pasteFiles: true },
    projects: [{ id: 'cd', title: 'ContextDock', workDir: '/work/cd' }],
    models: [{ value: 'antigravity::gemini-4-neon', agent: 'antigravity', model: 'gemini-4-neon', label: 'Gemini 4 Neon' }]
  })

  // Launch initial session so node has orcaSessionId and is 'working'
  const launchReq = api('request', { name: 'mindflow.runNode', input: { pageId, nodeId, promptOverride: '第一轮长任务' } })
  const { jobs: [launchJob] } = await api('worker/poll?workerId=macbook-pro')
  await api('worker/result', { jobId: launchJob.jobId, result: { workerId: 'macbook-pro', orcaSessionId: 'q_sid_1' } })
  await launchReq
  assert.equal(buildSnapshot().pages[0].nodes[0].liveState, 'working')

  const sampleFile = {
    name: 'spec.md',
    mimeType: 'text/markdown',
    dataUrl: 'data:text/markdown;base64,' + Buffer.from('# Spec v2').toString('base64')
  }

  // Enqueue 2 messages while agent is working
  const q1 = await api('request', {
    name: 'mindflow.queue',
    input: { op: 'enqueue', pageId, nodeId, text: '排队消息 A（带附件）', files: [sampleFile] }
  })
  assert.equal(q1.ok, true)
  const q2 = await api('request', {
    name: 'mindflow.queue',
    input: { op: 'enqueue', pageId, nodeId, text: '排队消息 B' }
  })
  assert.equal(q2.ok, true)
  assert.equal(q2.output.snapshot.pages[0].nodes[0].messageQueue.length, 2)
  // State file must never store base64 file payloads
  assert.doesNotMatch(fs.readFileSync(path.join(dir, 'hub-state.json'), 'utf8'), /base64/)

  const [itemA, itemB] = q2.output.snapshot.pages[0].nodes[0].messageQueue

  // Reorder B above A
  await api('request', { name: 'mindflow.queue', input: { op: 'reorder', dir: 'up', pageId, nodeId, itemId: itemB.id } })
  assert.deepEqual(
    buildSnapshot().pages[0].nodes[0].messageQueue.map(x => x.text),
    ['排队消息 B', '排队消息 A（带附件）']
  )

  // Withdraw A -> returns full text + file attachment back to caller
  const withdrawn = await api('request', { name: 'mindflow.queue', input: { op: 'withdraw', pageId, nodeId, itemId: itemA.id } })
  assert.equal(withdrawn.output.withdrawn.text, '排队消息 A（带附件）')
  assert.equal(withdrawn.output.withdrawn.files.length, 1)
  assert.equal(withdrawn.output.withdrawn.files[0].name, 'spec.md')
  assert.equal(buildSnapshot().pages[0].nodes[0].messageQueue.length, 1)

  // Re-enqueue A and enqueue C; test sendNow (steer: true) on C while session is still working
  await api('request', { name: 'mindflow.queue', input: { op: 'enqueue', pageId, nodeId, text: '排队消息 A（重排）', files: [sampleFile] } })
  const q3 = await api('request', { name: 'mindflow.queue', input: { op: 'enqueue', pageId, nodeId, text: '紧急插队 C' } })
  const itemC = q3.output.snapshot.pages[0].nodes[0].messageQueue.at(-1)

  const steerPending = api('request', { name: 'mindflow.queue', input: { op: 'sendNow', pageId, nodeId, itemId: itemC.id } })
  const { jobs: [steerJob] } = await api('worker/poll?workerId=macbook-pro')
  assert.equal(steerJob.type, 'runNode')
  assert.equal(steerJob.payload.steer, true)
  assert.equal(steerJob.payload.node.prompt, '紧急插队 C')
  await api('worker/result', { jobId: steerJob.jobId, result: { delivery:'confirmed', workerId: 'macbook-pro', orcaSessionId: 'q_sid_1', mode: 'steered' } })
  assert.equal((await steerPending).ok, true)

  // Remaining queue still has B and A waiting while session is 'working'
  assert.equal(buildSnapshot().pages[0].nodes[0].messageQueue.length, 2)

  // Heartbeat reports session finished ('done') -> Hub automatically pops head ('排队消息 B') with steer: false!
  await api('worker/heartbeat', {
    workerId: 'macbook-pro',
    label: 'MacBook Pro',
    capabilities: { pasteImages: true, pasteFiles: true },
    agents: [{ orcaSessionId: 'q_sid_1', state: 'done', lastAssistantMessage: '第一轮完成' }]
  })
  const { jobs: [autoJob1] } = await api('worker/poll?workerId=macbook-pro')
  assert.equal(autoJob1.type, 'runNode')
  assert.equal(autoJob1.payload.steer, false)
  assert.equal(autoJob1.payload.node.prompt, '排队消息 B')
  await api('worker/result', { jobId: autoJob1.jobId, result: { delivery:'confirmed', workerId: 'macbook-pro', orcaSessionId: 'q_sid_1' } })
  assert.equal(buildSnapshot().pages[0].nodes[0].messageQueue.length, 1)

  // Next turn finishes -> Hub automatically pops '排队消息 A（重排）' with its attached file!
  await api('worker/heartbeat', {
    workerId: 'macbook-pro',
    label: 'MacBook Pro',
    capabilities: { pasteImages: true, pasteFiles: true },
    agents: [{ orcaSessionId: 'q_sid_1', state: 'done', lastAssistantMessage: 'B 完成' }]
  })
  const { jobs: [autoJob2] } = await api('worker/poll?workerId=macbook-pro')
  assert.equal(autoJob2.payload.node.prompt, '排队消息 A（重排）')
  assert.equal(autoJob2.payload.files.length, 1)
  assert.equal(autoJob2.payload.files[0].name, 'spec.md')
  await api('worker/result', { jobId: autoJob2.jobId, result: { delivery:'confirmed', workerId: 'macbook-pro', orcaSessionId: 'q_sid_1' } })
  assert.equal(buildSnapshot().pages[0].nodes[0].messageQueue.length, 0)
})

test('Orca native coordinator/handoff lineage auto-links existing nodes, auto-spawns child subagents, and respects manual setParent / unlink', async t => {
  const { extractParentOrcaSessionId, indexOrca } = await import('../context-dock-plugin/src/orca-index.mjs')
  const pSid = 'aaaaaaaa-1111-4111-8111-111111111111'
  const cSid = 'bbbbbbbb-2222-4222-8222-222222222222'
  assert.equal(
    extractParentOrcaSessionId(`You are a dispatched worker.\nYour coordinator's Orca session ID is: orca_session_id:${pSid}\nYour Orca session ID is: orca_session_id:${cSid}`, cSid),
    pSid
  )
  assert.equal(
    extractParentOrcaSessionId(`──── From: ORCA_SESSION_ID:${pSid.toUpperCase()} (orca_session_id:${pSid}) (handoff) ────\nSubject: Demo`, cSid),
    pSid
  )

  const lineage = new Map([[cSid, { model: 'gpt-6.3-astra', parentSessionId: pSid }]])
  const indexed = await indexOrca([{ id: 'repo' }], [{ orcaSessionId: cSid, state: 'working', worktreeId: 'repo::/demo' }], [], lineage)
  assert.equal(indexed.agents[0].model, 'gpt-6.3-astra')
  assert.equal(indexed.agents[0].parentSessionId, pSid)

  const { api, dir, buildSnapshot } = await hub(t)
  // Seed two unlinked root nodes (like Design + 示例功能 with manual offset)
  fs.writeFileSync(path.join(dir, 'hub-state.json'), JSON.stringify({
    activePageId: 'p_demo',
    pages: [{
      id: 'p_demo',
      title: '示例项目',
      workDir: '/demo',
      projectHost: 'macbook-pro',
      nodes: [
        { id: 'n_design', parentId: null, title: 'Design', agent: 'antigravity', model: 'gemini-4-carbon', orcaSessionId: pSid, host: 'macbook-pro' },
        { id: 'n_tob', parentId: null, title: '实现示例功能', agent: 'codex', model: '', orcaSessionId: cSid, host: 'macbook-pro', offset: { x: 402, y: -132 } },
        { id: 'n_other', parentId: null, title: '独立笔记', agent: 'antigravity', model: 'gemini-4-neon', host: 'macbook-pro' }
      ]
    }]
  }))

  // 1. Worker heartbeat reports native parentSessionId + brand-new 2nd child worker -> auto-links n_tob (clearing stale offset & backfilling model) AND auto-creates 2nd child!
  const cSid2 = '99999999-1111-2222-3333-444444444444'
  await api('worker/heartbeat', {
    workerId: 'macbook-pro',
    label: 'MacBook Pro',
    agents: [
      { orcaSessionId: pSid, agent: 'antigravity', model: 'gemini-4-carbon', state: 'working', worktreeId: 'r::/demo' },
      { orcaSessionId: cSid, agent: 'codex', model: 'gpt-6.3-astra', parentSessionId: pSid, state: 'working', worktreeId: 'r::/demo' },
      { orcaSessionId: cSid2, agent: 'codex', model: 'gpt-6.3-astra', parentSessionId: pSid, title: '第二子代理验收', state: 'working', worktreeId: 'r::/demo' }
    ]
  })
  let nodes = buildSnapshot().pages[0].nodes
  const tob = nodes.find(n => n.id === 'n_tob')
  assert.equal(tob.parentId, 'n_design')
  assert.equal(tob.subagent, true)
  assert.equal(tob.model, 'gpt-6.3-astra')
  assert.equal(tob.offset, undefined)
  const autoChild2 = nodes.find(n => n.orcaSessionId === cSid2)
  assert.ok(autoChild2)
  assert.equal(autoChild2.parentId, 'n_design')

  // 2. Manual unlink (setParent: null) sets manualRoot so next heartbeat does NOT force re-link!
  const unlinked = await api('request', { name: 'mindflow.mutate', input: { op: 'setParent', pageId: 'p_demo', nodeId: 'n_tob', parentId: null } })
  assert.equal(unlinked.ok, true)
  assert.equal(unlinked.output.pages[0].nodes.find(n => n.id === 'n_tob').parentId, null)
  await api('worker/heartbeat', {
    workerId: 'macbook-pro',
    agents: [
      { orcaSessionId: pSid, state: 'working' },
      { orcaSessionId: cSid, model: 'gpt-6.3-astra', parentSessionId: pSid, state: 'working' },
      { orcaSessionId: cSid2, model: 'gpt-6.3-astra', parentSessionId: pSid, state: 'working' }
    ]
  })
  assert.equal(buildSnapshot().pages[0].nodes.find(n => n.id === 'n_tob').parentId, null)

  // 3. Manual link (setParent) connects n_other -> n_tob, and cycle prevention blocks connecting n_design under its own child!
  const relink = await api('request', { name: 'mindflow.mutate', input: { op: 'setParent', pageId: 'p_demo', nodeId: 'n_tob', parentId: 'n_design' } })
  assert.equal(relink.ok, true)
  assert.equal(relink.output.pages[0].nodes.find(n=>n.id==='n_tob').manualParent,true)
  assert.equal(relink.output.pages[0].nodes.find(n => n.id === 'n_tob').parentId, 'n_design')
  const cycleAttempt = await api('request', { name: 'mindflow.mutate', input: { op: 'setParent', pageId: 'p_demo', nodeId: 'n_design', parentId: 'n_tob' } })
  assert.equal(cycleAttempt.ok, false)
  assert.match(cycleAttempt.error, /不能将上级任务连为自己的子任务/)

  // 4. Deleting an auto-spawned child records dismissedSessions so heartbeat does NOT recreate it
  await api('request', { name: 'mindflow.mutate', input: { op: 'deleteNode', pageId: 'p_demo', nodeId: autoChild2.id } })
  await api('worker/heartbeat', {
    workerId: 'macbook-pro',
    agents: [
      { orcaSessionId: pSid, state: 'working' },
      { orcaSessionId: cSid2, model: 'gpt-6.3-astra', parentSessionId: pSid, state: 'working' }
    ]
  })
  assert.equal(buildSnapshot().pages[0].nodes.some(n => n.orcaSessionId === cSid2), false)
})

for (const mode of ['local','hub']) {
  test(mode+': tab orders persist, validate, deduplicate and reset by scope',async t=>{
    const remote=mode==='hub'?await hub(t):null
    const dir=remote?.dir || fixture(t)
    const file=path.join(dir,remote?'hub-state.json':'mindflow.json')
    const read=()=>JSON.parse(fs.readFileSync(file)).tabOrders
    async function save(scope,keys) {
      const op='setTabOrder'
      if (!remote) return mutateMindflowGraph(dir,{op,payload:{scope,keys}})
      const res=await remote.api('request',{name:'mindflow.mutate',input:{op,scope,keys}})
      if (!res.ok) throw Error(res.error)
      return res.output
    }
    const groups=['group:custom','group:["mac","g"]']
    await save('groups',[...groups,groups[0]])
    const items=['page:p','project:["mac","x"]']
    const snap=await save('items:custom',items)
    assert.deepEqual(snap.tabOrders,{groups,'items:custom':items})
    assert.deepEqual(read(),snap.tabOrders)
    for (const scope of [null,42,'other','__proto__','constructor','prototype','items:'+'x'.repeat(507)]) {
      await assert.rejects(save(scope,[]),/无效的排序范围/)
    }
    for (const keys of [null,'group:g',[42],['bad'],['page:'+'x'.repeat(8188)],Array(301).fill('group:g')]) {
      await assert.rejects(save('groups',keys),/无效的项目标识/)
    }
    assert.deepEqual(read(),snap.tabOrders)
    assert.deepEqual((await save('groups',[])).tabOrders,{'items:custom':items})
    assert.deepEqual((await save('items:custom',[])).tabOrders,{})
    assert.equal(read(),undefined)
  })
}

test('Hub binds a launching card once, heals empty model and corrects stale state on latest chat only',async t=>{
  const {api,dir,buildSnapshot}=await hub(t)
  const pageId='p',nodeId='role',workerId='mac',model='gpt-6.3-astra'
  const root={id:'parent',orcaSessionId:'s',host:workerId}
  const role={id:nodeId,title:'Review',agent:'codex',host:workerId,parentId:root.id,model,inputs:[]}
  const other={...role,id:'old',orcaSessionId:'bound',launchedModel:''}
  fs.writeFileSync(path.join(dir,'hub-state.json'),JSON.stringify({activePageId:pageId,pages:[
    {id:pageId,nodes:[root,role,other],selectedNodeId:nodeId}
  ]}))
  const heartbeat=agents=>api('worker/heartbeat',{workerId,agents})
  const call=(name,input={})=>api('request',{name,input:{pageId,nodeId,...input}})
  const poll=async()=> (await api('worker/poll?workerId=mac')).jobs[0]
  const finish=(job,orcaSessionId,state)=>api('worker/result',{jobId:job.jobId,result:{delivery:'confirmed',workerId,orcaSessionId,state,entries:[]}})
  const nodes=()=>buildSnapshot().pages[0].nodes
  await heartbeat([])
  const send=call('mindflow.runNode',{nodeId:'old',promptOverride:'继续'})
  const job=await poll()
  assert.equal(job.payload.modelChanged,false)
  await finish(job,'bound','working')
  assert.equal((await send).ok,true)
  const launching=call('mindflow.runNode',{promptOverride:'开始'})
  const launchJob=await poll()
  await heartbeat([{orcaSessionId:'child',parentSessionId:'s',state:'working'},{orcaSessionId:'bound',model}])
  assert.equal(nodes().length,3)
  assert.equal(nodes()[2].launchedModel,model)
  await finish(launchJob,'child','working')
  assert.equal((await launching).ok,true)
  assert.deepEqual(nodes().filter(n=>n.orcaSessionId==='child').map(n=>n.id),[nodeId])
  for (const cursor of [{before:2},undefined]) {
    const read=call('mindflow.readChat',{cursor})
    await finish(await poll(),'child','done')
    assert.equal((await read).ok,true)
    assert.equal(nodes()[1].liveState,cursor?'working':'done')
  }
  for (const [fresh,stale] of [['working','done'],['done','working']]) {
    const read=call('mindflow.readChat')
    const pending=await poll()
    await heartbeat([{orcaSessionId:'child',state:fresh,updatedAt:Date.now()}])
    await finish(pending,'child',stale)
    assert.equal((await read).output.state,fresh)
    assert.equal(nodes()[1].liveState,fresh)
  }
})

test('Hub restores missing project groups only for a completely ungrouped heartbeat from the same worker',async t=>{
  const {api,buildSnapshot,dir}=await hub(t)
  const beat=(projects,workerId='mac')=>api('worker/heartbeat',{workerId,projects})
  const groups={groupId:'g',groupName:'示例业务',groupOrder:1,projectOrder:3}
  await beat([{id:'a',workDir:'/a',...groups},{id:'b',workDir:'/b',...groups,projectOrder:4}])
  const missing=[{id:'a',workDir:'/moved',title:'renamed',groupId:'',groupName:''},
    {id:'new-id',workDir:'/b'},{id:'c',workDir:'/c'}]
  await beat(missing)
  const saved=JSON.parse(fs.readFileSync(path.join(dir,'hub-state.json'))).knownWorkers.mac.projects
  assert.deepEqual(saved,[{...missing[0],...groups},{...missing[1],...groups,projectOrder:4},missing[2]])
  assert.deepEqual(buildSnapshot().catalog.projects.map(p=>p.groupName),['示例业务','示例业务',undefined])
  await beat(missing,'mini')
  assert.ok(buildSnapshot().catalog.projects.filter(p=>p.hostId==='mini').every(p=>!p.groupName))
  await beat([missing[0],{...missing[1],groupName:'新分区'}])
  assert.equal(buildSnapshot().catalog.projects.find(p=>p.hostId==='mac' && p.id==='a').groupName,'')
})

for (const mode of ['local','hub']) {
  test(mode+': independent workspaces, path repair and non-destructive group changes',async t=>{
    const remote=mode==='hub'?await hub(t):null
    const dir=remote?.dir || fixture(t)
    const file=path.join(dir,remote?'hub-state.json':'mindflow.json')
    const page={id:'book',title:'绘本与故事',workDir:" '/Work/Pic Tale' ",projectHost:'mac',nodes:[{id:'root',orcaSessionId:'original',inputs:[],outputs:[]}]}
    fs.writeFileSync(file,JSON.stringify({pages:[page],activePageId:'book',tabOrders:{groups:['group:custom'],'items:custom':['page:book']}}))
    async function change(op,payload={}) {
      if (!remote) return mutateMindflowGraph(dir,{op,payload})
      const res=await remote.api('request',{name:'mindflow.mutate',input:{op,...payload}})
      if (!res.ok) throw Error(res.error)
      return res.output
    }
    const groupKey='custom:research'
    let s=await change('createTabGroup',{groupId:'research',title:'教研'})
    assert.equal(s.pages[0].workDir,'/Work/Pic Tale')
    assert.equal(s.pages[0].nodes[0].orcaSessionId,'original')
    assert.deepEqual(s.tabOrders.groups,['group:custom','group:'+groupKey])
    await assert.rejects(change('createTabGroup',{title:'a\nb'}))
    await assert.rejects(change('deleteTabGroup',{groupKey:'custom'}))
    s=await change('addPage',{title:'绘本',workDir:'"/Work/Pic Tale"',host:'mac',groupKey})
    const pageId=s.activePageId,itemKey='page:'+pageId
    assert.equal(s.tabGroups[itemKey],groupKey)
    assert.equal(s.pages[1].customPage,true)
    assert.equal(s.pages[1].workDir,s.pages[0].workDir)
    s=await change('addPage',{title:'绘本',reuseProject:true,workDir:s.pages[0].workDir,host:'mac'})
    assert.equal(s.activePageId,'book')
    await change('setTabLabel',{key:itemKey,label:'旧名'})
    s=await change('updatePageMeta',{pageId,title:'新绘本',workDir:"'/Work/New Book'",host:'mini'})
    assert.equal(s.pages[1].nodes[0].title,'新绘本 主控事项')
    assert.equal(s.pages[1].workDir,'/Work/New Book')
    assert.equal(s.pages[1].projectHost,'mini')
    assert.equal(s.tabLabels[itemKey],undefined)
    const project='project:["mac","a"]'
    await change('setTabOrder',{scope:'items:'+groupKey,keys:[itemKey]})
    s=await change('setTabGroup',{itemKey:project,groupKey})
    assert.deepEqual(s.tabOrders['items:'+groupKey],[itemKey,project])
    s=await change('setTabGroup',{itemKey:project})
    assert.equal(s.tabGroups[project],undefined)
    s=await change('deleteTabGroup',{groupKey})
    assert.equal(s.pages.length,2)
    assert.equal(s.tabGroups[itemKey],undefined)
    assert.equal(s.tabOrders['items:'+groupKey],undefined)
    s=await change('setTabGroup',{itemKey,newGroupTitle:'新组'})
    assert.equal(s.tabGroups[itemKey],'custom:'+s.customGroups[0].id)
    assert.deepEqual(JSON.parse(fs.readFileSync(file)).tabGroups,s.tabGroups)
  })
}

for (const mode of ['local','hub']) {
  test(mode+': resource edges stay separate from parent links and detach on deletion',async t=>{
    const remote=mode==='hub'?await hub(t):null
    const dir=remote?.dir || fixture(t)
    const file=path.join(dir,remote?'hub-state.json':'mindflow.json')
    fs.writeFileSync(file,JSON.stringify({pages:[{id:'p',nodes:[{id:'a',inputs:[],outputs:[]},{id:'b',parentId:'a'}]}],activePageId:'p'}))
    async function change(op,data) {
      const payload={pageId:'p',...data}
      if (!remote) return (await mutateMindflowGraph(dir,{op,payload})).pages[0].nodes
      const res=await remote.api('request',{name:'mindflow.mutate',input:{op,...payload}})
      if (!res.ok) throw Error(res.error)
      return res.output.pages[0].nodes
    }
    const url='https://demo.feishu.cn/wiki/testAbc'
    const doc={resourceType:'feishu',url:url+'?from=share',connectToTaskId:'a',connectDirection:'downstream'}
    await assert.rejects(change('addResourceNode',{...doc,url:'https://fakefeishu.cn/wiki/test'}))
    await change('addResourceNode',doc)
    let nodes=await change('addResourceNode',{...doc,url})
    assert.equal(nodes.length,3)
    const id=nodes[2].id
    assert.deepEqual(nodes[0].downstreamIds,[id])
    assert.equal(nodes[2].docToken,'testAbc')
    await change('updateResourceNode',{nodeId:id,title:'手填标题'})
    nodes=await change('updateResourceNode',{nodeId:id,expectedUrl:url,title:'网络标题',content:'x'.repeat(20000)})
    assert.equal(nodes[2].title,'手填标题')
    assert.equal(nodes[2].content.length,16000)
    const link={taskId:'b',resourceId:id,direction:'upstream'}
    nodes=await change('linkResource',link)
    assert.deepEqual(nodes[1].upstreamIds,[id])
    assert.equal(nodes[1].parentId,'a')
    nodes=await change('unlinkResource',link)
    assert.deepEqual(nodes[1].upstreamIds,[])
    await change('linkResource',link)
    nodes=await change('addResourceNode',{resourceType:'file',filePath:"'/tmp/file name'",connectToTaskId:'a'})
    assert.equal(nodes[3].filePath,'/tmp/file name')
    assert.deepEqual(nodes[0].upstreamIds,[nodes[3].id])
    await assert.rejects(change('linkResource',{...link,resourceId:nodes[3].id,direction:'downstream'}))
    await assert.rejects(change('setParent',{nodeId:'b',parentId:id}))
    nodes=await change('deleteNode',{nodeId:id})
    assert.deepEqual(nodes[1].upstreamIds,[])
    assert.deepEqual(nodes[0].downstreamIds,[])
    assert.equal(nodes[1].parentId,'a')
    assert.equal(nodes.length,3)
  })
}

test('Hub routes canvas upload to the target worker and returns a connected file',async t=>{
  const {api,buildSnapshot,dir}=await hub(t)
  const {saveCanvasFile}=await import('../mindflow-hub/images.mjs')
  await api('worker/heartbeat',{workerId:'mac',agents:[]})
  const page=buildSnapshot().pages[0]
  const file={name:'示例.md',dataUrl:'data:text/plain;base64,'+Buffer.from('测试原文').toString('base64')}
  const pending=api('request',{name:'mindflow.createCanvasFileNode',input:{pageId:page.id,host:'mac',file,connectToTaskId:page.nodes[0].id}})
  const {jobs:[job]}=await api('worker/poll?workerId=mac')
  assert.equal(job.type,'saveCanvasFile')
  const saved=saveCanvasFile(job.payload.file,{attachmentDir:dir})
  await api('worker/result',{jobId:job.jobId,result:saved})
  const {output}=await pending
  const nodes=output.snapshot.pages[0].nodes
  assert.equal(nodes.at(-1).content,'测试原文')
  assert.equal(nodes.at(-1).host,'mac')
  assert.deepEqual(nodes[0].upstreamIds,[output.nodeId])
  assert.equal(fs.readFileSync(nodes.at(-1).filePath,'utf8'),'测试原文')
})

test('GitHub resources normalize HTTPS and SSH, deduplicate per branch and inject remote references',async t=>{
  const {githubRepoLink,contextHeader}=await import('../mindflow-hub/context.mjs')
  const {resolveNodeTeam,teamPromptPrefix,taskInputs}=await import('../mindflow-hub/team.mjs')
  const {unpackPrompt}=await import('../context-dock-plugin/src/prompt-decoder.mjs')
  const root='https://github.com/Team/repo',ssh='git@github.com:Team/repo.git'
  for (const ref of [root,root+'/',root+'.git','ssh://git@github.com/Team/repo.git',root+'/issues/12']) {
    assert.deepEqual(githubRepoLink(ref),{url:root,repoSlug:'Team/repo',remoteUrl:root+'.git'})
  }
  for (const bad of ['https://github.com/orgs/team','https://github.com/settings','https://github.com.evil/a/b',root+'/tree/../x','git@github.com:org/..']) assert.throws(()=>githubRepoLink(bad))
  const dir=fixture(t),pageId='p'
  fs.writeFileSync(path.join(dir,'mindflow.json'),JSON.stringify({pages:[{id:pageId,nodes:[{id:'a',inputs:[]}]}],activePageId:pageId}))
  const add=(url,connectDirection)=>mutateMindflowGraph(dir,{op:'addResourceNode',payload:{pageId,url,resourceType:'github',connectToTaskId:'a',connectDirection}})
  await add(ssh)
  await add(root.toLowerCase())
  const snapshot=await add(root+'/tree/feature/story?tab=readme','downstream')
  const team=resolveNodeTeam(snapshot,{nodeId:'a'})
  assert.equal(team.page.nodes.length,3)
  assert.equal(team.upstreams[0].remoteUrl,ssh)
  assert.equal(team.downstreams[0].branch,'feature/story')
  assert.equal(team.downstreams[0].title,'Team/repo (feature/story)')
  assert.ok(contextHeader(taskInputs(team.page,team.selfNode)).includes(ssh))
  for (const launching of [true,false]) {
    const block=teamPromptPrefix(team,launching)
    assert.ok(block.includes(ssh) && block.includes('目标GitHub仓库') && block.includes('分支(feature/story)'))
    assert.doesNotMatch(block,/飞书文档/)
    if (!launching) assert.equal(unpackPrompt(block+'看一下仓库'),'看一下仓库')
  }
})

for (const mode of ['local','hub']) {
  test(mode+': queue moves across multiple positions, clamps bounds and retains legacy direction',async t=>{
    const remote=mode==='hub'?await hub(t):null
    const dir=remote?.dir || fixture(t)
    const file=path.join(dir,remote?'hub-state.json':'mindflow.json')
    const {manageLocalMindflowQueue}=await import('../context-dock-plugin/src/mindflow-core.mjs')
    const messageQueue=['a','b','c'].map(id=>({id,text:id,fileMeta:[{name:id+'.md'}]}))
    // Hold automatic dispatch while checking the persisted order, even without a live Orca worker.
    const node={id:'n',planId:'manual-hold',messageQueue,inputs:[],outputs:[]}
    fs.writeFileSync(file,JSON.stringify({pages:[{id:'p',nodes:[node]}],activePageId:'p'}))
    async function move(itemId,change,expected) {
      const input={op:'reorder',pageId:'p',nodeId:'n',itemId,...change}
      const result=remote ? (await remote.api('request',{name:'mindflow.queue',input})).output
        : await manageLocalMindflowQueue(dir,input)
      const queue=result.snapshot.pages[0].nodes[0].messageQueue
      assert.deepEqual(queue.map(q=>q.id),[...expected])
      assert.deepEqual(queue.map(q=>q.fileMeta[0].name),[...expected].map(id=>id+'.md'))
      assert.deepEqual(JSON.parse(fs.readFileSync(file)).pages[0].nodes[0].messageQueue,queue)
    }
    await move('c',{toIndex:0,dir:'down'},'cab')
    await move('c',{toIndex:2},'abc')
    await move('c',{toIndex:-50},'cab')
    await move('c',{toIndex:100},'abc')
    await move('b',{toIndex:1},'abc')
    await move('gone',{toIndex:0},'abc')
    await move('c',{dir:'up'},'acb')
    await move('c',{dir:'down'},'abc')
  })
}

test('both queue trays expose pointer and keyboard reorder without step buttons',()=>{
  for (const file of ['mindflow-hub/public/index.html','context-dock-plugin/src/editor.html']) {
    const html=fs.readFileSync(new URL('../'+file,import.meta.url),'utf8')
    assert.doesNotMatch(html,/data-queue-op="(?:up|down)"/)
    for (const key of ['withdraw','sendNow','remove']) assert.ok(html.includes('data-queue-op="'+key+'"'))
    for (const text of ['.queue-card.drop-before::before','.queue-card.drop-after::after','reordering-queue',
      'bindQueueReorder','Alt+ArrowUp Alt+ArrowDown','card.setPointerCapture(e.pointerId)']) assert.ok(html.includes(text),text)
  }
})

for (const mode of ['local','hub']) {
  test(mode+': client node IDs are idempotent and effort follows model capability',async t=>{
    const remote=mode==='hub'?await hub(t):null
    const dir=remote?.dir || fixture(t)
    const file=path.join(dir,remote?'hub-state.json':'mindflow.json')
    const root={id:'parent',agent:'codex',model:'gpt-6.3-astra',effort:'high',inputs:[],outputs:[]}
    fs.writeFileSync(file,JSON.stringify({pages:[{id:'p',nodes:[root]}],activePageId:'p'}))
    const nodeId='node_client_123'
    async function change(op,fields) {
      const payload={pageId:'p',nodeId,...fields}
      if (!remote) return mutateMindflowGraph(dir,{op,payload})
      const res=await remote.api('request',{name:'mindflow.mutate',input:{op,...payload}})
      if (!res.ok) throw Error(res.error)
      return res.output
    }
    await change('addNode',{parentId:'parent'})
    const nodes=(await change('addNode',{parentId:'parent'})).pages[0].nodes
    assert.equal(nodes.length,2)
    assert.equal(nodes[1].id,nodeId)
    assert.equal(nodes[1].effort,'high')
    const edit=async fields=>(await change('updateNode',fields)).pages[0].nodes[1]
    assert.equal((await edit({effort:'max'})).effort,'max')
    assert.equal((await edit({agent:'antigravity',model:'gemini-4-carbon'})).effort,'high')
    await assert.rejects(edit({effort:'max'}),/强度/)
    assert.equal((await edit({model:'gemini-pro-orchestrator'})).effort,'')
    assert.equal(JSON.parse(fs.readFileSync(file)).pages[0].nodes.length,2)
    const settings={nodeId:'node_custom_001',duty:'UI设计',parentId:'parent',agent:'codex',model:'gpt-6.3-astra',host:'mini',effort:'max',title:'test',note:'  备注  ',prompt:'执行',offset:{x:8,y:20}}
    const created=(await change('addNode',settings)).pages[0].nodes.at(-1)
    for (const [key,value] of Object.entries(settings)) assert.deepEqual(created[key==='nodeId'?'id':key],key==='note'?'备注':value,key)
    const child=(await change('addNode',{nodeId:'node_custom_002',parentId:created.id,agent:'antigravity',model:'gemini-4-carbon'})).pages[0].nodes.at(-1)
    assert.equal(child.effort,'high')
    assert.equal(child.duty,'')
    assert.equal((await edit({duty:'  '+ '动'.repeat(40)})).duty,'动'.repeat(32))
    assert.equal((await edit({note:'测试'})).duty.length,32)
    assert.equal((await edit({duty:''})).duty,'')
    const imported=await change('importSession',{orcaSessionId:'duty-sid',title:'导入',duty:' 研究 '})
    assert.equal(imported.pages[0].nodes.at(-1).duty,'研究')
    await change('importSession',{orcaSessionId:'duty-sid',duty:'审校'})
    assert.equal(JSON.parse(fs.readFileSync(file)).pages[0].nodes.at(-1).duty,'审校')
  })
}

test('effort launch arguments, narrowly scoped CLI fallback and session reconciliation',async()=>{
  const {launchWithEffort,effortChanged}=await import('../mindflow-hub/subagent.mjs')
  const {syncLiveModel}=await import('../mindflow-hub/team.mjs')
  const node={agent:'codex',model:'gpt-6.3-astra'}
  syncLiveModel(node,node.model,'high')
  assert.equal(node.effort,'high')
  assert.equal(effortChanged(node),false)
  node.effort='max'
  syncLiveModel(node,node.model,'high')
  assert.equal(effortChanged(node),true)
  const args=['agent','launch','--model',node.model]
  const calls=[]
  const result=await launchWithEffort(async cmd=>{
    calls.push(cmd)
    if (cmd.includes('--effort')) throw Error('unknown option --effort')
    return {sessionId:'s'}
  },args,{},node)
  assert.deepEqual(calls,[[...args,'--effort','max'],args])
  assert.equal(result.launchedEffort,'')
  await assert.rejects(launchWithEffort(async()=>{throw Error('timeout')},args,{},node),/timeout/)
  assert.equal(effortChanged({...node,effort:''}),false)
})

test('Hub sends existing default effort in place and relays an explicit change',async t=>{
  const {api}=await hub(t)
  const beat=()=>api('worker/heartbeat',{workerId:'mac',capabilities:{chatHandoff:true},agents:[{orcaSessionId:'s1',state:'done',updatedAt:Date.now()}]})
  await beat()
  const ids={pageId:'page_default',nodeId:'node_root_1'}
  for (const [effort,changed] of [['',false],['high',false],['low',true]]) {
    if (effort) await beat()
    await api('request',{name:'mindflow.mutate',input:{op:'updateNode',...ids,effort}})
    const pending=api('request',{name:'mindflow.runNode',input:{...ids,promptOverride:'test'}})
    const {jobs:[job]}=await api('worker/poll?workerId=mac')
    assert.equal(job.payload.modelChanged,changed)
    assert.equal(job.payload.chatHandoff,changed)
    assert.equal(job.payload.node.effort,effort)
    await api('worker/result',{jobId:job.jobId,result:{delivery:'confirmed',workerId:'mac',orcaSessionId:changed?'s2':'s1'}})
    assert.equal((await pending).output.pages[0].nodes[0].launchedEffort,changed?'low':'')
  }
})

test('restarted Hub delivers queued screenshot and file from disk and deletes only after acknowledgement',async t=>{
  const first=await hub(t)
  const ids={pageId:'page_default',nodeId:'node_root_1'}
  const images=[{name:'screen.png',dataUrl:'data:image/png;base64,iVBORw0KGgo='}]
  const files=[{name:'note.md',dataUrl:'data:text/markdown;base64,SGVsbG8='}]
  const input={op:'enqueue',...ids,text:'带图',images,files}
  const res=await first.api('request',{name:'mindflow.queue',input})
  const [queued]=res.output.snapshot.pages[0].nodes[0].messageQueue
  const file=path.join(first.dir,'queue-payloads',queued.id+'.json')
  assert.deepEqual(JSON.parse(fs.readFileSync(file)),{images,files})
  assert.doesNotMatch(fs.readFileSync(path.join(first.dir,'hub-state.json'),'utf8'),/base64/)
  await new Promise(resolve=>first.server.close(resolve))
  const second=await hub(t,first.dir)
  await second.api('worker/heartbeat',{workerId:'mac',capabilities:{pasteImages:true,pasteFiles:true}})
  const {jobs:[job]}=await second.api('worker/poll?workerId=mac')
  assert.deepEqual(job.payload.images,images)
  assert.deepEqual(job.payload.files,files)
  assert.ok(fs.existsSync(file))
  await second.api('worker/result',{jobId:job.jobId,result:{workerId:'mac',orcaSessionId:'restored'}})
  assert.equal(second.buildSnapshot().pages[0].nodes[0].messageQueue.length,0)
  assert.ok(!fs.existsSync(file))
})

test('local vault recovers queued attachments after module restart and cleans up withdraw and remove',async t=>{
  const dir=fixture(t)
  const ids={pageId:'p',nodeId:'n'}
  const node={id:'n',planId:'hold',inputs:[],outputs:[]}
  fs.writeFileSync(path.join(dir,'mindflow.json'),JSON.stringify({pages:[{id:'p',nodes:[node]}],activePageId:'p'}))
  const {manageLocalMindflowQueue:enqueue}=await import('../context-dock-plugin/src/mindflow-core.mjs')
  const images=[{name:'screen.png',dataUrl:'data:image/png;base64,iVBORw0KGgo='}]
  const input={op:'enqueue',...ids,text:'test',images}
  await enqueue(dir,input)
  const {snapshot}=await enqueue(dir,input)
  const [first,second]=snapshot.pages[0].nodes[0].messageQueue
  const {manageLocalMindflowQueue:afterRestart}=await import('../context-dock-plugin/src/mindflow-core.mjs?restart')
  const result=await afterRestart(dir,{...ids,op:'withdraw',itemId:first.id})
  assert.deepEqual(result.withdrawn.images,images)
  const directory=path.join(dir,'.queue-payloads')
  assert.deepEqual(fs.readdirSync(directory),[second.id+'.json'])
  await assert.rejects(afterRestart(dir,{...ids,op:'sendNow',itemId:second.id}),/派活/)
  assert.ok(fs.existsSync(path.join(directory,second.id+'.json')))
  await afterRestart(dir,{...ids,op:'remove',itemId:second.id})
  assert.deepEqual(fs.readdirSync(directory),[])
})

test('missing queue payload never silently degrades to a text-only send',async t=>{
  const dir=fixture(t)
  const {createMessageQueue}=await import('../mindflow-hub/queue.mjs')
  const node={id:'n',messageQueue:[{id:'q_missing',text:'read the screenshot',imageMeta:[{name:'x.png'}]}]}
  const state={pages:[{id:'p',nodes:[node]}]}
  let sent=false
  const queue=createMessageQueue({dir,read:()=>state,save:fn=>fn(state),send:()=>{sent=true}})
  const input={pageId:'p',nodeId:'n',itemId:'q_missing'}
  await assert.rejects(queue.deliver(input),/附件缺失/)
  assert.equal(sent,false)
  assert.ok(node.messageQueue[0].sendError)
  await queue.mutate({...input,op:'remove'})
  assert.equal(node.messageQueue.length,0)
})

test('ambiguous launch selects the matching main worktree once and preserves prompt and effort',async()=>{
  const {withDeliveryRule}=await import('../mindflow-hub/prompt-decoder.mjs')
  const {launchWithEffort,exactWorktreeSelector}=await import('../mindflow-hub/subagent.mjs')
  const dir='/Users/test/博士 开题'
  const virtual={path:dir,worktreeId:'repo::'+dir+'::workspace:sub'}
  const folder={path:dir,worktreeId:'folder:'+dir}
  const main={path:dir+'/',worktreeId:'repo::'+dir}
  const worktrees=[{path:dir+'2',worktreeId:'other'},virtual,folder,main]
  assert.equal(exactWorktreeSelector([virtual,folder],dir),folder.worktreeId)
  assert.equal(exactWorktreeSelector([virtual],dir),'id:'+virtual.worktreeId)
  assert.equal(exactWorktreeSelector(worktrees,'/absent'),undefined)
  const args=['agent','launch','--model','m','--worktree','path:'+dir,'--prompt','path:'+dir]
  const calls=[]
  const run=async (cmd,options)=>{
    calls.push(cmd)
    if (calls.length===1) throw Object.assign(Error('Multiple matching worktrees'),{code:'selector_ambiguous'})
    if (cmd[0]==='worktree') {
      assert.deepEqual(options,{cwd:dir,timeoutMs:6000})
      return {worktrees}
    }
    return {orcaSessionId:'ok'}
  }
  const result=await launchWithEffort(run,args,{cwd:dir},{model:'m',effort:'high'})
  assert.equal(result.orcaSessionId,'ok')
  assert.equal(calls.length,3)
  assert.deepEqual(calls[1],['worktree','ps','--limit','200'])
  assert.deepEqual(calls[2],['agent','launch','--model','m','--effort','high','--worktree','id:'+main.worktreeId,'--prompt',withDeliveryRule('path:'+dir)])
  assert.equal(args[5],'path:'+dir)
  let launches=0
  await assert.rejects(launchWithEffort(async cmd=>{
    if(cmd[0]==='worktree')return {worktrees}
    launches++
    throw Error('selector_ambiguous')
  },args,{cwd:dir},{model:'m'}),/selector_ambiguous/)
  assert.equal(launches,2)
})

for (const mode of ['local','hub']) test(mode+': retrying a client queue ID preserves original message and payload',async t=>{
  const remote=mode==='hub'?await hub(t):null
  const dir=remote?.dir || fixture(t)
  const file=path.join(dir,remote?'hub-state.json':'mindflow.json')
  const {manageLocalMindflowQueue}=await import('../context-dock-plugin/src/mindflow-core.mjs')
  const node={id:'n',planId:'manual-hold',inputs:[],outputs:[]}
  fs.writeFileSync(file,JSON.stringify({pages:[{id:'p',nodes:[node]}],activePageId:'p'}))
  const itemId='q_client_123', images=[{name:'screen.png',dataUrl:'data:image/png;base64,iVBORw0KGgo='}]
  async function change(params) {
    const input={op:'enqueue',pageId:'p',nodeId:'n',itemId,text:'original',...params}
    return remote ? (await remote.api('request',{name:'mindflow.queue',input})).output : manageLocalMindflowQueue(dir,input)
  }
  await change({images})
  const {snapshot}=await change({text:'retry'})
  const saved=snapshot.pages[0].nodes[0]
  assert.deepEqual(saved.messageQueue.map(q=>[q.id,q.text]),[[itemId,'original']])
  assert.equal(saved.queueRevision,1)
  assert.deepEqual((await change({op:'withdraw'})).withdrawn.images,images)
  assert.notEqual((await change({itemId:'../invalid'})).snapshot.pages[0].nodes[0].messageQueue[0].id,'../invalid')
})

test('repeated Vault deliveries keep the newest file and never inherit its archive wrapper',async t=>{
  const dir=fixture(t), nodeId='session/structured-agent-session-a'
  const file=path.join(dir,'exemplars.md'), draft=path.join(dir,'draft.xml')
  for (const name of [file,draft]) fs.writeFileSync(name,'test')
  vault.recordTaskOutput(dir,{nodeId,title:'初稿',summary:'旧版',files:[file]})
  const {snapshot}=vault.recordTaskOutput(dir,{nodeId,title:'定稿',summary:'新版',files:[file,draft]})
  const runs=snapshot.nodes.find(n=>n.id===nodeId).outputs
  assert.equal(runs.length,2)
  assert.ok(runs.every(run=>run.files.some(f=>f.filePath===run.resultMdPath)))
  const {collectRunOutputs}=await import('../mindflow-hub/context.mjs')
  const outputs=collectRunOutputs(runs)
  assert.deepEqual(outputs.map(o=>[o.filePath,o.summary]),[[file,'新版'],[draft,'新版']])
  const page={id:'p',nodes:[{id:'parent',orcaSessionId:'a',inputs:[],outputs:[{title:'old',filePath:file}]}]}
  fs.writeFileSync(path.join(dir,'mindflow.json'),JSON.stringify({pages:[page],activePageId:'p'}))
  const snap=await mutateMindflowGraph(dir,{op:'addNode',payload:{pageId:'p',parentId:'parent'}})
  const [parent,child]=snap.pages[0].nodes
  assert.deepEqual(parent.outputs,outputs)
  assert.deepEqual(child.inputs.map(o=>o.filePath),[file,draft])
})

test('legacy outputs normalize paths, keep external result.md and label summary-only runs',async()=>{
  const {collectRunOutputs,cleanNodeOutputs}=await import('../mindflow-hub/context.mjs')
  const result=(id,summary)=>({title:'result.md',filePath:'/vault/outputs/'+id+'/result.md',summary})
  const a=result('a','阶段总结'), b=result('b','阶段总结')
  const external={title:'result.md',filePath:'/docs/result.md'}
  assert.deepEqual(cleanNodeOutputs([a,b,external,{...external,filePath:'/docs/./result.md'}]),[external])
  assert.deepEqual(cleanNodeOutputs([a,b]).map(o=>o.title),['阶段总结'])
  const runs=[a,b].map((r,i)=>({title:'技术结论',createdAt:i+1,resultMdPath:r.filePath,files:[{name:'result.md',filePath:r.filePath}]}))
  assert.deepEqual(collectRunOutputs(runs).map(o=>[o.title,o.filePath]),[['技术结论',b.filePath]])
  assert.equal(collectRunOutputs([{title:'归档',files:[{name:'result.md',filePath:'C:\\outputs\\a\\result.md'}]}])[0].title,'归档')
})

test('local subagent persists the chosen launch settings and forwards effort to CLI',async t=>{
  const dir=fixture(t), bin=path.join(dir,'fake-orca')
  fs.writeFileSync(bin,`#!/bin/sh
if [ "$1 $2" = "agent launch" ]; then
  echo "$@" > '${dir}/launch-args'
  echo '{"orcaSessionId":"local-child"}'
else
  echo '{}'
fi`,{mode:0o755})
  fs.writeFileSync(path.join(dir,'mindflow.json'),JSON.stringify({activePageId:'p',pages:[{id:'p',workDir:dir,projectHost:'local',nodes:[{id:'parent',host:'local',inputs:[],outputs:[]}]}]}))
  const original=process.env.ORCA_CLI_COMMAND
  process.env.ORCA_CLI_COMMAND=bin
  try {
    const {spawnLocalMindflowSubagent}=await import('../context-dock-plugin/src/mindflow-core.mjs?spawn-options')
    const res=await spawnLocalMindflowSubagent(dir,{pageId:'p',parentNodeId:'parent',workDir:dir,host:'local',modelQuery:'codex::gpt-6.3-astra',title:'检查',prompt:'执行',effort:'max',duty:' 绘图 ',note:'  备注 '})
    const node=res.snapshot.pages[0].nodes.find(n=>n.id===res.childNodeId)
    assert.equal(node.note,'备注')
    assert.equal(node.duty,'绘图')
    assert.equal(node.launchedEffort,'max')
    const args=fs.readFileSync(path.join(dir,'launch-args'),'utf8')
    assert.match(args,/--model gpt-6.3-astra/)
    assert.match(args,/--effort max/)
  } finally { process.env.ORCA_CLI_COMMAND=original }
})

test('server addresses distinguish SSH ports and paths from GitHub remotes and credentials',async()=>{
  const {parseServerSource:parse}=await import('../mindflow-hub/context.mjs')
  assert.deepEqual(parse('ssh://ops@Example.org:2222/opt/app/'),{transport:'ssh',sshTarget:'ops@example.org:2222',deployPath:'/opt/app'})
  assert.equal(parse('ops@host:/srv/app').deployPath,'/srv/app')
  assert.equal(parse('ops@host:22').sshTarget,'ops@host')
  assert.equal(parse('ops@[::1]:2200').sshTarget,'ops@[::1]:2200')
  for (const value of ['git@github.com:a/b.git','ssh://git@github.com/a/b','ssh://admin:password@host/app','ops@host:0','ops@host:65536','/tmp/app','user@host:/dir?key=123']) assert.equal(parse(value),null)
})

for (const mode of ['local','hub']) test(mode+': server bindings persist, reuse targets by directory and require explicit deployment',async t=>{
  const {resolveNodeTeam,teamPromptPrefix,taskInputs}=await import('../mindflow-hub/team.mjs')
  const {contextHeader}=await import('../mindflow-hub/context.mjs')
  const remote=mode==='hub'?await hub(t):null
  const dir=remote?.dir || fixture(t)
  const file=path.join(dir,remote?'hub-state.json':'mindflow.json')
  fs.writeFileSync(file,JSON.stringify({pages:[{id:'p',nodes:[{id:'a'},{id:'b'}]}],activePageId:'p'}))
  async function change(op,data) {
    const payload={pageId:'p',...data}
    if (!remote) return mutateMindflowGraph(dir,{op,payload})
    const res=await remote.api('request',{name:'mindflow.mutate',input:{op,...payload}})
    if (!res.ok) throw Error(res.error)
    return res.output
  }
  const target={name:'预发',transport:'ssh',sshTarget:'ops@server:2222',deployPath:'/opt/app',note:'私人备注'}
  const saved=await change('upsertDeployTarget',target)
  assert.deepEqual(saved.deployTargets,JSON.parse(fs.readFileSync(file)).deployTargets)
  const targetId=saved.deployTargets[0].id
  const params={...target,targetId,title:target.name,resourceType:'server',connectToTaskId:'a',connectDirection:'downstream'}
  await change('addResourceNode',{targetId,resourceType:'server',connectToTaskId:'a',connectDirection:'downstream'})
  await change('addResourceNode',{...params,deployPath:'/opt/app/'})
  const snap=await change('addResourceNode',{...params,connectToTaskId:'b'})
  const [a,b,r]=snap.pages[0].nodes
  assert.equal(snap.pages[0].nodes.length,3)
  assert.deepEqual(a.downstreamIds,[r.id])
  assert.deepEqual(b.downstreamIds,[r.id])
  const team=resolveNodeTeam(snap,{nodeId:'a'})
  for (const launching of [true,false]) {
    const prompt=teamPromptPrefix(team,launching)
    assert.match(prompt,/仅当用户明确要求部署.*绝不自动触发部署/)
    assert.match(prompt,/下游部署目标服务器: 预发.*ops@server:2222.*\/opt\/app/)
    assert.doesNotMatch(prompt,/飞书文档|私人备注/)
  }
  const next=await change('addResourceNode',{...params,deployPath:'/opt/b',connectDirection:'upstream'})
  assert.equal(next.pages[0].nodes.length,4)
  const inputs=taskInputs(next.pages[0],next.pages[0].nodes[0])
  assert.equal(inputs[0].kind,'server')
  assert.match(contextHeader(inputs),/上游环境服务器.*只读/)
  await change('updateResourceNode',{nodeId:r.id,title:'测试机',deployPath:'/srv/app'})
  const removed=await change('removeDeployTarget',{targetId})
  assert.deepEqual(removed.deployTargets,[])
  assert.equal(removed.pages[0].nodes[2].deployPath,'/srv/app')
  assert.deepEqual(removed.pages[0].nodes[0].downstreamIds,[r.id])
})

test('task previews resolve literal filenames first, limit text and block credential aliases',async t=>{
  const {readTaskFile,readWorkerTaskFile}=await import('../mindflow-hub/attachments-local.mjs')
  const workDir=fixture(t)
  const read=filePath=>readTaskFile({workDir,filePath})
  fs.writeFileSync(path.join(workDir,'a.md'),'设计规格')
  fs.writeFileSync(path.join(workDir,'a.md:42'),'literal')
  assert.equal(read('a.md:42').text,'literal')
  assert.equal(read('./a.md:120:5').text,'设计规格')
  assert.equal(read('a.md#L10-L20').text,'设计规格')
  for (const name of ['bot-secrets.json','.mindflow-bot-secrets.json']) {
    fs.writeFileSync(path.join(workDir,name),'sensitive')
    assert.throws(()=>read(name+':2'),/凭据/)
  }
  fs.symlinkSync('bot-secrets.json',path.join(workDir,'alias'))
  assert.throws(()=>read('alias'),/凭据/)
  assert.doesNotMatch(read('.').text,/bot-secrets/)
  assert.match(read('.').text,/a\.md/)
  fs.writeFileSync(path.join(workDir,'big.txt'),'x'.repeat(70000))
  assert.equal(read('big.txt').text.length,65536)
  assert.equal(read('big.txt').truncated,true)
  const filePath=path.join(fixture(t),'external.md')
  fs.writeFileSync(filePath,'external')
  const payload={workDir,filePath,orcaSessionId:'sid'}
  await assert.rejects(readWorkerTaskFile(payload,async()=>({entries:[]})),/会话/)
  assert.equal((await readWorkerTaskFile(payload,async()=>({entries:[{text:'[链接]('+filePath+')'}]}))).text,'external')
  assert.equal((await readWorkerTaskFile({...payload,filePath:filePath+'#L2'},async()=>({
    entries:[{text:'[早期链接]('+filePath+'#L2)'}]
  }))).text,'external')
  const {dispatchHubAction}=await import('../context-dock-plugin/src/action-router.mjs')
  assert.equal((await dispatchHubAction('file.readText',{filePath:'a.md:120:5',workDir})).text,'设计规格')
  await assert.rejects(dispatchHubAction('file.open',{filePath:'alias',workDir}),/凭据/)
})

test('Hub resolves drops on the selected worker and adds the returned reference without an upload job',async t=>{
  const {api,buildSnapshot}=await hub(t)
  for (const workerId of ['macbook','mini']) await api('worker/heartbeat',{workerId,agents:[]})
  const page=buildSnapshot().pages[0]
  const size=200*1024*1024,filePath='/Users/demo/large.zip'
  const items=[{name:'large.zip',size,lastModified:12345}]
  const pending=api('request',{name:'clipboard.resolveDroppedFiles',input:{items,host:'mini',workDir:'/Users/demo'}})
  const {jobs:[job]}=await api('worker/poll?workerId=mini')
  assert.equal(job.type,'resolveDroppedFiles')
  assert.deepEqual(job.payload.items,items)
  await api('worker/result',{jobId:job.jobId,workerId:'mini',result:{matches:[{index:0,filePath,size,isDirectory:false}]}})
  const {output:{host,matches}}=await pending
  assert.equal(host,'mini')
  const {output}=await api('request',{name:'mindflow.createCanvasFileNode',input:{pageId:page.id,host,...matches[0]}})
  const node=output.snapshot.pages[0].nodes.find(n=>n.id===output.nodeId)
  assert.equal(node.host,'mini')
  assert.equal(node.size,size)
  assert.equal(node.filePath,filePath)
})

test('Hub stop uses the session owner and an explicit run leaves queued work paused',async t=>{
  const dir=fixture(t)
  const node={id:'n',host:'mini',launchedHost:'mac',orcaSessionId:'sid',inputs:[],messageQueue:[{id:'q_test123',text:'待发'}]}
  fs.writeFileSync(path.join(dir,'hub-state.json'),JSON.stringify({pages:[{id:'p',nodes:[node]}],activePageId:'p'}))
  const {api,buildSnapshot}=await hub(t,dir)
  const beat=state=>api('worker/heartbeat',{workerId:'mac',agents:[{orcaSessionId:'sid',state}]})
  await beat('working')
  const input={pageId:'p',nodeId:'n'}
  const stop=api('request',{name:'mindflow.stopNode',input})
  const {jobs:[job]}=await api('worker/poll?workerId=mac')
  assert.equal(job.type,'stopNode')
  assert.equal(job.payload.orcaSessionId,'sid')
  await api('worker/result',{jobId:job.jobId,result:{mode:'requested'}})
  const stopped=(await stop).output.snapshot.pages[0].nodes[0]
  assert.equal(stopped.queuePaused,true)
  assert.equal(stopped.messageQueue[0].text,'待发')
  await beat('done')
  await api('request',{name:'mindflow.mutate',input:{...input,op:'updateNode',host:'mac'}})
  const run=api('request',{name:'mindflow.runNode',input:{...input,promptOverride:'主动发送'}})
  const {jobs:[next]}=await api('worker/poll?workerId=mac')
  assert.equal(next.type,'runNode')
  assert.match(next.payload.node.prompt,/主动发送/)
  await api('worker/result',{jobId:next.jobId,result:{delivery:'confirmed',workerId:'mac',orcaSessionId:'sid'}})
  assert.equal((await run).ok,true)
  const afterRun=buildSnapshot().pages[0].nodes[0]
  assert.equal(afterRun.queuePaused,true)
  assert.equal(afterRun.messageQueue[0].id,'q_test123')
})

test('local stop cancels the in-flight CLI and does not wake the completed session or drain attachments',async t=>{
  const dir=fixture(t), bin=path.join(dir,'fake-orca')
  const original=process.env.ORCA_CLI_COMMAND
  process.env.ORCA_CLI_COMMAND=bin
  t.after(()=>{process.env.ORCA_CLI_COMMAND=original})
  fs.writeFileSync(bin,`#!/bin/sh
if [ "$1 $2" = "agent send" ]; then
  echo "$@" >> '${dir}/calls'
  exec /bin/sleep 8
elif [ "$1 $2" = "agent show" ]; then
  echo '{"kind":"chat","places":[{"state":"done"}]}'
else
  echo '{}'
fi`,{mode:0o755})
  const node={id:'n',host:'local',orcaSessionId:'sid',inputs:[],messageQueue:[{id:'q_pending',text:'保留',fileMeta:[{name:'file.txt'}]}]}
  fs.writeFileSync(path.join(dir,'mindflow.json'),JSON.stringify({activePageId:'p',pages:[{id:'p',workDir:dir,nodes:[node]}]}))
  const {runOrSteerMindflowNode,stopMindflowNode}=await import('../context-dock-plugin/src/mindflow-core.mjs?offline-stop')
  const ids={pageId:'p',nodeId:'n'}
  const cancelled=assert.rejects(runOrSteerMindflowNode(dir,{...ids,promptOverride:'正在派发'}),/已取消派发/)
  for (let i=0;i<300 && !fs.existsSync(dir+'/calls');i++) await new Promise(r=>setTimeout(r,20))
  assert.ok(fs.existsSync(dir+'/calls'))
  const result=await stopMindflowNode(dir,ids)
  await cancelled
  assert.equal(result.mode,'already_done')
  assert.equal(result.snapshot.pages[0].nodes[0].queuePaused,true)
  assert.deepEqual(result.snapshot.pages[0].nodes[0].messageQueue,node.messageQueue)
  assert.doesNotMatch(fs.readFileSync(dir+'/calls','utf8'),/停止指令|保留/)
})

test('offline loopback worker refreshes session status before returning the stop result',async t=>{
  const dir=fixture(t), bin=path.join(dir,'mock-cli')
  fs.writeFileSync(bin,`#!/bin/sh
case "$1 $2" in
 "agent list")
   state=working
   if [ -f '${dir}/stop-request' ]; then state=done; fi
   printf '{"agents":[{"orcaSessionId":"sid","state":"%s"}]}' "$state";;
 "agent show") echo '{"kind":"chat","places":[{"state":"working"}]}';;
 "agent send") echo "$@" > '${dir}/stop-request'; echo '{}';;
 *) echo '{}';;
esac`,{mode:0o755})
  const node={id:'n',host:'mock',orcaSessionId:'sid',inputs:[]}
  fs.writeFileSync(path.join(dir,'hub-state.json'),JSON.stringify({pages:[{id:'p',nodes:[node]}],activePageId:'p'}))
  const {api,server}=await hub(t,dir)
  const {startMindflowWorkerConnector}=await import('../mindflow-hub/worker-agent.mjs')
  const worker=startMindflowWorkerConnector({hubUrl:'http://127.0.0.1:'+server.address().port,
    token:'test',workerId:'mock',orcaBin:bin,vaultDir:path.join(dir,'no-vault')})
  try {
    await worker.triggerHeartbeat()
    const result=await api('request',{name:'mindflow.stopNode',input:{pageId:'p',nodeId:'n'}})
    assert.ok(result.ok,result.error)
    assert.equal(result.output.mode,'requested')
    assert.equal(result.output.snapshot.pages[0].nodes[0].liveState,'done')
    assert.match(fs.readFileSync(dir+'/stop-request','utf8'),/agent send orca_session_id:sid 【MindFlow停止指令】.*--now --json/)
  } finally {worker.stop()}
})

test('hidden repository sessions remain live on bound cards but undiscoverable otherwise, locally and on Hub',
  {skip:!fs.existsSync('/usr/bin/sqlite3')},async t=>{
  const {execFileSync}=await import('node:child_process')
  const dir=fixture(t), profile=path.join(dir,'profiles/local-default'), bin=path.join(dir,'fake-orca')
  const env=process.env
  process.env={...env,ORCA_CLI_COMMAND:bin,ORCA_USER_DATA_PATH:dir,CONTEXT_DOCK_VAULT:dir}
  delete process.env.CONTEXT_DOCK_DISABLE_ORCA_DB
  delete process.env.ORCA_PLUGIN_CHECK
  t.after(()=>{process.env=env})
  fs.mkdirSync(profile,{recursive:true})
  const worktreeId='repo::/mindflow-workspace'
  const ids=['PaperWriter','ReferenceSearch','unbound']
  const tabs=ids.map(id=>({id:'structured-agent-session-'+id,contentType:'agent-session',customLabel:id}))
  execFileSync('/usr/bin/sqlite3',[path.join(profile,'profile-state.db'),`
    CREATE TABLE profile_state_documents(domain,payload);
    CREATE TABLE profile_state_document_parts(domain,part_key,payload);
    INSERT INTO profile_state_documents VALUES ('repos','[{"id":"repo","hiddenAt":1797248363143}]');
    INSERT INTO profile_state_document_parts VALUES ('workspaceSession','["unifiedTabs","${worktreeId}"]','${JSON.stringify(tabs)}');`])
  const db=path.join(dir,'agent-session-domain.db')
  execFileSync('/usr/bin/sqlite3',[db,`
    CREATE TABLE journal_chat_state(session_id,epoch,derived_turn_item_id,last_activity_at);
    CREATE TABLE journal_items(session_id,epoch,ordinal,item_id,turn_id,kind,message_role,root,hidden,subagent_row,signed_out,payload_json);
    CREATE TABLE journal_removed_turns(session_id,epoch,turn_id);
    CREATE TABLE journal_item_tombstones(session_id,epoch,item_id);
    CREATE TABLE journal_queue_cards(session_id,epoch,state);
    CREATE TABLE agent_session_records(session_id,record_json);
    ${ids.map(id=>`INSERT INTO agent_session_records VALUES('${id}','{}');
      INSERT INTO journal_chat_state VALUES('${id}',1,'active',1);
      INSERT INTO journal_items VALUES('${id}',1,1,'turn','active','turn',null,1,0,0,0,'{"body":{"state":"running"}}');`).join('\n')}`])
  const cli=[{orcaSessionId:ids[0],worktreeId,state:'done',lastAssistantMessage:'正在整理'}]
  fs.writeFileSync(bin,`#!/bin/sh
if [ "$1 $2" = "agent list" ]; then echo '${JSON.stringify({agents:cli})}'; else echo '{}'; fi`,{mode:0o755})
  const {indexOrca}=await import('../context-dock-plugin/src/orca-index.mjs')
  const {agents}=await indexOrca([],cli)
  assert.deepEqual(agents.map(a=>[a.title,a.repoHidden,a.state]),ids.map(id=>[id,true,'working']))
  const nodes=ids.slice(0,2).map(id=>({id,title:id,host:'local',orcaSessionId:id,inputs:[]}))
  const data=JSON.stringify({pages:[{id:'p',nodes}],activePageId:'p'})
  for (const file of ['mindflow.json','hub-state.json']) fs.writeFileSync(path.join(dir,file),data)
  const {getMindflowSnapshot}=await import('../context-dock-plugin/src/mindflow-core.mjs?hidden-repo')
  const local=await getMindflowSnapshot(dir,{notifyBots:false})
  const {api,buildSnapshot}=await hub(t,dir)
  await api('worker/heartbeat',{workerId:'mac',agents})
  for (const snap of [local,buildSnapshot()]) {
    assert.deepEqual(snap.pages[0].nodes.map(n=>n.liveState),['working','working'])
    assert.equal(snap.pages[0].nodes[0].lastAssistantMessage,'正在整理')
    assert.equal(snap.totalRunning,2)
    assert.deepEqual(snap.orcaSessions.map(a=>a.orcaSessionId).sort(),ids.slice(0,2))
    assert.equal(snap.unboundLiveSessions.length,0)
  }
})

test('Hub pauses the queue on a failed heartbeat and requires explicit recovery',async t=>{
  const dir=fixture(t)
  const node={id:'n',host:'mac',orcaSessionId:'sid',inputs:[],messageQueue:[{id:'q_test123',text:'后续任务',expectedSessionId:'sid'}]}
  fs.writeFileSync(path.join(dir,'hub-state.json'),JSON.stringify({pages:[{id:'p',nodes:[node]}],activePageId:'p'}))
  const {api,buildSnapshot}=await hub(t,dir)
  const agent={orcaSessionId:'sid',state:'failed',failureKey:'e:1',lastError:'网络异常'}
  for (const agents of [[],[agent],[agent]]) {
    const {jobs}=await api('worker/heartbeat',{workerId:'mac',agents})
    assert.equal(jobs.length,0)
  }
  const snap=buildSnapshot(), failed=snap.pages[0].nodes[0]
  assert.equal(snap.totalRunning,0)
  assert.equal(failed.liveState,'failed')
  assert.equal(failed.lastError,'网络异常')
  assert.equal(failed.queuePaused,true)
  assert.equal(failed.messageQueue.length,1)
  await api('request',{name:'mindflow.queue',input:{pageId:'p',nodeId:'n',op:'resume'}})
  const {jobs:[next]}=await api('worker/poll?workerId=mac')
  assert.match(next.payload.node.prompt,/后续任务/)
  await api('worker/result',{jobId:next.jobId,result:{delivery:'confirmed',workerId:'mac',orcaSessionId:'sid'}})
})

test('Hub refuses blind handoffs and directs pinned answers to the original worker without applying staged changes',async t=>{
  const {api,dir,buildSnapshot}=await hub(t)
  const paused={queuePaused:true,queueFailure:'previous',queueRevision:12,messageQueue:[{id:'q_a'},{id:'q_b'}]}
  const task={...paused,id:'n',title:'source',host:'mac',agent:'codex',model:'astra',orcaSessionId:'old',
    launchedAgent:'antigravity',launchedModel:'neon',launchedHost:'mac'}
  fs.writeFileSync(path.join(dir,'hub-state.json'),JSON.stringify({activePageId:'p',pages:[{id:'p',nodes:[task]}]}))
  const ids={pageId:'p',nodeId:'n'}
  const run=extra=>api('request',{name:'mindflow.runNode',input:{...ids,promptOverride:'继续',...extra}})
  const beat=(state,chatHandoff)=>api('worker/heartbeat',{workerId:'mac',capabilities:{chatHandoff},agents:[{orcaSessionId:'old',state}]})
  await beat('done',false)
  assert.match((await run()).error,/更新.*Worker/)
  await beat('working',true)
  assert.match((await run()).error,/队列/)
  await beat('done',true)
  const pending=run()
  const {jobs:[job]}=await api('worker/poll?workerId=mac')
  assert.equal(job.payload.chatHandoff,true)
  assert.equal(job.payload.node.orcaSessionId,'old')
  await api('worker/result',{jobId:job.jobId,ok:false,error:'无法读取原会话'})
  assert.match((await pending).error,/无法读取原会话/)
  assert.equal(buildSnapshot().pages[0].nodes[0].orcaSessionId,'old')
  await api('worker/heartbeat',{workerId:'mini'})
  await api('request',{name:'mindflow.mutate',input:{...ids,op:'updateNode',host:'mini'}})
  await beat('working',true)
  assert.match((await run({answerQuestion:true,expectedSessionId:'stale'})).error,/已切换/)
  await beat('waiting',true)
  const reply=run({answerQuestion:true,expectedSessionId:'old',steer:false,forceNewLaunch:true})
  const {jobs:[answer]}=await api('worker/poll?workerId=mac')
  assert.equal(answer.payload.modelChanged,false)
  assert.equal(answer.payload.chatHandoff,false)
  assert.equal(answer.payload.forceNewLaunch,false)
  assert.equal(answer.payload.steer,true)
  assert.equal(answer.payload.expectedSessionId,'old')
  assert.equal(answer.payload.questionRelay,true)
  await api('worker/result',{jobId:answer.jobId,result:{orcaSessionId:'old',workerId:'mac',mode:'steered'}})
  assert.equal((await reply).output.answerDelivery,'requested')
  await beat('done',true)
  const failure=run({answerQuestion:true,expectedSessionId:'old'})
  const {jobs:[retry]}=await api('worker/poll?workerId=mac')
  assert.equal(retry.payload.steer,true)
  await api('worker/result',{jobId:retry.jobId,ok:false,error:'拒绝发送'})
  assert.match((await failure).error,/拒绝发送/)
  const stored=JSON.parse(fs.readFileSync(path.join(dir,'hub-state.json'))).pages[0].nodes[0]
  for (const [key,value] of Object.entries(paused)) assert.deepEqual(stored[key],value)
  assert.equal(stored.host,'mini')
  assert.equal(stored.launchedModel,'neon')
  assert.equal(stored.launchedHost,'mac')
})

test('loopback Worker reads previous session at launch, without putting full history in Hub state',async t=>{
  const dir=fixture(t), bin=path.join(dir,'mock-orca')
  fs.writeFileSync(bin,`#!/bin/sh
case "$1 $2" in
  "agent list") echo '{"agents":[{"orcaSessionId":"old","state":"done"}]}' ;;
  "agent read") echo '{"entries":[{"role":"user","text":"only-on-worker"},{"role":"assistant","text":"just finished"}]}' ;;
  "agent launch") echo "$@" > '${dir}/launch'; echo '{"orcaSessionId":"fresh"}' ;;
  *) echo '{}' ;;
esac`,{mode:0o755})
  const node={id:'n',title:'Example',host:'mock',agent:'codex',model:'gpt-6.3-astra',launchedHost:'mock',
    launchedAgent:'antigravity',launchedModel:'gemini-4-neon',orcaSessionId:'old',inputs:[]}
  const stateFile=path.join(dir,'hub-state.json')
  fs.writeFileSync(stateFile,JSON.stringify({activePageId:'p',pages:[{id:'p',workDir:dir,nodes:[node]}]}))
  const {api,server}=await hub(t,dir)
  const {startMindflowWorkerConnector}=await import('../mindflow-hub/worker-agent.mjs')
  const worker=startMindflowWorkerConnector({hubUrl:'http://127.0.0.1:'+server.address().port,
    token:'test',workerId:'mock',orcaBin:bin,vaultDir:path.join(dir,'no-vault')})
  try {
    await worker.triggerHeartbeat()
    const res=await api('request',{name:'mindflow.runNode',input:{pageId:'p',nodeId:'n',promptOverride:'继续'}})
    assert.ok(res.ok,res.error)
    const cmd=fs.readFileSync(path.join(dir,'launch'),'utf8')
    assert.match(cmd,/【MindFlow 对话接力】\n.*only-on-worker.*just finished.*【当前节点任务：Example】\n继续/s)
    assert.doesNotMatch(fs.readFileSync(stateFile,'utf8'),/only-on-worker/)
    assert.equal(res.output.pages[0].nodes.find(n=>n.id==='n').orcaSessionId,'fresh')
  } finally {worker.stop()}
})

async function legacyFixture(t,{dir=fixture(t),workDir=dir,managedInputs=true}={}) {
  const file=path.join(dir,'hub-state.json')
  const node={id:'n',title:'Task',host:'mini',agent:'antigravity',model:'gemini-4-neon',effort:'low',
    launchedHost:'mini',launchedAgent:'antigravity',launchedModel:'old-model',orcaSessionId:'old',inputs:[]}
  if (!fs.existsSync(file)) fs.writeFileSync(file,JSON.stringify({activePageId:'p',pages:[
    {id:'p',workDir,nodes:[node]}, {id:'other',nodes:[{id:'bound',orcaSessionId:'taken'}]}]}))
  const {api,server}=await hub(t,dir)
  const state=()=>JSON.parse(fs.readFileSync(file))
  const beat=()=>api('worker/heartbeat',{workerId:'mini',capabilities:{managedInputs},agents:[
    {orcaSessionId:'old',state:'done'},{orcaSessionId:'existing',state:'done'}]})
  await beat()
  const run=(text='继续')=>api('request',{name:'mindflow.runNode',input:{pageId:'p',nodeId:'n',promptOverride:text}})
  const next=async(type,sid)=>{
    const {jobs}=await api('worker/poll?workerId=mini')
    assert.equal(jobs.length,1)
    const [job]=jobs
    assert.equal(job.type,type)
    if (sid) assert.equal(job.payload.orcaSessionId,sid)
    return {...job.payload,reply:(result,extra={})=>api('worker/result',{jobId:job.jobId,workerId:'mini',result,...extra})}
  }
  const history={orcaSessionId:'old',state:'done',entries:[{role:'user',text:'private-history'}]}
  const launch=async()=>{
    await (await next('readChat','old')).reply(history)
    return next('runNode')
  }
  return {state,dir,file,server,run,next,history,launch,beat}
}

test('legacy Worker relays only a verified fresh user turn and keeps history out of Hub state',async t=>{
  const f=await legacyFixture(t)
  const pending=f.run()
  const job=await f.launch()
  assert.match((await f.run()).error,/重复/)
  assert.equal(job.node.orcaSessionId,'')
  assert.ok(job.workflow && job.forceNewLaunch && job.modelChanged && !job.chatHandoff && !job.steer)
  assert.match(job.node.prompt,/【MindFlow 接力校验 [0-9a-f-]{36}】/)
  assert.match(job.node.prompt,/【MindFlow 对话接力】\n.*private-history.*【当前节点任务：Task】\n继续/s)
  await job.reply({orcaSessionId:'fresh',mode:'launched',workerId:'mini',launchedEffort:'low'})
  const verify=await f.next('readChat','fresh')
  assert.equal(f.state().pages[0].nodes[0].orcaSessionId,'old')
  assert.doesNotMatch(JSON.stringify(f.state()),/private-history/)
  await verify.reply({orcaSessionId:'fresh',state:'working',entries:[{role:'user',text:job.node.prompt}]})
  const result=await pending
  assert.ok(result.ok,result.error)
  const state=f.state()
  assert.equal(state.pages[0].nodes[0].orcaSessionId,'fresh')
  assert.equal(state.pages[0].nodes[0].prompt,'继续')
  assert.deepEqual(state.legacyHandoffs,{})
  assert.doesNotMatch(JSON.stringify(state),/private-history|接力校验/)
})

test('legacy read failures, mismatched owner and pending questions never launch',async t=>{
  const f=await legacyFixture(t)
  for (const [patch,extra] of [[{entries:[]}],[{orcaSessionId:'other'}],[{pendingQuestion:{}}],
    [{journal:{hasPendingQueue:true}}],[{}, {workerId:'wrong'}],[{}, {ok:false,error:'private-history'}]]) {
    const pending=f.run()
    await (await f.next('readChat','old')).reply({...f.history,...patch},extra)
    assert.match((await pending).error,/无法读取原会话|仍在运行/)
    assert.equal(f.state().legacyHandoffs,undefined)
    assert.equal(f.state().pages[0].nodes[0].orcaSessionId,'old')
  }
})

test('legacy invalid or lost launch receipts cannot rebind or dispatch twice',async t=>{
  for (const sid of ['','old','taken','existing',null]) {
    const f=await legacyFixture(t)
    const pending=f.run()
    const job=await f.launch()
    await job.reply({orcaSessionId:sid},sid===null?{ok:false,error:'unknown'}:{})
    assert.match((await pending).error,/未确认接力会话/)
    assert.match((await f.run()).error,/勿重复派发/)
    assert.equal(f.state().pages[0].nodes[0].orcaSessionId,'old')
  }
})

test('legacy verification survives restart, rejects echoes and rechecks all bindings at commit',async t=>{
  const f=await legacyFixture(t)
  const pending=f.run()
  const job=await f.launch()
  await job.reply({orcaSessionId:'fresh'})
  const text=job.node.prompt
  await (await f.next('readChat','fresh')).reply({orcaSessionId:'fresh',entries:[{role:'assistant',text}]})
  assert.match((await pending).error,/重新核验/)
  f.server.closeAllConnections()
  f.server.close()
  const retry=await legacyFixture(t,{dir:f.dir})
  assert.match((await retry.run('另一条消息')).error,/勿重复派发/)
  for (const [sid,body] of [['different',text],['fresh','wrong marker']]) {
    const result=retry.run()
    await (await retry.next('readChat','fresh')).reply({orcaSessionId:sid,entries:[{role:'user',text:body}]})
    assert.match((await result).error,/重新核验/)
  }
  const result=retry.run()
  const verify=await retry.next('readChat','fresh')
  const state=f.state()
  state.pages[1].nodes[0].orcaSessionId='fresh'
  fs.writeFileSync(f.file,JSON.stringify(state))
  await verify.reply({orcaSessionId:'fresh',entries:[{role:'user',text}]})
  assert.match((await result).error,/未确认接力会话/)
  assert.equal(f.state().pages[0].nodes[0].orcaSessionId,'old')
})

test('legacy projectless unmanaged Worker keeps one launch envelope and retries verification only',async t=>{
  const f=await legacyFixture(t,{workDir:'',managedInputs:false})
  const pending=f.run()
  const job=await f.launch()
  assert.equal(job.workflow,false)
  const {workerPrompt}=await import('../mindflow-hub/context.mjs')
  const text=workerPrompt(job.node,job.modelChanged)
  assert.equal(text.split('【当前节点任务：').length,2)
  assert.match(text,/private-history/)
  await job.reply({orcaSessionId:'new'})
  await (await f.next('readChat','new')).reply({orcaSessionId:'new',entries:[]})
  assert.match((await pending).error,/重新核验/)
  const retry=f.run()
  await (await f.next('readChat','new')).reply({orcaSessionId:'new',entries:[{role:'user',content:text}]})
  assert.equal((await retry).ok,true)
  assert.equal(f.state().pages[0].nodes[0].orcaSessionId,'new')
})

test('legacy source pagination is rechecked, flattened and bounded before launch',async t=>{
  const f=await legacyFixture(t)
  const pending=f.run()
  const cursor={epoch:'epoch',before:3}
  const tail={...f.history,epoch:'epoch',cursor,entries:[{ordinal:3,role:'assistant',text:'尾'.repeat(50000)+'END'}]}
  await (await f.next('readChat','old')).reply(tail)
  const older=await f.next('readChat','old')
  assert.deepEqual(older.cursor,cursor)
  const {workerPrompt}=await import('../mindflow-hub/context.mjs')
  const {buildHandoff,handoffBudget}=await import('../mindflow-hub/handoff.mjs')
  const prior=await buildHandoff({orcaSessionId:'old'},null,'',async()=>f.history)
  const text=workerPrompt({title:'Previous',prompt:'second turn'},true,prior)
  await older.reply({...f.history,epoch:'epoch',entries:[{role:'user',text,ordinal:2}]})
  await (await f.next('readChat','old')).reply(tail)
  const job=await f.next('runNode')
  const parts=job.node.prompt.split('【MindFlow 对话接力】\n')
  assert.equal(parts.length,2)
  const json=parts[1].split('\n')[0]
  assert.ok(Buffer.byteLength(json)<=handoffBudget)
  const data=JSON.parse(json)
  assert.ok(data.truncated)
  assert.equal(data.entries[0].text,'private-history')
  assert.equal(data.entries[1].text,'second turn')
  assert.match(data.entries.at(-1).text,/END$/)
  await job.reply({orcaSessionId:'new'})
  await (await f.next('readChat','new')).reply({orcaSessionId:'new',entries:[{role:'user',text:job.node.prompt}]})
  assert.equal((await pending).ok,true)
})

test('managed legacy Worker needs a known project and never guesses a new session for vault sync',async t=>{
  const f=await legacyFixture(t,{workDir:''})
  assert.match((await f.run()).error,/原项目目录/)
  assert.equal(f.state().legacyHandoffs,undefined)
  assert.equal(f.state().pages[0].nodes[0].orcaSessionId,'old')
})
