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
})

async function hub(t) {
  const dir = fixture(t)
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
  return {dir,buildSnapshot,api}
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
    await api('worker/result',{jobId:job.jobId,result:{workerId:'mac',orcaSessionId:node.orcaSessionId||'child'}})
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
