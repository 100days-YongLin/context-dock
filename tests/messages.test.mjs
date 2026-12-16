import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

const source = name => fs.readFileSync(new URL('../mindflow-ui/'+name+'.js',import.meta.url),'utf8')
const context = vm.createContext({})
vm.runInContext(source('vendor/markdown-it'),context)
vm.runInContext(source('runtime').match(/function esc\(str\) \{[\s\S]*?\n  \}/)[0]+ '\n'+source('messages'),context)

test('only generated prompts are collapsed, preserving user line breaks',()=>{
  const task='【当前节点任务：Codex Chat】\n你好\n继续'
  const tail='可调用 context_dock MCP 的 get_active_context；完成后请调用 record_task_output 归档核心结论与产出文件。）'
  for (const header of ['', '【本节点挂载的输入上下文】\n资料\n\n', '【上游/前序节点接力背景】\n背景\n\n']) {
    for (const prefix of ['', '若上下文较多']) {
      assert.equal(context.unpackPrompt(header+task+'\n\n（注：'+prefix+tail),'你好\n继续')
    }
    assert.equal(context.unpackPrompt(header+task),header+task)
  }
})

test('chat markup escapes HTML and keeps code literal',()=>{
  const html=context.formatMessageBodyHtml('**示例** <img onerror=x> [链接](javascript:alert)\n```js\n**literal** <b>\n```')
  assert.match(html,/<strong>示例<\/strong>/)
  assert.match(html,/<code>\*\*literal\*\* &lt;b&gt;<\/code>/)
  assert.doesNotMatch(html,/<img|href=/)
})

test('Orca replies render block structures instead of literal separators',()=>{
  const html=context.formatMessageBodyHtml('## 记录\n\n---\n\n1. 摘要\n   - 内容\n\n> 引用\n\n| 文件 | 状态 |\n|---|---|\n| a | 已完成 |')
  for (const tag of ['h2','hr','ol','ul','blockquote','table','th','td']) assert.ok(html.includes('<'+tag+'>'),tag)
  assert.match(html,/class="md-table"/)
  assert.doesNotMatch(html,/---/)
})

