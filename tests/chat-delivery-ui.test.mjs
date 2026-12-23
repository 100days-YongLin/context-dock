import {createRequire} from 'node:module'
import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {setTimeout as delay} from 'node:timers/promises'
import {launchChromium,sampleSnapshot} from '../scripts/check-mindflow-dialogs.mjs'

const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64')
const message='继续核对公交站点'
const user='#ins-messages article.user .msg-body'
const queue='#compose-queue .queue-card'
const sendNow=queue+' [data-queue-op="sendNow"]'
const question={id:'choice',ordinal:7,questions:[{title:'采用哪种方案？',options:[{label:message}]}]}
const entry=(role,text,ordinal)=>({role,text,ordinal})
const html=readFileSync(new URL('../mindflow-hub/public/index.html',import.meta.url),'utf8')

const sid='11111111-1111-8111-8111-111111111111'
const turn='22222222-2222-4222-8222-222222222222'

async function fixture(t,browser,{followUp=false,direct='',liveTurn=turn,working=false,queued=0,blocked='',conflict=false,asking=false,prior=false,start=''}={}) {
  const context=await browser.newContext({serviceWorkers:'block',viewport:{width:1440,height:900}})
  const snap=sampleSnapshot(), page=snap.pages[0], [node,other]=page.nodes
  snap.pages=[page]
  page.nodes=[node,other]
  snap.tabLabels={}
  for (const task of page.nodes) Object.assign(task,{parentId:null,title:task===node?'路线规划':'其他任务',
    orcaSessionId:'session-'+task.id,sessionHost:'local',liveState:'done',prompt:'',note:''})
  if (start.startsWith('relay')) node.launchedModel='old-model'
  if (start==='blank') node.orcaSessionId=''
  if (working) node.liveState='working'
  if (asking) Object.assign(node,{liveState:working?'working':'waiting',hasPendingQuestion:asking!=='lag',
    pendingQuestionKey:asking==='lag'?'':node.orcaSessionId+':7'})
  node.messageQueue=Array.from({length:queued},(_,i)=>({id:'queued-'+i,text:message}))
  if (blocked || conflict) {
    Object.assign(node,{agent:'codex',model:'gpt-5'})
    snap.catalog.models.push({value:'codex::gpt-5',label:'Codex · GPT-5'})
  }
  if (blocked) {
    Object.assign(node,{sessionBlocked:true,sessionBlockReason:blocked,queuePaused:true})
    if (!queued) delete node.messageQueue
  }
  if (direct) {
    const model=direct==='codex'?'gpt-5':'gemini-4-carbon'
    const label=direct==='codex'?'GPT-5':'Gemini Carbon'
    Object.assign(snap,{nativeOnly:true,hubMode:'remote-bridged',totalRunning:1})
    page.runningCount=1
    Object.assign(snap.catalog.hosts[0],{id:'book',label:'MacBook Pro',directEngines:{[direct]:true},
      directStatus:{[direct]:'ready'},directModels:{[direct]:[{id:model,label}]}})
    Object.assign(node,{agent:direct,model,runtime:'direct',host:'book',sessionHost:'book',orcaSessionId:sid,
      launchedAgent:direct,launchedModel:model,...(liveTurn && {steerTurnId:liveTurn})})
    for (const item of node.messageQueue) Object.assign(item,{expectedSessionId:sid,expectedHost:'book'})
  }
  node.queueRevision=1
  const entries=[entry('user',prior?message:'开始调研',1),entry('assistant','就绪',2)]
  const errors=[],calls=[],gates=new Map()
  function hold(name) {
    const gate=Promise.withResolvers(), entered=Promise.withResolvers()
    gate.enter=entered.resolve
    gates.set(name,gate)
    const release=()=>{gates.delete(name);gate.resolve()}
    release.entered=async()=>{
      const timer=setTimeout(()=>entered.reject(new Error('missing '+name)),5000)
      try { await entered.promise } finally { clearTimeout(timer) }
    }
    return release
  }
  async function pause(name) {
    const gate=gates.get(name)
    if (!gate) return
    gate.enter()
    await gate.promise
  }
  t.after(async()=>{
    for (const gate of gates.values()) gate.resolve()
    await context.close()
    assert.deepEqual(errors,[])
  })
  const state={fail:'',node,entries,calls,hold}
  if (followUp) {
    node.liveState='interrupted'
    entries.push({kind:'error',text:'直连任务已停止',ordinal:3})
    state.history={state:'interrupted',updatedAt:Date.now()-60000}
  }
  await context.route('**/*',async route=>{
    const req=route.request()
    if (req.url()==='https://mindflow.invalid/') return route.fulfill({contentType:'text/html',body:html})
    if (!req.url().endsWith('/api/request')) return route.abort()
    const {name,input}=req.postDataJSON()
    const op=input.op || name
    const respond=output=>route.fulfill({json:{ok:true,output}})
    if (name==='mindflow.mutate' && op==='selectNode') return respond(snap)
    if (name==='mindflow.getSnapshot') return respond(snap)
    if (name==='clipboard.readFiles' && state.clipboard) return route.fulfill({json:state.clipboard})
    if (name==='clipboard.resolveDroppedFiles') return respond({matches:[]})
    if (name==='mindflow.readImage') return respond({dataUrl:'data:image/png;base64,'+png.toString('base64')})
    if (name==='mindflow.readChat') {
      if (input.nodeId===other.id) return respond({state:'done',entries:[entry('assistant','另一条对话',1)]})
      await pause('history')
      if (state.historyUnavailable) return route.fulfill({json:{ok:false,error:'暂时无法读取历史'}})
      if (conflict) {
        Object.assign(node,{liveState:'failed',sessionBlocked:true,sessionBlockReason:'会话被其他窗口或进程占用',queuePaused:true})
        return respond({entries,state:'failed',sessionOccupied:true,orcaSessionId:node.orcaSessionId,
          failureKey:'demo:3',lastError:'conversationOpenElsewhere',epoch:'demo'})
      }
      return respond({state:node.liveState,orcaSessionId:node.orcaSessionId,epoch:'demo',entries,...state.history,
        pendingQuestion:state.historyQuestion===undefined?(node.hasPendingQuestion || asking==='lag'?question:null):state.historyQuestion})
    }
    if (followUp && name==='mindflow.stopNode') {
      calls.push({op,input,name})
      return respond({snapshot:snap,mode:'requested'})
    }
    if (!['mindflow.queue','mindflow.runNode'].includes(name)) {
      errors.push('unexpected '+name)
      return route.abort()
    }
    calls.push({op,input,...(direct && {name})})
    await pause(op)
    if (direct && state.unchangedReceipt && op==='sendNow') return respond({snapshot:snap})
    // The browser receives a snapshot or Hub error, never a raw Worker reply.
    if (direct && !followUp) {
      if (state.rebound && name==='mindflow.runNode') {
        const stale=structuredClone(snap)
        stale.pages[0].nodes[0].orcaSessionId='33333333-3333-8333-8333-333333333333'
        return respond(stale)
      }
      const receipt=state.workerReceipt
      if (!receipt || calls.length!==1) return route.fulfill({json:{ok:false,notSent:true,
        error:'直连会话正在执行，请加入待发队列'}})
      if (receipt.mode!=='steered' || receipt.delivery!=='confirmed' || receipt.workerId!==node.sessionHost ||
          receipt.orcaSessionId!==node.orcaSessionId || input.expectedSessionId!==node.orcaSessionId ||
          !node.steerTurnId || input.expectedTurnId!==node.steerTurnId)
        return route.fulfill({json:{ok:false,error:'未确认本轮插队，请先核对原会话'}})
      const text=op==='sendNow'?node.messageQueue.find(q=>q.id===input.itemId)?.text:input.promptOverride
      entries.push(entry('user',text,entries.length+1))
    }
    if (op==='enqueue' && state.persistQueue) {
      node.messageQueue.push({id:input.itemId,text:input.text,imageMeta:input.images.map(({name})=>({name}))})
      node.queueRevision++
    }
    if (state.fail===op && state.onFailure) state.onFailure()
    if (state.fail===op && state.pauseOnError) {
      Object.assign(node,{sessionBlocked:true,sessionBlockReason:state.reason,queuePaused:true})
      node.queueRevision++
    }
    if (state.fail===op) return route.fulfill({json:{ok:false,error:state.reason || '模拟网络失败'}})
    if (name==='mindflow.runNode') {
      if (state.dispatchQueued) {
        node.messageQueue.push({id:'deferred',text:input.promptOverride})
        node.queueRevision++
        return respond({...snap,dispatchQueued:true})
      }
      node.liveState='working'
      if (followUp) {
        node.stopTurnId=turn
        snap.orcaSessions=[{orcaSessionId:sid,state:'working',host:'book',updatedAt:Date.now()}]
      }
      node.hasPendingQuestion=false
      node.pendingQuestionKey=''
      return respond(snap)
    }
    if (op==='resume') {
      for (const q of node.messageQueue || []) q.sendError ||= '请核对原会话后手动发送或移除'
      delete node.queuePaused
      delete node.sessionBlocked
      delete node.sessionBlockReason
    } else if (op==='enqueue') node.messageQueue.push({id:input.itemId,text:input.text,
      imageMeta:input.images.map(({name})=>({name})),fileMeta:input.files.map(({name})=>({name}))})
    else if (op==='sendNow' || op==='remove') node.messageQueue=node.messageQueue.filter(q=>q.id!==input.itemId)
    else errors.push('unexpected '+op)
    node.queueRevision++
    return respond({snapshot:snap})
  })
  const p=await context.newPage()
  p.setDefaultTimeout(5000)
  p.on('pageerror',e=>errors.push(e.message))
  await p.goto('https://mindflow.invalid/')
  await p.click(queued?'.queue-bubble':'#wf-node-source0 .task-row')
  if (start!=='blank') await p.locator('#ins-messages article.assistant').filter({hasText:'就绪'}).waitFor()
  assert.equal(calls.length,0)
  return Object.assign(state,{p})
}

