import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import vm from 'node:vm'
import {launchChromium,sampleSnapshot} from '../scripts/check-mindflow-dialogs.mjs'

function section(name,start,end) {
  const src=readFileSync(new URL('../mindflow-ui/'+name+'.js',import.meta.url),'utf8')
  return src.slice(src.indexOf(start),src.indexOf(end,src.indexOf(start)))
}

test('a paused backlog takes priority over idle launch and relay without disabling empty queues',()=>{
  const send={dataset:{},setAttribute(k,v){this[k]=v}},steer={dataset:{}}
  const ctx=vm.createContext({ui:{busyNodes:new Set(),snap:{}},ICONS:{stack:'queue',arrowUp:'send'},
    byId:id=>id==='ins-send-btn'?send:steer,updateSendAvailability(){}})
  vm.runInContext(section('navigation','  function isLegacyCodex','  function selfNodeRunning')+
    section('workspace','  function renderSendControls','  function bindInspectorResizer'),ctx)
  const node={id:'n',queuePaused:true,messageQueue:[{id:'old'}],orcaSessionId:'session'}
  for (const state of ['idle','done','failed','interrupted','working']) for (const relay of ['','conversation','device']) {
    node.liveState=state
    assert.equal(ctx.queueNextMessage(node,relay),true)
    ctx.renderSendControls(node,{online:true},relay,false)
    assert.equal(send.innerHTML,'queue')
    assert.match(send.title,/暂停.*继续/)
    assert.doesNotMatch(send.title,/自动发送|立即插入/)
  }
  assert.equal(ctx.queueNextMessage({...node,liveState:'idle',orcaSessionId:''},''),true)
  assert.equal(ctx.queueNextMessage({...node,agent:'codex-native'},''),false)
  ctx.renderSendControls({...node,sessionBlocked:true},{online:true},'',false)
  assert.equal(send.dataset.blocked,'true')
  assert.match(send.title,/核对会话/)
  Object.assign(node,{liveState:'done',messageQueue:[]})
  assert.equal(ctx.queueNextMessage(node,''),false)
  ctx.renderSendControls(node,{online:true},'',false)
  assert.equal(send.innerHTML,'send')
  assert.doesNotMatch(send.title,/暂停/)
})

for (const [state,title] of [
  ['done','Enter on an idle paused task appends once and only Continue resumes it'],
  ['interrupted','Mac Continue pins the interrupted session and latest queue revision']
]) test(title,{
  skip:process.env.MINDFLOW_DIALOG_TESTS!=='1'
},async t=>{
  const browser=await launchChromium()
  t.after(()=>browser.close())
  const stopped=state==='interrupted'
  const html=readFileSync(new URL(stopped?'../context-dock-plugin/src/editor.html':'../mindflow-hub/public/index.html',import.meta.url),'utf8')
  const snap=sampleSnapshot(),page=snap.pages[0],node=page.nodes[0]
  snap.pages=[page]
  page.nodes=[node]
  Object.assign(node,{title:'路线核对',orcaSessionId:'sample',sessionHost:'local',liveState:'done',
    queueRevision:1,queuePaused:true,messageQueue:[{id:'old',text:'原有待发'}]})
  if (stopped) {
    const sid='11111111-1111-8111-8111-111111111111'
    Object.assign(node,{agent:'codex',runtime:'direct',orcaSessionId:sid,liveState:state,queueRevision:7})
    Object.assign(node.messageQueue[0],{text:'甲\n\n乙\n\n丙',expectedSessionId:sid,expectedHost:'local'})
  }
  const p=await browser.newPage({serviceWorkers:'block'})
  p.setDefaultTimeout(4000)
  const calls=[],errors=[]
  let resume
  p.on('pageerror',err=>errors.push(err.message))
  await p.route('**/*',route=>{
    const req=route.request()
    if (req.url()==='https://mindflow.invalid/') return route.fulfill({contentType:'text/html',body:html})
    if (!req.url().endsWith('/api/request')) return route.abort()
    const {name,input}=req.postDataJSON()
    const reply=output=>route.fulfill({json:{ok:true,output}})
    if (name==='mindflow.getSnapshot' || (name==='mindflow.mutate' && input.op==='selectNode')) return reply(snap)
    if (name==='mindflow.readChat') return reply({state,orcaSessionId:node.orcaSessionId,entries:[{role:'assistant',text:'已核对',ordinal:1}]})
    calls.push([name,input.op])
    if (name!=='mindflow.queue') return route.abort()
    if (input.op==='enqueue') node.messageQueue.push({id:input.itemId,text:input.text})
    if (input.op==='resume') {
      resume=input
      delete node.queuePaused
    }
    node.queueRevision++
    return reply({snapshot:snap})
  })
  await p.goto('https://mindflow.invalid/')
  await p.click('.queue-bubble')
  await p.locator('#ins-messages article.assistant').waitFor()
  await p.fill('#ins-input','新消息')
  assert.match(await p.getAttribute('#ins-send-btn','title'),/暂停/)
  if (stopped) {
    assert.deepEqual(await p.locator('#compose-queue .queue-text').allTextContents(),['甲\n\n乙\n\n丙'])
    assert.deepEqual(calls,[])
  } else {
    await p.press('#ins-input','Enter')
    await p.locator('#compose-queue .queue-card .queue-state').filter({hasText:'已暂停'}).nth(1).waitFor()
    assert.deepEqual(await p.locator('#compose-queue .queue-text').allTextContents(),['原有待发','新消息'])
    assert.deepEqual(calls,[['mindflow.queue','enqueue']])
  }
  await p.click('#compose-queue [data-action=resume-message-queue]')
  await p.locator('#compose-queue [data-action=resume-message-queue]').waitFor({state:'hidden'})
  if (stopped) {
    assert.deepEqual(calls,[['mindflow.queue','resume']])
    assert.deepEqual(resume,{op:'resume',pageId:page.id,nodeId:node.id,
      expectedSessionId:node.orcaSessionId,expectedQueueRevision:7})
    assert.equal(await p.inputValue('#ins-input'),'新消息')
  } else assert.deepEqual(calls,[['mindflow.queue','enqueue'],['mindflow.queue','resume']])
  assert.deepEqual(errors,[])
})
