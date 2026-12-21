import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import vm from 'node:vm'
import {addWorkspacePage} from '../mindflow-hub/labels.mjs'
import {launchChromium} from '../scripts/check-mindflow-dialogs.mjs'

const paused=()=>({id:'n',runtime:'orca',agent:'antigravity',host:'archive',orcaSessionId:'old',liveState:'offline',
  sessionBlocked:true,queuePaused:true,queueRevision:7,sessionBlockCause:'queued',sessionBlockReason:'Orca 已排队',
  sessionBlockedAt:1234,messageQueue:[],delivery:'unconfirmed',recovery:{state:'failed',reason:'receipt'}})
const review={op:'resume',pageId:'p',nodeId:'n',expectedSessionId:'old',expectedQueueRevision:7,reviewed:true}

test('only the reviewed empty history hold can pass the native queue guard',async()=>{
  const read=file=>readFileSync(new URL('../mindflow-ui/'+file+'.js',import.meta.url),'utf8')
  const nav=read('navigation'),rt=read('runtime'),calls=[]
  const node=paused(),snap={nativeOnly:true,pages:[{id:'p',nodes:[node]}]}
  const c=vm.createContext({ui:{snap},changingHosts:new Set(),uncheckedSelections:new Set(),selectionKey:()=>'',isOrcaFrame:false,
    AbortSignal,dispatchTimeout:500,fetch:async(_,options)=>{
      calls.push(JSON.parse(options.body))
      return {ok:true,json:async()=>({ok:true,output:{snapshot:snap}})}
    }})
  vm.runInContext(nav.slice(nav.indexOf('  function isLegacyCodex'),nav.indexOf('  function sessionRelay'))+
    rt.slice(rt.indexOf('  async function requestHub'),rt.indexOf('  /* ================= 全局状态')),c)
  const send=patch=>c.requestHub('mindflow.queue',{...review,...patch})
  for (const patch of [{op:'enqueue'},{op:'sendNow'},{reviewed:false},{expectedSessionId:'other'},
    {expectedQueueRevision:3},{text:'no'},{sessionBlocked:false}]) await assert.rejects(send(patch))
  for (const patch of [{messageQueue:[{id:'q'}]},{queuePaused:false},{sessionBlocked:false},{queueFailure:'hold'},
    {hasPendingQuestion:true},{pendingApproval:true},{liveState:'working'},{executionPending:true},{recovery:{state:'checking'}}]){
    snap.pages[0].nodes=[{...node,...patch}]
    await assert.rejects(send({}))
  }
  snap.pages[0].nodes=[node]
  await send({})
  assert.deepEqual(calls,[{name:'mindflow.queue',input:review}])
})

test('PC reviews a historical pause without sending, authorizing or losing the draft',{
  skip:process.env.MINDFLOW_DIALOG_TESTS!=='1'
},async t=>{
  const html=readFileSync(new URL('../mindflow-hub/public/index.html',import.meta.url),'utf8')
  const browser=await launchChromium()
  t.after(()=>browser.close())
  const ctx=await browser.newContext({serviceWorkers:'block'})
  const snap={nativeOnly:true,defaultWorker:'pc',hubMode:'standalone',pages:[],plans:[],orcaSessions:[],shelf:[],
    catalog:{hosts:[{id:'pc',label:'PC',online:true,directEngines:{codex:true}},{id:'archive',label:'旧设备',online:false}],models:[],projects:[]}}
  let seq=0
  addWorkspacePage(snap,{}, {uid:k=>k+(++seq),title:'示例',host:'pc'})
  const page=snap.pages[0],node=page.nodes[0],calls=[],errors=[]
  Object.assign(node,paused(),{id:node.id})
  await ctx.route('**/*',async route=>{
    const r=route.request()
    if (r.url()==='http://localhost:31234/') return route.fulfill({contentType:'text/html',body:html})
    if (!r.url().endsWith('/api/request')) return route.abort()
    const {name,input}=r.postDataJSON()
    const reply=output=>route.fulfill({json:{ok:true,output}})
    if (name==='mindflow.getSnapshot'||input.op==='selectNode') return reply(snap)
    if (name==='mindflow.readChat') return reply({state:'done',entries:[{ordinal:1,role:'assistant',text:'历史记录'}]})
    calls.push({name,input})
    if (name!=='mindflow.queue'||input.op!=='resume') return route.abort()
    Object.assign(node,{queueRevision:8,sessionBlocked:false,queuePaused:false,recovery:null})
    return reply({snapshot:snap})
  })
  const p=await ctx.newPage()
  p.setDefaultTimeout(4000)
  p.on('pageerror',e=>errors.push(e.message))
  await p.goto('http://localhost:31234/')
  await p.click('.wf-node .task-row')
  await p.fill('#ins-input','未发送的草稿')
  const button=p.locator('#compose-queue [data-action=resume-message-queue]')
  await button.waitFor()
  assert.match(await p.innerText('.session-pause'),/曾排队.*送达未确认.*当前没有待发项/s)
  await button.click()
  assert.match(await p.innerText('#confirm-detail'),/不会重发消息或授权执行/)
  await p.click('#action-confirm [value=cancel]')
  assert.equal(calls.length,0)
  await button.click()
  await p.click('#action-confirm [value=accept]')
  await button.waitFor({state:'hidden'})
  assert.match(await p.innerText('#relay-note'),/选择有项目授权的执行设备/)
  assert.equal(await p.inputValue('#ins-input'),'未发送的草稿')
  assert.ok(await p.isDisabled('#ins-send-btn'))
  assert.deepEqual(calls,[{name:'mindflow.queue',input:{...review,pageId:page.id,nodeId:node.id}}])
  assert.deepEqual(errors,[])
})

test('history with pending items has no dispatch controls, a changing hold cancels the confirmation',async()=>{
  const read=file=>readFileSync(new URL('../mindflow-ui/'+file+'.js',import.meta.url),'utf8')
  const nav=read('navigation'),chat=read('chat')
  const node={...paused(),messageQueue:[{id:'item',text:'示例'}]},page={id:'p',nodes:[node]}
  const tray={dataset:{},classList:{contains:()=>false},contains:()=>false}
  const notes=[],ui={inspectorNodeId:'n',snap:{nativeOnly:true,pages:[page]}}
  const c=vm.createContext({ui,queueTray:tray,activePage:()=>page,document:{},ICONS:{},esc:String,browserText:String,
    reconcileNodeQueue:()=>({writes:[],enqueuing:new Map()}),getNodeOptimisticSends:()=>[],recoveryNotice:()=>null,
    chatRuntime:()=>'Orca',showToast:msg=>notes.push(msg),writeQueue:()=>assert.fail('unexpected write'),
    askAction:async()=>{node.queueRevision++;return true}})
  vm.runInContext(nav.slice(nav.indexOf('  function isLegacyCodex'),nav.indexOf('  function relayTargetHost'))+
    chat.slice(chat.indexOf('  async function resumeMessageQueue'),chat.indexOf('  // Serialize dependent writes'))+
    chat.slice(chat.indexOf('  function renderQueueTray'),chat.indexOf("  queueTray?.addEventListener('click'")),c)
  c.renderQueueTray(page,node)
  assert.match(tray.innerHTML,/撤回修改/)
  assert.doesNotMatch(tray.innerHTML,/resume-message-queue|sendNow|没有待发项/)
  node.messageQueue=[]
  c.renderQueueTray(page,node)
  assert.match(tray.innerHTML,/核对历史暂停/)
  await c.resumeMessageQueue(page,node)
  assert.match(notes.at(-1),/已变化/)
})