// Start in the capture phase of the actual click. Only count a frame when the
// new text intersects the visible chat pane and is not behind another surface.
async function measure(p,button,selector=user,previous=0) {
  await p.locator(button).evaluate((el,{selector,message,previous})=>{
    el.addEventListener('click',()=>{
      const start=performance.now()
      const sample=window.sample={start,first:null,max:0}
      function frame(){
        const rows=[...document.querySelectorAll(selector)].filter(row=>row.textContent.includes(message))
        if (sample.first!==null && rows.length<=previous) sample.lost=true
        sample.max=Math.max(sample.max,rows.length)
        const row=rows.at(-1)
        if (rows.length>previous && row) {
          const r=row.getBoundingClientRect()
          if (row.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))) {
            sample.first??=Math.round(performance.now()-start)
          }
        }
        if (sample===window.sample) requestAnimationFrame(frame)
      }
      requestAnimationFrame(frame)
    },{once:true,capture:true})
  },{selector,message,previous})
  await p.click(button)
}

async function elapsed(p) {
  return p.evaluate(()=>Math.round(performance.now()-window.sample.start))
}
async function visible(p) {
  await p.waitForFunction(()=>window.sample.first!==null)
  return p.evaluate(()=>window.sample.first)
}
const count=p=>p.locator(user).filter({hasText:message}).count()
const frames=p=>p.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))))

async function immediate(t,p,label) {
  await p.waitForFunction(()=>window.sample?.first!=null,null,{timeout:1500})
  const first=await visible(p)
  t.diagnostic(label+' first='+first+'ms')
  assert.ok(first<750,label+' should paint while network is suspended')
}

async function reopen(p,id='source0') {
  await p.click('#ins-close-btn')
  await p.click('#wf-node-'+id+' .task-row')
  await p.locator('#ins-messages article.assistant').filter({hasText:id==='source0'?'就绪':'另一条对话'}).waitFor()
}

