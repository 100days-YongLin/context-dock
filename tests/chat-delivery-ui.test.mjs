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

async function fixture(t,browser,{working=false,queued=0,asking=false,prior=false}={}) {
  const context=await browser.newContext({serviceWorkers:'block',viewport:{width:1440,height:900}})
  const snap=sampleSnapshot(), page=snap.pages[0], [node,other]=page.nodes
  snap.pages=[page]
  page.nodes=[node,other]
  snap.tabLabels={}
  for (const task of page.nodes) Object.assign(task,{parentId:null,title:task===node?'路线规划':'其他任务',
    orcaSessionId:'session-'+task.id,sessionHost:'local',liveState:'done',prompt:'',note:''})
  if (working) node.liveState='working'
  if (asking) Object.assign(node,{liveState:'waiting',hasPendingQuestion:true,pendingQuestionKey:node.orcaSessionId+':7'})
  node.messageQueue=Array.from({length:queued},(_,i)=>({id:'queued-'+i,text:message}))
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
      return respond({state:node.liveState,orcaSessionId:node.orcaSessionId,epoch:'demo',entries,
        pendingQuestion:node.hasPendingQuestion?question:null})
    }
    if (!['mindflow.queue','mindflow.runNode'].includes(name)) {
      errors.push('unexpected '+name)
      return route.abort()
    }
    calls.push({op,input})
    await pause(op)
    if (state.fail===op) return route.fulfill({json:{ok:false,error:state.reason || '模拟网络失败'}})
    if (name==='mindflow.runNode') {
      node.liveState='working'
      node.hasPendingQuestion=false
      node.pendingQuestionKey=''
      return respond(snap)
    }
    if (op==='enqueue') node.messageQueue.push({id:input.itemId,text:input.text,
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
  await p.locator('#ins-messages article.assistant').filter({hasText:'就绪'}).waitFor()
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

test('chat delivery in isolated Chromium',{
  skip:process.env.MINDFLOW_DIALOG_TESTS!=='1' && 'Set MINDFLOW_DIALOG_TESTS=1 for Chromium'
},async t=>{
  const browser=await launchChromium()
  t.after(()=>browser.close())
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
    await p.waitForSelector('.optimistic [data-opt-op=retry]')
    assert.equal(await p.locator('.optimistic img').getAttribute('src'),f.calls[0].input.images[0].dataUrl)
  }
  await t.test('legacy fetch failed keeps image and editable text without resending',async t=>{
    const f=await fixture(t,browser,{prior:true})
    await sendImage(f,'fetch failed')
    const {p,calls}=f
    assert.match(await p.innerText('.msg-delivery'),/未确认是否送达.*核对会话/)
    assert.doesNotMatch(await p.innerText('body'),/发送失败|fetch failed/i)
    await reopen(p)
    assert.equal(await count(p),2)
    await p.click('[data-opt-op=restore]')
    assert.equal(await p.inputValue('#ins-input'),message)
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
      assert.equal(await count(p),uncertain?2:3)
      assert.equal(await p.locator('.optimistic').count(),uncertain?0:1)
      assert.equal(calls.length,1)
    })
  }
  await t.test('only explicit retry resends the original image',async t=>{
    const f=await fixture(t,browser)
    await sendImage(f,'fetch failed')
    f.fail=''
    await f.p.click('[data-opt-op=retry]')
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
