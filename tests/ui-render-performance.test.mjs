import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import {pathToFileURL} from 'node:url'

const current=new URL('../mindflow-ui/',import.meta.url)
function fixture(root=current) {
  const source=name=>fs.readFileSync(new URL(name+'.js',root),'utf8')
  const nav=source('navigation'),chat=source('chat')
  const slice=(code,start,end)=>code.slice(code.indexOf(start),code.indexOf(end))
  const snap={pages:[],orcaSessions:[],catalog:{projects:[],hosts:[{id:'local',label:'Mac',online:true}]}}
  const ui={snap,inspectorOpen:true,chatReqSeq:0,busyNodes:new Set()}
  const box={dataset:{}},noop=()=>{}
  const ctx=vm.createContext({ui,document:{getElementById:()=>box},composer:{value:''},
    ICONS:{spinner:'SPIN'},stripLeadingEmoji:String,unreadRootIds:()=>new Set(),imageMarkup:()=>'',
    queueKey:()=>'',pendingNodeCreates:new Map(),recentChats:new Map(),directCommands:{hide:noop,refresh:noop},
    chatViewport:()=>({before:noop}),restoreComposer:noop,showTaskDetails:noop,
    renderWorkflowTrees:noop,renderChrome:noop,trackChanges:noop,getNodeOptimisticSends:()=>[],
    repaintOptimisticInPlace:noop,turnFiles:{clear:noop,show:noop,fallback:noop},
    paintChat:(_,html)=>{box.html=html},renderPendingQuestion:noop})
  vm.runInContext(source('vendor/markdown-it'),ctx)
  vm.runInContext([source('runtime').match(/function esc\(str\) \{[\s\S]*?\n  \}/)[0],source('messages'),source('local-chat'),
    nav.split('  function locateTask')[0],slice(nav,'  function isNodeStoppable','  function updateSendAvailability'),
    source('projects').split('  function openProject')[0],source('sessions').split('  const openingSessions')[0],
    source('desk').split('  let seenChats')[0],source('resources').split('  function resourceEdgeLabel')[0],
    source('canvas').split('  function highlightSelectedNodeDomOnly')[0],
    chat.split('  function renderRelayHistory')[0],slice(chat,'  const chatBusy=','  const queueTray')].join('\n'),ctx)
  return {ctx,snap,ui,box}
}

test('目录索引保留同机工作树、规范化路径和首次匹配顺序，重新渲染时更新',()=>{
  const {ctx,snap}=fixture()
  const page={id:'p',nodes:[],projectHost:'mac',workDir:'/é/'}
  snap.pages=[page]
  snap.catalog.projects=[{id:'repo',title:'repo',hostId:'mac',workDir:'/e\u0301'}]
  const session={host:'mac',orcaSessionId:'s',workDir:'/branch',worktreeId:'repo::/branch'}
  snap.orcaSessions=[session,{...session,host:'other'},{...session,workDir:'/é'}]
  assert.equal(ctx.deskEntries()[0].session,session)
  snap.catalog.projects.push({id:'branch',title:'branch',hostId:'mac',workDir:'/branch/'})
  assert.equal(ctx.projectSessions(page)[0],snap.orcaSessions[2])
  assert.equal(ctx.deskEntries().length,1)
})

const node=i=>({id:'n'+i,title:'Task '+i,host:'local',agent:'antigravity',orcaSessionId:'s'+i,liveState:'done'})
function scenario(name,root,measureCalls=true) {
  const {ctx,snap,ui,box}=fixture(root)
  let calls=0
  if (name==='desk') {
    for (let i=0;i<120;i++) {
      const project={id:'p'+i,title:'Project '+i,workDir:'/sample/'+i,hostId:'local'}
      snap.catalog.projects.push(project)
      snap.pages.push({...project,nodes:[]})
    }
    snap.orcaSessions=Array.from({length:1200},(_,i)=>{
      const workDir=snap.pages[i%120].workDir
      if (!measureCalls) return {...node(i),workDir}
      return {...node(i),get workDir(){calls++;return workDir}}
    })
    return {run:()=>ctx.deskEntries().map(r=>r.key).join(),count:()=>calls}
  }
  if (name==='canvas') {
    const nodes=Array.from({length:220},(_,i)=>({...node(i),parentId:i?'n'+(i-1):null}))
    nodes.at(-1).liveState='working'
    snap.pages=[{id:'page',nodes}]
    const check=ctx.selfNodeRunning
    if (measureCalls) ctx.selfNodeRunning=(...args)=>{calls++;return check(...args)}
    return {run:()=>ctx.taskTreeHtml(snap.pages[0]),count:()=>calls,nodes}
  }
  const nodes=[node(0),node(1)]
  snap.pages=[{id:'page',nodes}]
  const entries=nodes.map(n=>Array.from({length:160},(_,i)=>({role:'assistant',ordinal:i,
    text:'**Result '+n.id+' '+i+'**\n\n- first\n- second'})))
  const render=ctx.renderChatStreamHtml
  if (measureCalls) ctx.renderChatStreamHtml=(...args)=>{calls++;return render(...args)}
  let index=1,reads=0,preview
  ctx.callHub=async method=>{
    assert.equal(method,'mindflow.readChat')
    reads++
    preview=box.html
    return {orcaSessionId:nodes[index].orcaSessionId,state:nodes[index].liveState,entries:entries[index]}
  }
  return {run:async()=>{
    index=1-index
    ui.inspectorNodeId=nodes[index].id
    assert.equal(await ctx.refreshInspectorChat(true),true,box.html?.slice(0,150))
    return preview
  },count:()=>calls,nodes,reads:()=>reads}
}

test('首屏不逐项目扫描会话，普通树线性统计，共享后代只计一次',()=>{
  const desk=scenario('desk')
  assert.equal(desk.run().split('chat:').length-1,1200)
  assert.ok(desk.count()<=2400)
  const tree=scenario('canvas')
  assert.equal(tree.run().match(/等待子任务/g).length,219)
  assert.ok(tree.count()<=440)
  tree.nodes.at(-1).extraParentIds=['n0']
  assert.doesNotMatch(tree.run(),/等待子任务 · 2/)
})

test('切回会话复用 HTML 并重读，状态变化时首帧立即更新',async()=>{
  const chat=scenario('chat')
  await chat.run()
  await chat.run()
  assert.match(await chat.run(),/Result n0 159/)
  assert.equal(chat.count(),2)
  assert.equal(chat.reads(),3)
  chat.nodes[1].liveState='working'
  assert.match(await chat.run(),/SPIN/)
  chat.nodes[0].liveState='interrupted'
  assert.match(await chat.run(),/当前轮已停止/)
})

// Optional comparison against an extracted source directory. Never gate on wall time.
if (process.env.MF_UI_BASELINE) test('isolated UI CPU medians',async()=>{
  for (const name of ['desk','canvas','chat']) {
    const pair=[pathToFileURL(process.env.MF_UI_BASELINE+'/'),current].map(root=>scenario(name,root,false))
    const samples=[[],[]]
    for (let i=0;i<11;i++) {
      const outputs=[]
      for (const k of i%2?[1,0]:[0,1]) {
        const start=performance.now()
        outputs[k]=await pair[k].run()
        if (i>=2) samples[k].push(performance.now()-start)
      }
      assert.ok(outputs[0]===outputs[1],name+' output differs')
    }
    console.log(name,samples.map(a=>a.sort((a,b)=>a-b)[4].toFixed(2)+' ms'))
  }
})