test('direct steering in isolated Chromium',{
  skip:process.env.MINDFLOW_DIALOG_TESTS!=='1' && 'Set MINDFLOW_DIALOG_TESTS=1 for Chromium'
},async t=>{
  const browser=await launchChromium()
  t.after(()=>browser.close())
  const draft='未提交的路线修改'
  const confirmed={mode:'steered',delivery:'confirmed',workerId:'book',orcaSessionId:sid}
  const queuedCommand={name:'mindflow.queue',op:'sendNow',input:{
    pageId:'source',nodeId:'source0',op:'sendNow',itemId:'queued-0',
    expectedSessionId:sid,expectedQueueRevision:1,expectedTurnId:turn}}
  await t.test('Carbon without a live turn blocks both buttons and the keyboard shortcut',async t=>{
    const {p,calls}=await fixture(t,browser,{direct:'antigravity',working:true,queued:1,liveTurn:null})
    await p.fill('#ins-input',draft)
    for (const selector of [sendNow,'#ins-steer-btn']) {
      const button=p.locator(selector)
      if (await button.isVisible()) {
        assert.ok(await button.isDisabled(),selector+' must not issue an unbound send')
        await button.dispatchEvent('click')
      }
    }
    await p.press('#ins-input','Meta+Enter')
    await frames(p)
    assert.ok(await p.locator('#ins-send-btn').isEnabled())
    assert.equal(await p.inputValue('#ins-input'),draft)
    assert.equal(await p.locator(queue).getAttribute('data-qid'),'queued-0')
    assert.deepEqual(calls,[])
  })
  await t.test('Carbon refusal restores the saved item without a runNode fallback',async t=>{
    const {p,calls,hold,node}=await fixture(t,browser,{direct:'antigravity',working:true,queued:1})
    await p.fill('#ins-input',draft)
    const ack=hold('sendNow')
    await p.click(sendNow)
    await ack.entered()
    node.messageQueue[0].sendError='发送失败，请检查附件或重试'
    node.queueRevision++
    ack()
    await p.locator('#toast').filter({hasText:'直连会话正在执行'}).waitFor()
    await p.locator(queue+'.review').waitFor()
    await reopen(p)
    assert.equal(await p.locator(queue).getAttribute('data-qid'),'queued-0')
    assert.ok((await p.innerText(queue)).includes(message))
    assert.ok(await p.locator(sendNow).isDisabled())
    assert.ok(await p.locator(queue+' [data-queue-op="withdraw"]').isEnabled())
    assert.equal(await count(p),0)
    assert.equal(await p.inputValue('#ins-input'),draft)
    assert.deepEqual(calls,[queuedCommand])
  })
  await t.test('Carbon does not treat a receipt still listing the item as a successful steer',async t=>{
    const f=await fixture(t,browser,{direct:'antigravity',working:true,queued:1})
    f.unchangedReceipt=true
    await f.p.click(sendNow)
    await f.p.locator('#toast').filter({hasText:'发送结果未确认'}).waitFor()
    await reopen(f.p)
    assert.equal(await f.p.locator(queue).getAttribute('data-qid'),'queued-0')
    assert.equal(await count(f.p),0)
    assert.deepEqual(f.calls,[queuedCommand])
  })
  for (const field of ['mode','delivery']) await t.test('Carbon retains the item when Hub rejects missing '+field,async t=>{
    const f=await fixture(t,browser,{direct:'antigravity',working:true,queued:1})
    f.workerReceipt={...confirmed,[field]:undefined}
    await f.p.click(sendNow)
    await f.p.locator('#toast').filter({hasText:'未确认本轮插队'}).waitFor()
    await reopen(f.p)
    assert.equal(await f.p.locator(queue).getAttribute('data-qid'),'queued-0')
    assert.equal(await count(f.p),0)
    assert.deepEqual(f.calls,[queuedCommand])
  })
  await t.test('Carbon composer rejects a snapshot bound to another session',async t=>{
    const f=await fixture(t,browser,{direct:'antigravity',working:true})
    f.rebound=true
    await f.p.fill('#ins-input',draft)
    await f.p.click('#ins-steer-btn')
    await f.p.locator('.msg-delivery.unconfirmed').waitFor()
    assert.equal(await f.p.locator('.msg-delivery.sent').count(),0)
    await reopen(f.p)
    assert.equal(f.calls.length,1)
  })
  await t.test('Carbon composer reconciles a confirmed text steer exactly once',async t=>{
    const f=await fixture(t,browser,{direct:'antigravity',working:true})
    const ack=f.hold('mindflow.runNode')
    await f.p.fill('#ins-input',message)
    await f.p.press('#ins-input','Meta+Enter')
    await ack.entered()
    const {input}=f.calls[0]
    assert.equal(input.steer,true)
    assert.equal(input.expectedSessionId,sid)
    assert.equal(input.expectedTurnId,turn)
    assert.ok(input.requestId)
    f.workerReceipt=confirmed
    ack()
    await f.p.locator('#ins-messages article.user[data-index="2"]').waitFor()
    await reopen(f.p)
    assert.equal(await count(f.p),1)
    assert.equal(f.calls.length,1)
  })
  for (const direct of ['antigravity','codex']) {
    await t.test(direct+' sends the saved item once with its displayed turn and revision',async t=>{
      const f=await fixture(t,browser,{direct,working:true,queued:1})
      const {p,calls,hold}=f
      await p.fill('#ins-input',draft)
      const ack=hold('sendNow')
      await p.locator(sendNow).evaluate(button=>{button.click();button.click()})
      await ack.entered()
      assert.deepEqual(calls,[queuedCommand])
      f.workerReceipt=confirmed
      ack()
      await p.locator('#ins-messages article.user[data-index="2"]').waitFor()
      await reopen(p)
      assert.equal(await count(p),1)
      assert.equal(await p.locator(queue).count(),0)
      assert.equal(await p.inputValue('#ins-input'),draft)
      assert.deepEqual(calls,[queuedCommand])
    })
    await t.test(direct+' composer pins the live turn and does not replay on rejection',async t=>{
      const {p,calls}=await fixture(t,browser,{direct,working:true})
      await p.fill('#ins-input',draft)
      await p.click('#ins-steer-btn')
      await p.locator('#toast').filter({hasText:'直连会话正在执行'}).waitFor()
      assert.equal(calls.length,1)
      const {name,input}=calls[0]
      assert.equal(name,'mindflow.runNode')
      assert.ok(input.requestId)
      assert.deepEqual(input,{pageId:'source',nodeId:'source0',promptOverride:draft,runtime:'direct',
        steer:true,expectedSessionId:sid,expectedTurnId:turn,requestId:input.requestId,images:[],files:[]})
      await reopen(p)
      await p.click('#ins-messages [data-opt-op=restore]')
      assert.equal(await p.inputValue('#ins-input'),draft)
      assert.equal(calls.length,1)
    })
  }
})