test('links stay external and images do not automatically fetch resources',()=>{
  const html=context.formatMessageBodyHtml('[文档](https://example.com) ![图](https://example.com/p.png) [本机](file:///tmp/test) <script>alert(1)</script>')
  assert.match(html,/rel="noopener noreferrer" href="https:\/\/example.com/)
  assert.doesNotMatch(html,/<img|<script|href="file:/)
})

test('worker handoff stays folded with attached summaries and files',async()=>{
  const {workerPrompt}=await import('../mindflow-hub/context.mjs')
  const envelope=workerPrompt({title:'test',prompt:'继续',orcaSessionId:'s',lastAssistantMessage:'old',inputs:[
    {kind:'output',title:'A',content:'summary',filePath:'/a'}]},true)
  assert.equal(context.unpackPrompt(envelope),'继续')
})

test('optimistic send reconciles only against newly persisted tail user turns', () => {
  const chatSrc = fs.readFileSync(new URL('../mindflow-ui/chat.js', import.meta.url), 'utf8')
  const reconcileMatch = chatSrc.match(/const optimisticSends = new Map\(\);[\s\S]*?function reconcileOptimisticSends\([\s\S]*?\n  \}/)
  assert.ok(reconcileMatch, 'reconcileOptimisticSends extracted')
  const subCtx = vm.createContext({ unpackPrompt: context.unpackPrompt, extractMessageImages: context.extractMessageImages })
  vm.runInContext(source('browser-draft'),subCtx)
  const api = vm.runInContext(`${reconcileMatch[0]}\n;({ optimisticSends, reconcileOptimisticSends })`, subCtx)

  // Old '继续' at index 0 (baselineUserCount = 1) must NOT prematurely clear a new optimistic '继续'
  api.optimisticSends.set('n1', [
    { id: 'opt1', text: '继续', baselineUserCount: 1, state: 'sent', sentAt: Date.now() }
  ])
  api.reconcileOptimisticSends('n1', [{ role: 'user', text: '继续' }, { role: 'assistant', text: '好的' }])
  assert.equal(api.optimisticSends.get('n1')?.length, 1)

  // Once the 2nd user entry '继续' arrives in Orca history, optimistic bubble retires cleanly
  api.reconcileOptimisticSends('n1', [
    { role: 'user', text: '继续' },
    { role: 'assistant', text: '好的' },
    { role: 'user', text: '【当前节点任务：T】\n继续\n\n（注：可调用 context_dock MCP 的 get_active_context；完成后请调用 record_task_output 归档核心结论与产出文件。）' }
  ])
  assert.equal(api.optimisticSends.has('n1'), false)

  const pending={text:'',state:'unconfirmed',images:[{name:'design[1].gif'}],files:[{name:' notes[1].txt '}]}
  api.optimisticSends.set('n1',[pending])
  const echo={role:'user',text:'请查看附图。',images:[{path:'/generated',name:'other.gif'}],
    files:[{path:'/file',name:'notes1.txt'}]}
  api.reconcileOptimisticSends('n1',[echo])
  assert.equal(api.optimisticSends.has('n1'),true)
  echo.images[0].name='design1.gif'
  echo.files[0].name='other.txt'
  api.reconcileOptimisticSends('n1',[echo])
  assert.equal(api.optimisticSends.has('n1'),true)
  echo.files[0].name='notes1.txt'
  api.reconcileOptimisticSends('n1',[echo])
  assert.equal(pending.persisted,true)
})

test('team envelopes preserve user text and trailing image and file references',async()=>{
  const {workerPrompt}=await import('../mindflow-hub/context.mjs')
  const {formatPromptWithAttachments}=await import('../mindflow-hub/images.mjs')
  const {unpackPrompt}=await import('../context-dock-plugin/src/prompt-decoder.mjs')
  const teamRoster='【当前节点团队拓扑】\n- [角色: Review]\n\n'
  const prompt='第一行\n\n第二行'
  for (const envelope of [teamRoster+'【当前节点指令】\n'+prompt,teamRoster+'【用户指令】\n'+prompt,
    workerPrompt({teamRoster,title:'设计',prompt},false),
    workerPrompt({teamRoster,title:'设计',prompt,inputs:[{title:'参考',content:'资料'}]},false)]) {
    const raw=formatPromptWithAttachments(envelope,[{name:'a.png',path:'/a'}],[{name:'b.pdf',path:'/b'}])
    const {images,files}=context.extractMessageImages(raw)
    assert.equal(images[0].path,'/a')
    assert.equal(files[0].path,'/b')
    assert.equal(context.unpackPrompt(raw),prompt)
    assert.equal(unpackPrompt(raw),prompt)
  }
  assert.equal(context.unpackPrompt(teamRoster+prompt),teamRoster+prompt)
})

test('launch identity hints remain inside the generated envelope',async()=>{
  const {workerPrompt}=await import('../mindflow-hub/context.mjs')
  const task={id:'node1',title:'Design',orcaSessionId:'abc',prompt:'开始\n第二行'}
  const raw=workerPrompt(task,false)
  assert.match(raw,/parentNodeId=node1/)
  assert.match(raw,/session\/structured-agent-session-abc/)
  assert.equal(context.unpackPrompt(raw),task.prompt)
  assert.doesNotMatch(workerPrompt(task,true),/session\/structured-agent-session-abc/)
})

test('rapid queue moves stay optimistic through refresh and roll back only the failed change',async()=>{
  const source=fs.readFileSync(new URL('../mindflow-ui/chat.js',import.meta.url),'utf8')
  const node={id:'n',messageQueue:['a','b','c','d'].map(id=>({id}))}
  const page={id:'p',nodes:[node]}, requests=[], errors=[], painted=[]
  const tray={dataset:{},classList:{contains:()=>false},contains:()=>false,addEventListener(){}}
  const ui={snap:{pages:[page]},inspectorNodeId:'n'}
  const ctx=vm.createContext({ui,activePage:()=>page,byId:()=>tray,ICONS:{pencil:"",bolt:""},document:{},esc:String,
    renderWorkflowTrees:()=>painted.push(ids()),showToast:msg=>errors.push(msg),
    callHub:(_,input)=>new Promise((resolve,reject)=>requests.push({input,resolve,reject}))})
  vm.runInContext(fs.readFileSync(new URL('../mindflow-ui/browser-draft.js',import.meta.url),'utf8'),ctx)
  vm.runInContext(source.slice(source.indexOf('  const queueTray ='),source.indexOf("  queueTray?.addEventListener('click'")),ctx)
  const ids=()=>page.nodes[0].messageQueue.map(q=>q.id).join('')
  const saving=ctx.moveQueueItem(page,node,'c',0)
  assert.equal(ids(),'cabd')
  await ctx.moveQueueItem(page,node,'c',1)
  assert.equal(ids(),'acbd')
  assert.deepEqual(painted,['cabd','acbd'])
  assert.equal(requests.length,1)
  page.nodes[0]={id:'n',messageQueue:['a','b','c','e'].map(id=>({id}))}
  ctx.renderQueueTray(page,page.nodes[0])
  assert.equal(ids(),'acbe')
  requests[0].resolve({snapshot:{pages:[{id:'p',nodes:[{id:'n',messageQueue:['c','a','b','d'].map(id=>({id}))}]}]}})
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(requests[1].input.toIndex,1)
  requests[1].reject(Error('offline'))
  await saving
  assert.equal(ids(),'cabe')
  assert.equal(painted.at(-1),'cabe')
  assert.match(errors[0],/offline/)
})

test('queue projections survive stale snapshots before and after enqueue and withdrawal',()=>{
  const source=fs.readFileSync(new URL('../mindflow-ui/chat.js',import.meta.url),'utf8')
  const context=vm.createContext({byId:()=>null})
  vm.runInContext(source.slice(source.indexOf('  const queueTray ='),source.indexOf('  function restoreQueueDraft')),context)
  const item={id:'q_abcdef',text:'hello'}
  const project=(queueRevision,messageQueue)=>{
    const node={id:'n',queueRevision,messageQueue}
    const ledger=context.reconcileNodeQueue('p',node)
    return {ledger,count:node.messageQueue.length}
  }
  const {ledger}=project(0,[])
  ledger.enqueuing.set(item.id,item)
  ledger.writes.push({input:{op:'enqueue',itemId:item.id}})
  assert.equal(project(0,[]).count,1)
  assert.equal(project(1,[item]).count,1)
  ledger.writes.shift()
  assert.equal(project(0,[]).count,1)
  ledger.suppressed.set(item.id,Date.now()+10000)
  assert.equal(project(1,[item]).count,0)
  assert.equal(project(2,[]).count,0)
  ledger.suppressed.clear()
  assert.equal(project(1,[item]).count,0)
})

test('queue tray uses icon actions, compact numbering and only a multi-item heading',()=>{
  for (const file of ['mindflow-hub/public/index.html','context-dock-plugin/src/editor.html']) {
    const html=fs.readFileSync(new URL('../'+file,import.meta.url),'utf8')
    for (const token of ['clientQueueLedger','localQueuedAttachments','reconcileNodeQueue','排队 · ${queue.length}',
      'aria-label="撤回修改"','aria-label="立即插队发送"','aria-label="移除"','${ICONS.paperclip}${attCount>1']) assert.ok(html.includes(token),token)
    assert.doesNotMatch(html,/q_opt_|class="queue-grip"|class="queue-idx">#|（当前轮完成后按序自动发送）/)
  }
})

test('chat file links are inert until clicked and keep decoded paths and source locations',()=>{
  for (const [href,path] of Object.entries({
    '/tmp/mf-feishu-bot-ui.md':'/tmp/mf-feishu-bot-ui.md','file:///Users/demo/a.js#L10-L20':'/Users/demo/a.js',
    'file:///Users/demo/a%20b.js':'/Users/demo/a b.js','reports/20261215-cutout/gpu/qps/':'reports/20261215-cutout/gpu/qps/',
    '~/.n8n-cli/config.json':'~/.n8n-cli/config.json','./README.md':'./README.md','../测试.md':'../测试.md',
    'src/server.mjs:120:5':'src/server.mjs','server.mjs:120':'server.mjs'
  })) {
    const html=context.formatMessageBodyHtml('[查看完整设计规格]('+href+') ![文件]('+href+')')
    assert.equal(html.split('class="md-link md-file-link" data-file-link="'+path+'"').length,3,html)
    assert.doesNotMatch(html,/<img|href="(?!#open-file)/)
  }
  for (const bad of ['javascript:alert(1)','data:text/html,hi','vbscript:x','blob:test','mailto:x@y.com','//evil.com/x','file://evil.com/a','unknown:abc','/%2Fevil.com/a','./%00x']) {
    const html=context.formatMessageBodyHtml('[x]('+bad+')')
    assert.doesNotMatch(html,/href=|<img/,html)
  }
})

test('turn errors are escaped, only current failures offer recovery, retry preserves drafts',async()=>{
  const input={value:'',dataset:{},dispatchEvent(){},focus(){}}
  const node={id:'n',orcaSessionId:'sid',liveState:'failed'}
  const failure={kind:'error',ordinal:5,text:'超时',detail:'<script>',durationMs:212000}
  const history={state:'failed',orcaSessionId:'sid',entries:[{role:'user',text:'上一条'},failure]}
  const sent=[]
  const ctx=vm.createContext({byId:id=>id==='ins-input'?input:{history},activePage:()=>({nodes:[node]}),
    ui:{inspectorNodeId:'n',busyNodes:new Set()},Event,pendingImages:()=>[],showToast:()=>{},
    sendInspectorPrompt:()=>sent.push(input.value),esc:context.esc,unpackPrompt:context.unpackPrompt,extractMessageImages:context.extractMessageImages})
  const chat=source('chat')
  vm.runInContext(source('browser-draft')+chat.slice(0,chat.indexOf('  // Keep recent conversations'))+
    chat.slice(chat.indexOf('  async function recoverFailedTurn'),chat.indexOf("  byId('ins-messages').addEventListener('click',async ev=>")),ctx)
  const nav=source('navigation')
  vm.runInContext(nav.slice(nav.indexOf('  function isLegacyCodex'),nav.indexOf('  function sessionRelay')),ctx)
  const render=state=>ctx.renderChatStreamHtml([failure,{...failure}],null,state,null,true)
  assert.doesNotMatch(render('done'),/data-turn-op/)
  const html=render('failed')
  assert.match(html,/3 分 32 秒.*&lt;script&gt;.*编辑\/换模型重发/s)
  assert.equal(html.match(/data-turn-op="retry"/g).length,1)
  await ctx.recoverFailedTurn('edit')
  assert.equal(input.value,'上一条')
  await ctx.recoverFailedTurn('retry')
  assert.equal(sent.length,0)
  input.value=''
  await ctx.recoverFailedTurn('retry')
  assert.deepEqual(sent,['上一条'])
})

test('web and embedded chat wait beyond the bridge deadline and reject partial receipts',async()=>{
  const runtime=source('runtime'),timeouts=[],snap={pages:[]}
  let response
  const c=vm.createContext({
    isOrcaFrame:false,ui:{snap,busyNodes:new Set()},
    AbortSignal:{timeout:ms=>timeouts.push(ms)},
    fetch:async()=>({ok:true,status:200,json:async()=>({ok:true,output:response})}),
    window:{orca:{plugin:{request:async(_,args,{timeoutMs})=>{timeouts.push(timeoutMs);return response}}}},
    setTimeout:(_,ms)=>timeouts.push(ms),clearTimeout(){}
  })
  vm.runInContext(runtime.slice(runtime.indexOf('  async function requestHub'),runtime.indexOf('  /* ================= 全局状态'))+
    runtime.slice(runtime.indexOf('  const dispatchTimers'),runtime.indexOf('  function showToast')),c)
  for (const embedded of [false,true]) {
    c.isOrcaFrame=embedded
    for (const name of ['mindflow.runNode','mindflow.queue']) {
      response=name==='mindflow.queue'?{snapshot:snap}:snap
      assert.equal(await c.requestHub(name,{}),response)
      assert.equal(timeouts.at(-1),125000)
      response={}
      await assert.rejects(c.requestHub(name,{}),/回执异常.*未确认/)
    }
  }
  const finish=c.beginDispatch('demo')
  assert.ok(timeouts.at(-1)>Math.max(...timeouts.slice(0,-1)))
  finish()
})

test('dispatch rejects redirects and distinguishes HTTP rejection from ambiguous responses',async()=>{
  const runtime=source('runtime')
  let status,redirect
  const c=vm.createContext({isOrcaFrame:false,ui:{snap:{}},AbortSignal,dispatchTimeout:125000,
    fetch:async(_,options)=>{
      redirect=options.redirect
      return new Response('proxy',{status})
    }})
  vm.runInContext(runtime.slice(runtime.indexOf('  async function requestHub'),runtime.indexOf('  /* ================= 全局状态')),c)
  for (const name of ['mindflow.runNode','mindflow.queue']) {
    for (status of [400,401,403,404,405,413,415,422,429,408,502,504]) {
      await assert.rejects(c.requestHub(name,{}),err=>{
        assert.match(err.message,new RegExp('HTTP '+status))
        assert.match(err.message,status===408 || status>=500 ? /未确认/ : /消息未发送/)
        return true
      })
      assert.equal(redirect,'error')
    }
  }
})