test('chat delivery in isolated Chromium',{
  skip:process.env.MINDFLOW_DIALOG_TESTS!=='1' && 'Set MINDFLOW_DIALOG_TESTS=1 for Chromium'
},async t=>{
  const browser=await launchChromium()
  t.after(()=>browser.close())
  for (const selector of ['#ins-input','#pending-question-card input','.canvas-question input']) {
    await t.test('IME confirmation leaves English unsent in '+selector,async t=>{
      const asking=selector!=='#ins-input'
      const {p,calls,hold}=await fixture(t,browser,{asking})
      const ack=hold('mindflow.runNode')
      const field=p.locator(selector)
      await field.fill('MindFlow')
      const defaults=await field.evaluate(el=>{
        const composition=type=>el.dispatchEvent(new CompositionEvent(type,{bubbles:true,data:'MindFlow'}))
        const key=(type,options={})=>el.dispatchEvent(new KeyboardEvent(type,{key:'Enter',bubbles:true,cancelable:true,...options}))
        const native=[key('keydown',{isComposing:true})]
        key('keyup')
        native.push(key('keydown',{keyCode:229,metaKey:true}))
        key('keyup')
        composition('compositionstart')
        native.push(key('keydown'))
        composition('compositionend')
        key('keyup')
        composition('compositionstart')
        composition('compositionend')
        const late=key('keydown',{keyCode:13})
        key('keyup')
        return {native,late,repeat:key('keydown',{repeat:true})}
      })
      assert.deepEqual(defaults,{native:[true,true,true],late:false,repeat:false})
      await frames(p)
      assert.equal(calls.length,0)
      assert.equal(await field.inputValue(),'MindFlow')
      if (!asking) {
        await field.press('End')
        await field.press('Shift+Enter')
        assert.equal(await field.inputValue(),'MindFlow\n')
        await field.fill('MindFlow')
        // A mouse commit may have no corresponding keyup.
        await field.dispatchEvent('compositionend',{data:'MindFlow'})
        await delay(120)
      }
      await field.press('Enter')
      await ack.entered()
      await frames(p)
      assert.equal(calls.length,1)
      assert.ok(calls[0].input.promptOverride.includes('MindFlow'))
      assert.equal(!!calls[0].input.answerQuestion,asking)
      ack()
    })
  }
  await t.test('canvas queue opens the same tray; sendNow paints before write and delayed echo',async t=>{
    const {p,hold,entries,calls}=await fixture(t,browser,{working:true,queued:1,prior:true})
    const ack=hold('sendNow'), echo=hold('history')
    assert.equal(await count(p),1,'only the previous identical message should be in chat')
    await measure(p,sendNow,user,1)
    await ack.entered()
    await delay(1200)
    const beforeAck=await count(p), ackAt=await elapsed(p)
    assert.equal(await p.locator(queue+', .queue-bubble').count(),0)
    ack()
    await echo.entered()
    await delay(1200)
    const beforeEcho=await count(p), echoAt=await elapsed(p)
    entries.push(entry('user',message,3))
    echo()
    const first=await visible(p)
    t.diagnostic('sendNow first='+first+'ms releaseWrite='+ackAt+'ms releaseHistory='+echoAt+'ms')
    await p.locator('#ins-messages article.user[data-index="2"]').waitFor()
    await frames(p)
    assert.deepEqual(calls.map(c=>c.op),['sendNow'])
    assert.equal(calls[0].input.itemId,'queued-0')
    assert.equal(await count(p),2)
    assert.equal(await p.locator(queue).count(),0)
    assert.equal(await p.evaluate(()=>window.sample.max),2)
    assert.equal(await p.evaluate(()=>!!window.sample.lost),false)
    assert.equal(beforeAck,2,'no new chat bubble during sendNow')
    assert.equal(beforeEcho,2,'lost bubble awaiting history')
    assert.ok(first<ackAt && first<750,'expected immediate local feedback')
  })
  await t.test('sendNow while enqueue is pending, then roll back only the failed item',async t=>{
    const f=await fixture(t,browser,{working:true})
    const {p,hold,calls}=f
    const enqueue=hold('enqueue'), send=hold('sendNow')
    await p.fill('#ins-input',message)
    await measure(p,'#ins-send-btn',queue+' .queue-text')
    await enqueue.entered()
    await immediate(t,p,'enqueue')
    assert.equal(await count(p),0,'queued text should only appear in the queue')
    assert.equal(await p.locator(queue).count(),1)
    await p.fill('#ins-input','下一条草稿')
    await measure(p,sendNow)
    await immediate(t,p,'sendNow behind enqueue')
    assert.equal(await p.locator(queue).count(),0)
    assert.deepEqual(calls.map(c=>c.op),['enqueue'])
    enqueue()
    await send.entered()
    await frames(p)
    assert.equal(await count(p),1)
    assert.equal(await p.locator('.queue-bubble').count(),0)
    f.fail='sendNow'
    send()
    await p.locator(queue).waitFor()
    await frames(p)
    assert.equal(await count(p),0)
    assert.equal(await p.locator(queue+' .queue-text').textContent(),message)
    assert.equal(await p.locator(queue).getAttribute('data-qid'),calls[0].input.itemId)
    assert.equal(await p.locator('.queue-bubble .queue-text').textContent(),message)
    assert.equal(await p.inputValue('#ins-input'),'下一条草稿')
    assert.deepEqual(calls.map(c=>c.op),['enqueue','sendNow'])
    assert.equal(calls[1].input.itemId,calls[0].input.itemId)
  })

  await t.test('two identical queue sends survive a partial echo and reconcile one for one',async t=>{
    const {p,hold,calls,entries}=await fixture(t,browser,{working:true,queued:2,prior:true})
    const ack=hold('sendNow'), echo=hold('history')
    for (const i of [0,1]) {
      await measure(p,sendNow+'[data-qid="queued-'+i+'"]',user,i+1)
      await immediate(t,p,'duplicate '+i)
    }
    entries.push(entry('user',message,3))
    const second=p.waitForRequest(r=>r.url().endsWith('/api/request') && r.postDataJSON().input.itemId==='queued-1')
    ack()
    await second
    await echo.entered()
    echo()
    await p.locator('#ins-messages article.user[data-index="2"]').waitFor()
    await frames(p)
    assert.equal(await count(p),3)
    assert.deepEqual(calls.map(c=>c.input.itemId),['queued-0','queued-1'])
    entries.push(entry('user',message,4))
    await reopen(p)
    await p.locator('#ins-messages article.user[data-index="3"]').waitFor()
    await frames(p)
    assert.equal(await count(p),3)
    assert.equal(await p.locator(queue).count(),0)
  })

  await t.test('switching nodes during sendNow isolates the pending bubble and failure',async t=>{
    const f=await fixture(t,browser,{working:true,queued:1,prior:true})
    const {p,hold}=f
    const ack=hold('sendNow')
    assert.equal(await count(p),1,'only the previous identical message should be in chat')
    await measure(p,sendNow,user,1)
    await ack.entered()
    await immediate(t,p,'before switch')
    await reopen(p,'source1')
    assert.equal(await count(p),0)
    f.fail='sendNow'
    ack()
    await p.locator('.queue-bubble').waitFor()
    assert.equal(await count(p),0)
    assert.equal(await p.locator(queue).count(),0)
    await reopen(p)
    assert.equal(await count(p),1)
    assert.equal(await p.locator(queue).getAttribute('data-qid'),'queued-0')
    assert.equal(await p.locator(queue+' .queue-text').textContent(),message)
  })

  await t.test('failed enqueue cancels dependent sendNow and restores the draft once',async t=>{
    const f=await fixture(t,browser,{working:true})
    const {p,hold,calls}=f
    const enqueue=hold('enqueue')
    await p.fill('#ins-input',message)
    await p.click('#ins-send-btn')
    await enqueue.entered()
    await measure(p,sendNow)
    await immediate(t,p,'dependent sendNow')
    f.fail='enqueue'
    enqueue()
    await p.waitForFunction(()=>document.querySelector('#ins-input').value!=='')
    await frames(p)
    assert.equal(await p.inputValue('#ins-input'),message)
    assert.equal(await count(p),0)
    assert.equal(await p.locator(queue+', .queue-bubble').count(),0)
    assert.deepEqual(calls.map(c=>c.op),['enqueue'])
  })

  for (const label of ['composer','question','canvas question']) {
    const asking=label!=='composer'
    const surface=label==='canvas question'?'.canvas-question':'#pending-question-card'
    await t.test(label+' renders immediately and reconciles delayed history',async t=>{
      const {p,hold,calls,entries,node}=await fixture(t,browser,{asking})
      const ack=hold('mindflow.runNode'), echo=hold('history')
      await p.fill('#ins-input',asking?'另一条草稿':message)
      if (asking) await p.click(surface+' button.question-option')
      await measure(p,asking?surface+' .question-submit':'#ins-send-btn')
      await ack.entered()
      await immediate(t,p,label)
      assert.equal(calls.length,1)
      const {input}=calls[0]
      assert.ok(input.promptOverride.includes(message))
      if (asking) {
        assert.equal(input.answerQuestion,true)
        assert.equal(input.expectedSessionId,node.orcaSessionId)
        assert.equal(await p.inputValue('#ins-input'),'另一条草稿')
      }
      ack()
      await echo.entered()
      await frames(p)
      assert.equal(await count(p),1)
      entries.push(entry('user',input.promptOverride,asking?question.ordinal+1:3))
      echo()
      await p.locator('#ins-messages article.user[data-index="2"]').waitFor()
      await frames(p)
      assert.equal(await count(p),1)
      assert.equal(await p.evaluate(()=>window.sample.max),1)
      assert.equal(await p.evaluate(()=>!!window.sample.lost),false)
    })
  }
  const pics=Array.from({length:10},(_,i)=>({name:'sample-'+(i+1)+'.png',mimeType:'image/png',buffer:png}))
  const docs=Array.from({length:8},(_,i)=>({name:'notes-'+i+'.txt',mimeType:'text/plain',buffer:Buffer.from('demo')}))
  const picker='#chat-image-input'
  const thumbs='#compose-images .draft-thumb:not(:disabled)'
  const chips='#compose-images .att-file-chip'
  async function transfer(p,type,items) {
    await p.locator('#ins-input').evaluate((el,{type,names,data})=>{
      const dt=new DataTransfer()
      const bytes=Uint8Array.from(atob(data),c=>c.charCodeAt(0))
      for (const name of names) dt.items.add(new File([bytes],name,{type:'image/png'}))
      dt.setData('text/uri-list',names.map(name=>'file:///sample/'+name).join('\r\n'))
      const init={bubbles:true,cancelable:true}
      el.dispatchEvent(type==='paste'?new ClipboardEvent(type,{...init,clipboardData:dt}):new DragEvent(type,{...init,dataTransfer:dt}))
    },{type,names:items.map(i=>i.name),data:png.toString('base64')})
  }
  await t.test('ten images across picker, clipboard and drop, replace one and restore failed send',async t=>{
    const f=await fixture(t,browser), {p,calls}=f
    await p.setInputFiles(picker,pics.slice(0,4))
    await transfer(p,'paste',pics.slice(4,7))
    await transfer(p,'drop',pics.slice(7))
    await p.locator(thumbs).nth(9).waitFor()
    await transfer(p,'paste',[pics[0]])
    await p.locator('#toast').filter({hasText:'最多添加 10 张图片'}).waitFor()
    assert.equal(await p.locator(thumbs).count(),10)
    await p.locator('#compose-images .image-remove').first().click()
    await p.setInputFiles(picker,pics[0])
    await p.locator(thumbs).nth(9).click()
    assert.equal(await p.innerText('#lb-counter'),'10 / 10')
    await p.click('#lb-close')
    f.fail='mindflow.runNode'
    await p.click('#ins-send-btn')
    await p.waitForSelector('.optimistic [data-opt-op=restore]')
    assert.deepEqual(calls[0].input.images.map(x=>x.name),[...pics.slice(1),pics[0]].map(x=>x.name))
    assert.equal(await p.locator('.optimistic [data-count="10"] img').count(),10)
    await p.setInputFiles(picker,pics[0])
    await p.locator(thumbs).waitFor()
    await p.click('[data-opt-op=restore]')
    assert.equal(await p.locator('.optimistic img').count(),10)
    await p.click('#compose-images .image-remove')
    await p.click('[data-opt-op=restore]')
    assert.equal(await p.locator(thumbs).count(),10)
    assert.equal(calls.length,1)
  })
  await t.test('native clipboard keeps all ten previews and reports overflow instead of pasting filenames',async t=>{
    const f=await fixture(t,browser), {p}=f
    const paste=()=>p.locator('#ins-input').evaluate(el=>{
      const dt=new DataTransfer()
      dt.setData('text/plain','sample.png')
      el.dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:dt}))
    })
    f.clipboard={ok:true,output:{files:pics.map(({name,mimeType})=>({name,mimeType,size:png.length,
      isImage:true,dataUrl:'data:image/png;base64,'+png.toString('base64')}))}}
    await paste()
    await p.locator(thumbs).nth(9).waitFor()
    f.clipboard={ok:false,error:'每条消息最多添加 10 张图片'}
    await paste()
    await p.locator('#toast').filter({hasText:'最多添加 10 张图片'}).waitFor()
    assert.equal(await p.inputValue('#ins-input'),'')
    assert.equal(await p.locator(thumbs).count(),10)
  })
  await t.test('mixed 10 + 8 selection survives queue withdrawal and sendNow on narrow screens',async t=>{
    const {p,calls,hold}=await fixture(t,browser,{working:true})
    await p.setViewportSize({width:375,height:667})
    await p.setInputFiles(picker,[...pics,...docs])
    await p.locator(thumbs).nth(9).waitFor()
    await p.waitForSelector('#compose-images .att-file-chip:nth-child(18) small')
    await p.setInputFiles(picker,docs[0])
    await p.locator('#toast').filter({hasText:'最多添加 8 个文件'}).waitFor()
    assert.equal(await p.locator(chips).count(),8)
    await p.locator(chips).last().scrollIntoViewIfNeeded()
    assert.ok(await p.locator('#ins-send-btn').evaluate(el=>el.getBoundingClientRect().bottom<=innerHeight))
    await p.fill('#ins-input',message)
    await p.click('#ins-send-btn')
    await p.locator(queue+' .queue-att-tag').filter({hasText:'18'}).waitFor()
    await p.click(queue+' [data-queue-op=withdraw]')
    assert.equal(await p.locator(thumbs).count(),10)
    assert.equal(await p.locator(chips).count(),8)
    await p.click('#ins-send-btn')
    const release=hold('sendNow')
    await p.click(sendNow)
    await release.entered()
    assert.equal(await p.locator('.optimistic img').count(),10)
    assert.equal(await p.locator('.optimistic .msg-chip').count(),8)
    for (const {input} of calls.filter(c=>c.op==='enqueue')) {
      assert.equal(input.images.length,10)
      assert.equal(input.files.length,8)
    }
    release()
  })
  await t.test('history previews include the tenth image',async t=>{
    const {p,entries}=await fixture(t,browser)
    entries.push(entry('user',message+'\n\n【附图】\n'+pics.map(({name},i)=>'- [附图 '+(i+1)+': '+name+'] /sample/'+name).join('\n'),3))
    entries.at(-1).images=pics.map(({name})=>({path:'/sample/'+name}))
    await reopen(p)
    await p.click('.msg-gallery[data-count="10"] [data-idx="9"]:enabled')
    assert.equal(await p.innerText('#lb-counter'),'10 / 10')
  })
  async function sendImage(f,reason) {
    f.fail='mindflow.runNode'
    f.reason=reason
    const {p}=f
    await p.setInputFiles('#chat-image-input',{name:'demo.png',mimeType:'image/png',buffer:png})
    await p.waitForSelector('#compose-images img')
    await p.fill('#ins-input',message)
    await p.click('#ins-send-btn')
    if (f.onFailure) return
    await p.waitForSelector('.optimistic [data-opt-op=restore]')
    assert.equal(await p.locator('.optimistic img').getAttribute('src'),f.calls[0].input.images[0].dataUrl)
  }
  const review='.optimistic [data-opt-op=review]'
  const resume='#compose-queue [data-action="resume-message-queue"]'
  const accept='#action-confirm [value="accept"]'
  const occupied='Another Codex window, terminal or chat has this conversation open. Close it there and try again.'
  await t.test('a conflict first observed in history refreshes the hold without retrying the failed turn',async t=>{
    const {p,calls}=await fixture(t,browser,{conflict:true})
    await p.locator(resume).waitFor()
    assert.match(await p.innerText('.turn-error'),/会话被占用/)
    assert.equal(await p.locator('[data-turn-op=retry]').count(),0)
    assert.equal(calls.length,0)
  })
  await t.test('occupied session without queued messages requires review and keeps the draft and image',async t=>{
    const {p,calls,node,hold}=await fixture(t,browser,{blocked:occupied})
    await p.setViewportSize({width:375,height:667})
    await p.fill('#ins-input',message)
    await p.setInputFiles('#chat-image-input',pics[0])
    await p.waitForSelector('#compose-images img')
    await p.locator(resume).waitFor()
    assert.match(await p.innerText('.session-pause'),/会话被占用.*已暂停派发.*关闭另一.*Orca 历史/s)
    assert.equal(await p.innerText(resume),'核对并恢复派发')
    assert.match(await p.innerText('.session-pause'),/没有待发项.*不会重发/)
    assert.ok(await p.isDisabled('#ins-send-btn'))
    await p.press('#ins-input','Control+Enter')
    await p.click(resume)
    assert.match(await p.innerText('#confirm-detail'),/核对 Orca 历史和待发项.*恢复不会自动重发.*逐条核对/)
    await p.click('#action-confirm [value="cancel"]')
    assert.equal(calls.length,0)
    const release=hold('resume')
    await p.click(resume)
    await p.click(accept)
    await release.entered()
    assert.ok(await p.isDisabled(resume))
    release()
    await p.waitForSelector(resume,{state:'hidden'})
    assert.deepEqual(calls.map(c=>c.input),[{op:'resume',pageId:'source',nodeId:node.id,expectedSessionId:node.orcaSessionId,reviewed:true}])
    assert.equal(await p.inputValue('#ins-input'),message)
    assert.ok(await p.isEnabled('#ins-send-btn'))
    assert.equal(await p.locator('#compose-images img').count(),1)
  })
  await t.test('reviewing an uncertain send leaves the item in place until separately confirmed',async t=>{
    const {p,calls}=await fixture(t,browser,{blocked:'发送结果未确认',queued:1})
    assert.match(await p.innerText('.session-pause'),/送达未确认/)
    assert.equal(await p.locator(sendNow).count(),0)
    await p.click(resume)
    await p.click(accept)
    await p.locator(sendNow).waitFor()
    assert.equal(await p.innerText(queue+' .queue-state'),'待核对')
    await p.click(sendNow)
    await p.click('#action-confirm [value="cancel"]')
    assert.deepEqual(calls.map(c=>c.op),['resume'])
    assert.equal(await count(p),0)
    await p.click(sendNow)
    await p.click(accept)
    await p.waitForSelector('.msg-delivery.sent')
    assert.deepEqual(calls.map(c=>c.op),['resume','sendNow'])
  })
  await t.test('runNode dispatchQueued only paints the queue, never a sent message',async t=>{
    const f=await fixture(t,browser)
    f.dispatchQueued=true
    await f.p.fill('#ins-input',message)
    await f.p.click('#ins-send-btn')
    await f.p.locator(queue).waitFor()
    assert.equal(await f.p.locator('.optimistic, .msg-delivery.sent').count(),0)
    assert.equal(await f.p.innerText(queue+' .queue-text'),message)
    assert.deepEqual(f.calls.map(c=>c.op),['mindflow.runNode'])
  })
  for (const [reason,label] of [
    ['会话被其他窗口或进程占用，请先退出占用端，再核对原会话与待发消息后手动恢复','会话被占用'],
    ['Orca 已排队，尚未确认送达，请核对原会话和待发消息后手动恢复，勿重复发送','Orca 已排队'],
    ['Orca 投递结果未知，请核对原会话和待发消息后手动恢复，勿重复发送','送达未确认'],
    ['Orca 已退回消息，未送达，请核对原会话与待发消息后手动恢复','Orca 已退回']
  ]) await t.test(label+' refreshes the hold, preserves the image and never claims success',async t=>{
    const f=await fixture(t,browser)
    f.pauseOnError=true
    await sendImage(f,reason)
    await f.p.locator(resume).waitFor()
    for (const selector of ['.msg-delivery','.session-pause']) {
      const text=await f.p.innerText(selector)
      assert.ok(text.includes(label),text)
      assert.doesNotMatch(text,/已提交|连接中断|发送失败/)
    }
    assert.equal(await f.p.locator('[data-opt-op=retry]').count(),0)
    await f.p.click(review)
    assert.match(await f.p.innerText('#confirm-detail'),/恢复不会自动重发/)
    await f.p.click('#action-confirm [value="cancel"]')
    await f.p.click('[data-opt-op=restore]')
    await reopen(f.p)
    assert.equal(await f.p.inputValue('#ins-input'),message)
    assert.equal(await f.p.locator('#compose-images img').count(),1)
    assert.deepEqual(f.calls.map(c=>c.op),['mindflow.runNode'])
  })
  const unknown='Orca 投递结果未知，请核对原会话和待发消息后手动恢复，勿重复发送'
  await t.test('review on a paused card only resumes the empty queue and reconciles a late receipt',async t=>{
    const f=await fixture(t,browser)
    f.pauseOnError=true
    await sendImage(f,unknown)
    const {p,node,calls,entries}=f
    await p.locator(resume).waitFor()
    await p.fill('#ins-input','保留我的下一条')
    await p.click(review)
    assert.equal(await p.innerText(accept),'已核对，恢复派发')
    entries.push({...entry('user',message,3),images:[{path:'/sample/demo.png',name:'demo.png'}]})
    await p.click(accept)
    await p.locator('article[data-index="2"] [data-preview]').waitFor()
    assert.equal(await p.locator('.optimistic').count(),0)
    assert.equal(await p.inputValue('#ins-input'),'保留我的下一条')
    assert.deepEqual(calls.map(c=>c.op),['mindflow.runNode','resume'])
    assert.deepEqual(calls[1].input,{op:'resume',pageId:'source',nodeId:node.id,expectedSessionId:node.orcaSessionId,reviewed:true})
  })
  await t.test('after recovery a missing receipt keeps text and attachments without a direct retry',async t=>{
    const f=await fixture(t,browser)
    f.pauseOnError=true
    await sendImage(f,unknown)
    const {p,calls}=f
    await p.click(resume)
    await p.click(accept)
    await p.locator(resume).waitFor({state:'hidden'})
    assert.equal(await p.innerText(review),'核对会话')
    assert.equal(await p.locator('[data-opt-op=retry]').count(),0)
    await p.click(review)
    assert.equal(await p.innerText(accept),'恢复草稿')
    await p.click(accept)
    await p.locator('.optimistic').waitFor({state:'hidden'})
    assert.equal(await p.inputValue('#ins-input'),message)
    assert.equal(await p.getAttribute('#compose-images img','src'),calls[0].input.images[0].dataUrl)
    assert.deepEqual(calls.map(c=>c.op),['mindflow.runNode','resume'])
  })
  await t.test('older unblocked snapshots only check history, never repeat an unknown dispatch',async t=>{
    const f=await fixture(t,browser)
    await sendImage(f,unknown)
    const {p,entries,calls}=f
    assert.equal(await p.locator('[data-opt-op=retry]').count(),0)
    await p.click(review)
    assert.equal(await p.innerText(accept),'恢复草稿')
    await p.click('#action-confirm [value="cancel"]')
    entries.push({...entry('user',message,3),images:[{path:'/sample/demo.png'}]})
    await p.click(review)
    await p.locator('.optimistic').waitFor({state:'hidden'})
    assert.equal(await p.inputValue('#ins-input'),'')
    assert.equal(await p.locator('#action-confirm').count(),0)
    assert.deepEqual(calls.map(c=>c.op),['mindflow.runNode'])
  })
  await t.test('legacy Codex conflict stays editable without resending or inventing a resume operation',async t=>{
    const f=await fixture(t,browser)
    await sendImage(f,occupied)
    assert.match(await f.p.innerText('.msg-delivery'),/会话被占用.*先关闭.*核对/)
    await reopen(f.p)
    assert.equal(await f.p.locator(resume).count(),0)
    await f.p.click('[data-opt-op=retry]')
    await f.p.click('#action-confirm [value="cancel"]')
    await f.p.click('[data-opt-op=restore]')
    assert.equal(await f.p.inputValue('#ins-input'),message)
    assert.equal(await f.p.locator('#compose-images img').count(),1)
    assert.equal(f.calls.length,1)
  })
  await t.test('legacy fetch failed keeps image and editable text without resending',async t=>{
    const f=await fixture(t,browser,{prior:true})
    await sendImage(f,'fetch failed')
    const {p,calls}=f
    assert.match(await p.innerText('.msg-delivery'),/未确认是否送达.*核对会话/)
    assert.doesNotMatch(await p.innerText('body'),/发送失败|fetch failed/i)
    await reopen(p)
    assert.equal(await count(p),2)
    await p.fill('#ins-input','草稿')
    await p.locator('[data-opt-op=restore]').evaluate(btn=>{
      const input=document.querySelector('#ins-input'),key=input.dataset.images
      delete input.dataset.images
      btn.click()
      input.dataset.images=key
    })
    assert.equal(await p.locator('.optimistic img').count(),1)
    assert.equal(await p.inputValue('#ins-input'),'草稿')
    await p.click('[data-opt-op=restore]')
    assert.equal(await p.inputValue('#ins-input'),message+'\n草稿')
    assert.equal(await p.locator('.optimistic').count(),0)
    assert.equal(await p.locator('#compose-images img').getAttribute('src'),calls[0].input.images[0].dataUrl)
    assert.equal(calls.length,1)
  })
  for (const [reason,uncertain] of [['发送结果未确认',true],['Failed to fetch',true],['Hub 拒绝连接，消息未发送',false]]) {
    await t.test(reason+' only a new echo can retire an uncertain message',async t=>{
      const f=await fixture(t,browser,{prior:true})
      const {p,entries,calls}=f
      await sendImage(f,reason)
      assert.equal(await count(p),2)
      assert.match(await p.innerText('.msg-delivery'),uncertain?/未确认是否送达/:/消息未发送/)
      entries.push(entry('user',message,3))
      await reopen(p)
      await p.waitForSelector('#ins-messages article[data-index="2"]')
      await frames(p)
      assert.equal(await p.locator('.optimistic img').count(),1)
      entries.at(-1).images=[{path:'/sample/demo.png'}]
      await reopen(p)
      await p.waitForSelector('#ins-messages article[data-index="2"] [data-preview]')
      assert.equal(await count(p),uncertain?2:3)
      assert.equal(await p.locator('.optimistic').count(),uncertain?0:1)
      assert.equal(calls.length,1)
    })
  }
  const timeoutReason='等待 Hub 回执超时，发送结果未确认。请先核对原会话，避免重复发送'
  for (const start of ['relay','relay-bound','blank']) {
    await t.test(start+' checks the new first turn before retrying a lost launch receipt',async t=>{
      const f=await fixture(t,browser,{start})
      const {p,node,entries,calls}=f
      const echo={...entry('user',message,1),images:[{name:'demo.png',path:'/demo/demo.png'}]}
      function bind(){
        node.orcaSessionId='new-session'
        node.launchedModel=node.model
        entries.splice(0,entries.length,echo)
      }
      if (start==='relay-bound') f.onFailure=bind
      await sendImage(f,timeoutReason)
      if (start==='relay') {
        entries.push({...echo,ordinal:3})
        await reopen(p)
        await p.locator('article[data-index="2"] [data-preview]').waitFor()
        assert.equal(await p.locator('.optimistic img').count(),1)
        await p.click('[data-opt-op=retry]')
        await p.click(accept)
        await p.locator('#toast').filter({hasText:'暂时无法核对新会话'}).waitFor()
        assert.equal(calls.length,1)
      }
      if (start!=='relay-bound') {
        await p.click('[data-opt-op=retry]')
        bind()
        await p.click(accept)
      }
      await p.locator('article[data-index="0"] [data-preview]').waitFor({timeout:2000})
      assert.equal(await p.locator('.optimistic').count(),0)
      assert.equal(calls.length,1)
    })
  }
  await t.test('a different named attachment with the same text cannot retire a timeout',async t=>{
    const f=await fixture(t,browser)
    await sendImage(f,timeoutReason)
    f.entries.push(entry('user',message+'\n\n【附图】\n- [附图 1: other.png] /demo/other.png',3))
    await reopen(f.p)
    await f.p.locator('article[data-index="2"] .image-thumb.is-error').waitFor()
    assert.equal(await f.p.locator('article[data-index="2"] [data-preview]').count(),0)
    assert.equal(await f.p.locator('.optimistic img').count(),1)
    await f.p.click('[data-opt-op=restore]')
    assert.equal(await f.p.getAttribute('#compose-images img','src'),f.calls[0].input.images[0].dataUrl)
  })
  await t.test('late four-image echo retires a timeout card before a reviewed retry can send',async t=>{
    const f=await fixture(t,browser,{prior:true})
    const {p,entries,calls}=f
    f.fail='mindflow.runNode'
    f.reason=timeoutReason
    await p.setInputFiles(picker,pics.slice(0,4))
    await p.locator(thumbs).nth(3).waitFor()
    await p.fill('#ins-input',message)
    await p.click('#ins-send-btn')
    await p.locator('.msg-delivery.unconfirmed').waitFor()
    assert.match(await p.innerText('.msg-delivery'),/回执超时.*送达未确认/)
    assert.match(await p.innerText('.ins-state-badge'),/送达未确认/)
    assert.doesNotMatch(await p.innerText('.msg-delivery'),/发送失败|连接中断/)
    assert.equal(await p.locator('.optimistic img').count(),4)
    const echo=n=>message+'\n\n【附图】\n'+pics.slice(0,n).map(({name},i)=>'- [附图 '+(i+1)+': '+name+'] /demo/'+name).join('\n')
    const refs=n=>pics.slice(0,n).map(({name})=>({path:'/demo/'+name}))
    entries.push({...entry('user',echo(3),3),images:refs(3)})
    await reopen(p)
    await p.locator('article[data-index="2"] [data-preview]').nth(2).waitFor()
    assert.equal(await p.locator('.optimistic img').count(),4)
    await p.click('[data-opt-op=retry]')
    entries.at(-1).text=echo(4)
    entries.at(-1).images=refs(4)
    await p.click(accept)
    await p.locator('[data-preview]:enabled').nth(3).waitFor()
    assert.doesNotMatch(await p.innerText('.ins-state-badge'),/送达未确认/)
    assert.equal(await p.locator('.optimistic').count(),0)
    assert.equal(await count(p),2)
    assert.equal(calls.length,1)
  })
  await t.test('failed verification cannot replay a timed out send, draft keeps the image',async t=>{
    const f=await fixture(t,browser)
    await sendImage(f,timeoutReason)
    f.historyUnavailable=true
    await f.p.click('[data-opt-op=retry]')
    await f.p.click(accept)
    await f.p.locator('#toast').filter({hasText:'未重试'}).waitFor()
    assert.equal(f.calls.length,1)
    await f.p.click('[data-opt-op=restore]')
    assert.equal(await f.p.inputValue('#ins-input'),message)
    assert.equal(await f.p.getAttribute('#compose-images img','src'),f.calls[0].input.images[0].dataUrl)
  })
  await t.test('lost enqueue receipt checks server ID and keeps one copy with its attachment',async t=>{
    const f=await fixture(t,browser,{working:true})
    f.fail='enqueue'
    f.reason=timeoutReason
    f.persistQueue=true
    await f.p.setInputFiles(picker,pics[0])
    await f.p.locator(thumbs).waitFor()
    await f.p.fill('#ins-input',message)
    await f.p.click('#ins-send-btn')
    await f.p.locator('#toast').filter({hasText:'无需重复添加'}).waitFor()
    assert.equal(await f.p.locator(queue).count(),1)
    assert.equal(await f.p.inputValue('#ins-input'),'')
    assert.equal(await f.p.locator(thumbs).count(),0)
    assert.deepEqual(f.calls.map(c=>c.op),['enqueue'])
    await f.p.click(queue+' [data-queue-op=withdraw]')
    assert.equal(await f.p.inputValue('#ins-input'),message)
    assert.equal(await f.p.getAttribute('#compose-images img','src'),f.calls[0].input.images[0].dataUrl)
  })
  await t.test('only explicit retry resends the original image',async t=>{
    const f=await fixture(t,browser)
    await sendImage(f,'fetch failed')
    f.fail=''
    await f.p.click('[data-opt-op=retry]')
    assert.equal(f.calls.length,1)
    await f.p.click(accept)
    await f.p.waitForSelector('.msg-delivery.sent')
    assert.equal(f.calls.length,2)
    assert.deepEqual(f.calls[1].input,f.calls[0].input)
  })
  await t.test('failed ordinary message restores editable draft',async t=>{
    const f=await fixture(t,browser)
    f.fail='mindflow.runNode'
    await f.p.fill('#ins-input',message)
    await f.p.click('#ins-send-btn')
    await f.p.click('#ins-messages [data-opt-op=restore]')
    assert.equal(await f.p.inputValue('#ins-input'),message)
    assert.equal(await count(f.p),0)
    assert.equal(f.calls.length,1)
  })
})

test('question submission in isolated Chromium',{skip:process.env.MINDFLOW_DIALOG_TESTS!=='1'},async t=>{
  const browser=await launchChromium()
  t.after(()=>browser.close())
  const card='#pending-question-card',option=card+' button.question-option',submit=card+' .question-submit'
  for (const mode of ['Enter','click','lag']) await t.test(mode+' answers a working session exactly once',async t=>{
    const f=await fixture(t,browser,{working:true,asking:mode==='lag'?'lag':true})
    const {p,hold,calls,node}=f
    const ack=hold('mindflow.runNode')
    await p.click(option)
    if (mode==='Enter') await p.keyboard.press('Enter')
    else await p.click(submit)
    await ack.entered()
    await p.keyboard.press('Enter')
    assert.equal(calls.length,1)
    const [{op,input}]=calls
    assert.equal(op,'mindflow.runNode')
    assert.equal(input.answerQuestion,true)
    assert.equal(input.steer,true)
    assert.equal(input.expectedSessionId,node.orcaSessionId)
    assert.equal(input.questionId,question.id)
    assert.equal(input.requestId,'opt_'+node.orcaSessionId+':7:choice')
    f.historyQuestion=question
    ack()
    await p.waitForFunction(()=>localStorage.getItem('mf-dismissed-questions-v1')?.includes(':7'))
    await p.reload()
    await p.locator('#ins-messages article.assistant').first().waitFor()
    assert.equal(await p.locator(card+':visible,.canvas-question:visible').count(),0)
  })
  await t.test('changed live question cannot be answered through a lagging snapshot',async t=>{
    const f=await fixture(t,browser,{asking:'lag',working:true})
    await f.p.click(option)
    f.historyQuestion={...question,id:'replacement'}
    await f.p.click(submit)
    await f.p.locator('#toast').filter({hasText:'变化'}).waitFor()
    assert.equal(f.calls.length,0)
  })
  for (const surface of [card,'.canvas-question']) await t.test(surface+' retries a definite rejection with the same identity',async t=>{
    const f=await fixture(t,browser,{asking:true,working:true})
    const {p,calls}=f
    f.fail='mindflow.runNode'
    f.reason='服务拒绝，未发送'
    await p.click(surface+' button.question-option')
    await p.click(surface+' .question-submit')
    await p.locator('#toast').filter({hasText:'未发送'}).waitFor()
    await p.locator(surface+' [aria-pressed=true]').waitFor()
    f.fail=''
    await p.click(surface+' .question-submit')
    await p.waitForFunction(()=>localStorage.getItem('mf-dismissed-questions-v1')?.includes(':7'))
    assert.equal(calls.length,2)
    assert.deepEqual(calls[0],calls[1])
  })
})

for (const engine of ['chromium','webkit']) test(engine+' follow-up survives repeated pointer click and older interrupted history',{
  skip:process.env.MINDFLOW_DIALOG_TESTS!=='1' || engine==='webkit' && process.env.MF_TEST_WEBKIT!=='1'
},async t=>{
  const browser=engine==='chromium'?await launchChromium():await createRequire(import.meta.url)('playwright').webkit.launch()
  t.after(()=>browser.close())
  const f=await fixture(t,browser,{direct:'codex',liveTurn:null,followUp:true})
  const {p,calls,entries}=f
  const stopped=p.getByText('当前轮已停止',{exact:true})
  await stopped.waitFor()
  await p.fill('#ins-input','继续')
  const b=await p.locator('#ins-send-btn').boundingBox(),x=b.x+b.width/2,y=b.y+b.height/2
  await p.mouse.click(x,y)
  await p.waitForTimeout(150)
  assert.equal(await p.evaluate(({x,y})=>document.elementFromPoint(x,y).closest('button')?.id,{x,y}),'ins-stop-btn')
  await p.mouse.click(x,y)
  await p.locator('.msg-delivery.sent').waitFor()
  await stopped.waitFor({state:'hidden'})
  assert.equal(await p.isVisible('.chat-progress'),false)
  assert.equal(await p.isVisible('#ins-stop-btn'),true)
  entries.push(entry('user','继续',4))
  f.history={state:'working',updatedAt:Date.now()}
  await p.locator('.msg-delivery.sent').waitFor({state:'detached'})
  await p.locator('.chat-progress').waitFor()
  assert.equal(await p.locator(user).filter({hasText:'继续'}).count(),1)
  assert.deepEqual(calls.map(c=>c.name),['mindflow.runNode'])
  await p.waitForTimeout(550)
  await p.click('#ins-stop-btn')
  await p.waitForFunction(()=>!document.querySelector('#ins-stop-btn').disabled)
  assert.deepEqual(calls.map(c=>c.name),['mindflow.runNode','mindflow.stopNode'])
  assert.equal(calls[1].input.expectedSessionId,sid)
  assert.equal(calls[1].input.expectedStopTurnId,turn)
  assert.equal(calls[1].input.stopSource,'button')
  f.history={state:'interrupted',updatedAt:Date.now()}
  entries.push({kind:'error',text:'直连任务已停止',ordinal:5})
  await stopped.waitFor()
  await p.locator('#ins-stop-btn').waitFor({state:'hidden'})
})
