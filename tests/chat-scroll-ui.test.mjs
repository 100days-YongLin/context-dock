import test from 'node:test'
import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import {existsSync,readFileSync} from 'node:fs'
import {launchChromium,sampleSnapshot} from '../scripts/check-mindflow-dialogs.mjs'

const html=readFileSync(new URL('../mindflow-hub/public/index.html',import.meta.url),'utf8')
const origin='https://mindflow.invalid'
const frames=p=>p.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))))
const pane='#ins-messages'
const gap=p=>p.locator(pane).evaluate(el=>Math.round(el.scrollHeight-el.clientHeight-el.scrollTop))

async function fixture(t,browser,length=48,running=false,paired=false,hub=null,paging=null) {
  const context=await browser.newContext({serviceWorkers:'block',viewport:{width:1440,height:900}})
  const errors=[],reads=[],pictures=new Map()
  const preview=Promise.withResolvers()
  t.after(()=>preview.resolve())
  const receipt=Promise.withResolvers()
  t.after(async()=>{receipt.resolve();await context.close();assert.deepEqual(errors,[])})
  const snap=sampleSnapshot(),page=snap.pages[0],node=page.nodes[0]
  if (hub) Object.assign(snap,{hubMode:'remote-bridged',hubConfig:hub.config})
  snap.pages=[page]
  page.nodes=[node]
  snap.tabLabels={}
  Object.assign(node,{title:'调研记录',orcaSessionId:'demo',sessionHost:'local',liveState:'done',prompt:'',note:''})
  if (running) {
    Object.assign(node,{liveState:'working',agent:'codex',runtime:'direct'})
    snap.totalRunning=page.runningCount=1
  }
  const entries=Array.from({length},(_,i)=>({ordinal:i+1,role:i%2?'assistant':'user',text:'历史记录第 '+(i+1)+' 条，核对站点。'}))
  const other=entries.slice(0,42).map(e=>({...e,text:'另一节点 '+e.ordinal+' 条。'}))
  const offline=new Map()
  const gate=Promise.withResolvers()
  if (paired) {
    Object.assign(node,{runtime:'direct',agent:'codex',model:'default'})
    Object.assign(snap.catalog.hosts[0],{directEngines:{codex:true},directStatus:{codex:'ready'},directModels:{codex:[]}})
    page.nodes.push({...node,id:'source1',title:'另一节点',orcaSessionId:'second'})
    t.after(()=>gate.resolve())
  }
  const append=(text,role='assistant')=>{
    entries.push({ordinal:entries.length+1,role,text})
    node.lastAssistantMessage=text
  }
  await context.route('**/*',async route=>{
    const req=route.request()
    if (req.url()===origin+'/') return route.fulfill({contentType:'text/html',body:html})
    if (req.url()!==origin+'/api/request') return route.abort()
    const {name,input}=req.postDataJSON()
    const respond=output=>route.fulfill({json:{ok:true,output}})
    if (hub && name==='mindflow.getSnapshot') {
      hub.reads++
      if (hub.failure==='network') return route.abort()
      if (hub.failure==='fallback') return respond({remoteUnavailable:true,pages:[],hubConfig:{connected:false}})
    }
    if (hub && name==='mindflow.runNode') errors.push('unexpected dispatch')
    if (name==='mindflow.getSnapshot' || (name==='mindflow.mutate' && input.op==='selectNode')) return respond(snap)
    if (name==='mindflow.readChat') {
      if (paging) {
        const end=input.cursor ? input.cursor.before-1 : entries.length
        const start=Math.max(0,end-paging.size)
        if (input.cursor) {
          paging.requests.push(input.cursor.before)
          await paging.wait
          if (paging.fail) return route.fulfill({status:503,json:{ok:false,error:'读取失败'}})
        }
        return respond({entries:entries.slice(start,end),cursor:start?{before:start+1,epoch:'demo'}:null,
          state:node.liveState,epoch:'demo',orcaSessionId:node.orcaSessionId})
      }
      const outage=offline.get(input.nodeId)
      if (outage) {
        await outage.wait
        if (outage.failed) return route.fulfill({status:503,json:{ok:false,error:'临时不可用'}})
        return respond({orcaSessionId:input.expectedSessionId,state:'offline',offlineHostLabel:'MacBook Pro',entries:[]})
      }
      if (paired && input.nodeId==='source1') {
        await gate.promise
        return respond({entries:other,state:'done',epoch:'second',orcaSessionId:'second'})
      }
      return respond({entries,state:node.liveState,epoch:'demo',orcaSessionId:node.orcaSessionId})
    }
    if (name==='mindflow.plan' && node.planId) {
      if (input.op==='list') return respond({plans:[],templates:[]})
      if (input.op==='get') return respond({id:node.planId,title:'核对图片',state:'done',steps:[
        {id:'review',kind:'task',title:'审阅',state:'done',prompt:'检查',deps:[],sid:'demo'}]})
      if (input.op==='chat') return respond({entries,state:'done'})
    }
    if (name==='mindflow.readImage') {
      reads.push(input.path)
      await preview.promise
      if (pictures.has(input.path)) return respond({dataUrl:pictures.get(input.path)})
      return respond({dataUrl:'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='})
    }
    if (name==='mindflow.runNode') {
      await receipt.promise
      append(input.promptOverride,'user')
      append('已收到这一轮')
      return respond(snap)
    }
    errors.push(name)
    return route.abort()
  })
  const p=await context.newPage()
  p.setDefaultTimeout(5000)
  p.on('pageerror',err=>errors.push(err.message))
  await p.addInitScript(()=>{
    window.EventSource=class extends EventTarget {
      constructor(){super();window.feed=this}
    }
  })
  await p.goto(origin)
  await p.click('#wf-node-source0 .task-row')
  const rendered=async text=>{
    await p.locator(pane+' .msg-body').filter({hasText:text}).waitFor({state:'attached'})
    await frames(p)
  }
  await rendered(entries.at(-1).text)
  await p.evaluate(()=>document.fonts.ready.then(()=>true))
  await frames(p)
  if (!paired) assert.ok(Math.abs(await gap(p))<=2,'initial history opens at bottom')
  const push=()=>p.evaluate(s=>window.feed.dispatchEvent(new MessageEvent('mindflow.changed',{data:JSON.stringify(s)})),snap)
  const notify=async text=>{
    append(text)
    await push()
  }
  const update=async (text,held=false)=>{
    await notify(text)
    if (held) {
      await p.waitForFunction(text=>document.querySelector('#ins-messages').history?.entries.at(-1)?.text===text,text)
      await frames(p)
    } else await rendered(text)
  }
  return {p,node,entries,other,offline,push,release:gate.resolve,append,rendered,update,notify,reads,pictures,decode:preview.resolve,ack:async()=>{receipt.resolve();await rendered('已收到这一轮')}}
}

// Use a wheel gesture and a text range. Measuring scrollTop alone misses a
// moved paragraph when the transcript DOM is replaced.
async function wheel(p,dy) {
  const r=await p.locator(pane).boundingBox()
  await p.mouse.move(r.x+r.width/2,r.y+r.height/2)
  await p.mouse.wheel(0,dy)
  await p.waitForFunction(({pane,dy})=>{
    const box=document.querySelector(pane)
    const distance=box.scrollHeight-box.clientHeight-box.scrollTop
    return dy<0 ? distance>10 : distance<=2
  },{pane,dy})
  await frames(p)
}

async function position(p,text) {
  return p.locator(pane).evaluate((box,text)=>{
    const area=box.getBoundingClientRect()
    const lines=[...box.querySelectorAll('.msg-body')].map(el=>{
      const range=document.createRange()
      range.selectNodeContents(el)
      const r=range.getBoundingClientRect()
      return {text:el.textContent.trim(),y:r.top-area.top,visible:r.top>=area.top && r.bottom<=area.bottom}
    })
    return text ? lines.find(l=>l.text===text) : lines.find(l=>l.visible && l.y>area.height/3)
  },text)
}

async function stable(t,f,rounds) {
  const anchor=await position(f.p)
  assert.ok(anchor?.visible)
  const distance=await gap(f.p)
  const shifts=[]
  for (let i=1;i<=rounds;i++) {
    await f.update('新进展第 '+i+' 条，继续核对步行距离。')
    const after=await position(f.p,anchor.text)
    shifts.push(Math.round(after.y-anchor.y))
    assert.ok(after.visible && Math.abs(after.y-anchor.y)<=2,'history moved '+shifts.at(-1)+'px')
  }
  t.diagnostic('initial gap='+distance+'px, text shifts='+shifts.join(',')+'px')
  assert.ok(await gap(f.p)>distance,'new content should grow below the reader')
}

for (const engine of ['chromium','webkit']) test('drawer history follows the latest message in '+engine,{
  skip:process.env.MINDFLOW_DIALOG_TESTS!=='1' && 'Set MINDFLOW_DIALOG_TESTS=1 for browser tests'
},async t=>{
  let browser
  if (engine==='webkit') {
    const require=createRequire(import.meta.url)
    let webkit
    try { ({webkit}=require('playwright')) } catch (err) {
      if (err.code==='MODULE_NOT_FOUND') return t.skip('Set NODE_PATH to Playwright for WebKit')
      throw err
    }
    if (!existsSync(webkit.executablePath())) return t.skip('Install Playwright WebKit to cover the Mac engine')
    browser=await webkit.launch()
  } else browser=await launchChromium({scrollbars:true})
  t.after(()=>browser.close())
  async function bottom(t,p,phase,text) {
    await frames(p)
    const distance=await gap(p),top=await p.locator(pane).evaluate(b=>b.scrollTop)
    t.diagnostic(phase+' top='+top+' gap='+distance)
    assert.ok(top>0 && Math.abs(distance)<=2 && (await position(p,text))?.visible,phase+' must show the last message')
  }
  await t.test('fast prepend keeps every frame stable without flashing a loading hint',async t=>{
    const gate=Promise.withResolvers(),paging={size:20,requests:[],wait:gate.promise}
    t.after(()=>gate.resolve())
    const {p,entries,rendered}=await fixture(t,browser,60,false,false,null,paging)
    await p.locator(pane).evaluate(box=>{
      const row=box.querySelector('article'),edge=box.querySelector('[data-history-edge]')
      box.scrollTop=0
      const y=row.getBoundingClientRect().top
      window.samples=[]
      function sample() {
        window.samples.push([row.isConnected,row.getBoundingClientRect().top-y,edge.isConnected?edge.textContent:''])
        if(window.samples.length<60) requestAnimationFrame(sample)
      }
      sample()
    })
    await p.waitForFunction(()=>!!document.querySelector("#ins-messages").olderPending)
    await frames(p)
    gate.resolve()
    await rendered(entries[20].text)
    await frames(p)
    const samples=await p.evaluate(()=>window.samples)
    t.diagnostic(JSON.stringify(samples.slice(0,8)))
    assert.ok(samples.every(([mounted,shift])=>mounted && Math.abs(shift)<=0.51))
    assert.ok(samples.every(([,,label])=>!label))
  })
  await t.test('top scroll loads once, keeps the visible row and stops at the first record',async t=>{
    const gate=Promise.withResolvers(),paging={size:20,requests:[],wait:gate.promise}
    t.after(()=>gate.resolve())
    const {p,entries,rendered}=await fixture(t,browser,60,false,false,null,paging)
    assert.deepEqual(paging.requests,[])
    const top=()=>p.locator(pane).evaluate(b=>{b.scrollTop=0})
    await top()
    await p.waitForFunction(()=>!!document.querySelector('#ins-messages').olderPending)
    await frames(p)
    const anchor=await position(p)
    await p.getByText('正在读取更早记录…',{exact:true}).waitFor()
    assert.ok(Math.abs((await position(p,anchor.text)).y-anchor.y)<1)
    await p.locator(pane).evaluate(b=>{for(let i=0;i<8;i++) b.dispatchEvent(new Event('scroll'))})
    await frames(p)
    gate.resolve()
    await rendered(entries[20].text)
    assert.deepEqual(paging.requests,[41])
    assert.ok(Math.abs((await position(p,anchor.text)).y-anchor.y)<2)
    await top()
    await rendered(entries[0].text)
    await top()
    await frames(p)
    assert.deepEqual(paging.requests,[41,21])
    assert.equal(await p.locator('[data-history-edge]').count(),0)
  })
  await t.test('preload before hitting the edge reuses the transcript and shifts action indices',async t=>{
    const gate=Promise.withResolvers(),paging={size:40,requests:[],wait:gate.promise}
    t.after(()=>gate.resolve())
    const {p,entries,rendered}=await fixture(t,browser,80,false,false,null,paging)
    await p.locator(pane).evaluate(b=>{
      window.kept=b.querySelector('article[data-index="0"]')
      b.scrollTop=Math.round(b.clientHeight*.65)
    })
    await p.waitForFunction(()=>!!document.querySelector('[data-history-edge][aria-busy=true]'))
    assert.ok(await p.locator(pane).evaluate(b=>b.scrollTop>96))
    const anchor=await position(p)
    gate.resolve()
    await rendered(entries[0].text)
    assert.ok(Math.abs((await position(p,anchor.text)).y-anchor.y)<2)
    assert.ok(await p.locator(pane).evaluate(b=>window.kept===b.querySelector('article[data-index="40"]') &&
      b.messages[window.kept.dataset.index].ordinal===41))
    assert.deepEqual(paging.requests,[41])
  })
  await t.test('a short prepend stops at the page boundary until another upward scroll',async t=>{
    const paging={size:20,requests:[]}
    const {p,entries,rendered}=await fixture(t,browser,60,false,false,null,paging)
    paging.size=2
    const top=()=>p.locator(pane).evaluate(b=>{b.scrollTop=0})
    await top()
    await rendered(entries[38].text)
    for(let i=0;i<5;i++) await frames(p)
    assert.deepEqual(paging.requests,[41])
    assert.ok((await position(p,entries[40].text)).visible)
    assert.ok(await p.locator(pane).evaluate(b=>b.scrollTop>0 && b.scrollTop<b.clientHeight))
    await top()
    await rendered(entries[36].text)
    await frames(p)
    assert.deepEqual(paging.requests,[41,39])
  })
  await t.test('a short first page fills itself without a scroll gesture',async t=>{
    const paging={size:2,requests:[]}
    const {p}=await fixture(t,browser,32,false,false,null,paging)
    await p.waitForFunction(()=>{const box=document.querySelector('#ins-messages');return box.scrollHeight>box.clientHeight})
    assert.ok(paging.requests.length>=1)
    assert.equal(new Set(paging.requests).size,paging.requests.length)
  })
  await t.test('a failed page keeps the transcript and offers one retry',async t=>{
    const paging={size:20,requests:[],fail:true}
    const {p,entries,rendered}=await fixture(t,browser,40,false,false,null,paging)
    await p.locator(pane).evaluate(b=>{b.scrollTop=0})
    const retry=p.locator('[data-chat="older"]')
    await retry.waitFor()
    await rendered(entries[20].text)
    assert.deepEqual(paging.requests,[21])
    paging.fail=false
    await retry.click()
    await rendered(entries[0].text)
    assert.deepEqual(paging.requests,[21,21])
  })
  await t.test('Dashboard heartbeat, brief disconnect and sustained outage preserve the reader',async t=>{
    const hub={reads:0,config:{enabled:true,connected:false,lastError:'模拟心跳丢失'}}
    const {p,push,entries}=await fixture(t,browser,80,false,true,hub)
    const send=p.locator('#ins-send-btn'),status=p.locator('#ins-connection')
    const tick=()=>p.evaluate(()=>window.feed.dispatchEvent(new Event('vault.changed')))
    const draft='未发送的笔记'
    await p.fill('#ins-input',draft)
    await wheel(p,-900)
    const anchor=await position(p)
    await p.locator(pane+' .msg-body').filter({hasText:anchor.text}).evaluate(el=>{
      const range=document.createRange()
      range.selectNodeContents(el)
      getSelection().removeAllRanges()
      getSelection().addRange(range)
    })
    const check=async()=>{
      assert.equal(await p.isVisible('#sync-note'),false)
      assert.equal(await p.inputValue('#ins-input'),draft)
      assert.equal(await p.evaluate(()=>getSelection().toString().trim()),anchor.text)
      assert.ok(Math.abs((await position(p,anchor.text)).y-anchor.y)<=2)
    }
    assert.doesNotMatch(await p.textContent('#hub-status-btn'),/重连/)
    assert.ok(await send.isEnabled())
    hub.failure='network'
    await tick()
    await p.waitForSelector('#ins-send-btn:disabled')
    await check()
    assert.equal(await status.isVisible(),false)
    assert.doesNotMatch(await p.textContent('#hub-status-btn'),/重连/)
    hub.failure=null
    await tick()
    await p.waitForSelector('#ins-send-btn:enabled')
    await check()
    hub.failure='fallback'
    await tick()
    await p.waitForSelector('#ins-send-btn:disabled')
    const start=hub.reads
    await push()
    await status.waitFor({timeout:10000})
    assert.ok(hub.reads>start)
    assert.ok(await send.isDisabled())
    assert.match(await p.textContent('#hub-status-btn'),/重连/)
    await check()
    entries.push({ordinal:entries.length+1,role:'assistant',text:'恢复后的新进展'})
    hub.failure=null
    await status.waitFor({state:'hidden'})
    await p.waitForFunction(()=>document.querySelector('#ins-messages').history?.entries.at(-1)?.text==='恢复后的新进展')
    assert.ok(await send.isEnabled())
    await check()
  })
  for (const mode of ['offline snapshot','offline uncached reply','short read failure']) await t.test(mode+' preserves the reading position through reconnect',async t=>{
    const {p,node,entries,offline,push,update}=await fixture(t,browser,80,false,true)
    const box=p.locator(pane)
    if (mode==='offline uncached reply') {
      // Exceed the 500k rendered transcript cache with ordinary escaped text.
      for (const e of entries.slice(0,48)) e.text+=' & '.repeat(1800)
      await update('长记录末尾')
      assert.ok(await box.evaluate(b=>b.innerHTML.length>500000))
    }
    const draft='尚未发送的路线备注'
    await p.fill('#ins-input',draft)
    await wheel(p,-900)
    const anchor=await position(p)
    assert.ok(anchor?.visible)
    await box.locator('.msg-body').filter({hasText:anchor.text}).evaluate(el=>{
      const range=document.createRange()
      range.selectNodeContents(el)
      getSelection().removeAllRanges()
      getSelection().addRange(range)
    })
    const check=async phase=>{
      const after=await position(p,anchor.text)
      const selected=await p.evaluate(()=>getSelection().toString().trim())
      const count=await box.locator('.msg-body').count()
      t.diagnostic(phase+' rows='+count+' selection='+selected.length+' shift='+(after?after.y-anchor.y:'missing'))
      assert.equal(count,entries.length,phase+' lost history')
      assert.ok(after?.visible && Math.abs(after.y-anchor.y)<=2)
      assert.equal(selected,anchor.text)
      assert.equal(await p.inputValue('#ins-input'),draft)
      assert.equal(await p.locator('#sync-note').isVisible(),false)
    }
    await check('online')
    // A snapshot may arrive before the matching history response. Observe
    // the intermediate paint too, even if the final cached reply repairs it.
    const held=Promise.withResolvers()
    const isChat=req=>req.url()===origin+'/api/request' && req.postDataJSON().name==='mindflow.readChat'
    offline.set(node.id,{wait:held.promise,failed:mode==='short read failure'})
    if (mode==='offline snapshot') node.liveState='offline'
    else node.lastAssistantMessage='状态更新'
    const request=p.waitForRequest(isChat)
    try {
      await push()
      await request
      // Wait past the chat renderer's coalescing window before releasing readChat.
      await p.waitForTimeout(250)
      await check('snapshot')
    } finally {
      held.resolve()
      const response=await (await request).response()
      await response.finished()
      assert.equal(response.status(),mode==='short read failure'?503:200)
    }
    await p.waitForTimeout(250)
    await check('reply')
    assert.equal(await box.getByText(mode==='short read failure'?/重试/:/离线/).count(),1)
    offline.delete(node.id)
    node.liveState='done'
    await update('恢复连接后的新消息')
    await check('reconnected')
    assert.equal(await box.getByText(/离线|正在重试/).count(),0)
  })
  await t.test('offline replacement session cannot inherit the same node’s previous history',async t=>{
    const {p,node,offline,push,entries}=await fixture(t,browser,80,false,true)
    offline.set(node.id,{})
    node.orcaSessionId='replacement'
    await push()
    const box=p.locator(pane)
    await box.getByText(/离线/).first().waitFor()
    assert.equal(await box.locator('.msg-body').count(),0)
    assert.ok(!(await box.innerText()).includes(entries.at(-1).text))
  })
  await t.test('first offline read after switching nodes never shows another transcript or draft',async t=>{
    const {p,entries,other,offline,release,rendered}=await fixture(t,browser,80,false,true)
    const draft='仅属于第一个节点'
    await p.fill('#ins-input',draft)
    offline.set('source1',{})
    await p.click('#ins-close-btn')
    await p.click('#wf-node-source1 .task-row')
    const box=p.locator(pane)
    await box.getByText(/离线/).first().waitFor()
    assert.equal(await box.locator('.msg-body').count(),0)
    assert.equal(await p.inputValue('#ins-input'),'')
    assert.ok(!(await box.innerText()).includes(entries.at(-1).text))
    offline.delete('source1')
    release()
    // Recovery must not require a click or a changed snapshot.
    await rendered(other.at(-1).text)
    assert.equal(await box.getByText(/离线/).count(),0)
    assert.ok(!(await box.innerText()).includes(entries.at(-1).text))
    await p.click('#ins-close-btn')
    await p.click('#wf-node-source0 .task-row')
    await rendered(entries.at(-1).text)
    assert.equal(await p.inputValue('#ins-input'),draft)
    assert.ok(!(await box.innerText()).includes(other.at(-1).text))
  })
  await t.test('first open, same node reopen without selection, delayed switch and cached return',async t=>{
    const {p,entries,other,release,rendered}=await fixture(t,browser,100,false,true)
    const latest=entries.at(-1).text
    await bottom(t,p,'first',latest)
    const open=async index=>{
      await p.click('#ins-close-btn')
      await p.click('#wf-node-source'+index+' .task-row')
    }
    await wheel(p,-12000)
    assert.equal(await p.locator(pane).evaluate(b=>b.scrollTop),0)
    assert.ok(await p.evaluate(()=>getSelection().isCollapsed))
    await open(0)
    await rendered(latest)
    await bottom(t,p,'reopen without selection',latest)
    await open(1)
    await p.locator(pane).getByText('正在加载对话记录…').waitFor()
    await frames(p)
    assert.equal(await p.locator(pane+' .msg-body').count(),0)
    release()
    await rendered(other.at(-1).text)
    await bottom(t,p,'delayed',other.at(-1).text)
    await wheel(p,-650)
    await open(0)
    await rendered(latest)
    await bottom(t,p,'cached',latest)
  })
  await t.test('same node reopen with a retained selection in the oldest messages starts at the bottom',async t=>{
    const {p,entries,rendered,update}=await fixture(t,browser,100,false,true)
    await wheel(p,-12000)
    assert.equal(await p.locator(pane).evaluate(b=>b.scrollTop),0)
    const old=entries[1].text
    assert.ok((await position(p,old)).visible)
    await p.locator(pane+' .msg-body').filter({hasText:old}).evaluate(el=>{
      const range=document.createRange()
      range.selectNodeContents(el)
      const selection=getSelection()
      selection.removeAllRanges()
      selection.addRange(range)
    })
    // A pointer press can clear the selection before the app receives click.
    // Dispatch only click to reproduce the retained WKWebView selection.
    const selected=()=>p.evaluate(()=>getSelection().toString().trim())
    assert.equal(await selected(),old)
    await p.dispatchEvent('#ins-close-btn','click')
    await p.locator('#inspector.closed').waitFor({state:'attached'})
    await frames(p)
    assert.equal(await selected(),old)
    await p.dispatchEvent('#wf-node-source0 .task-row','click')
    await p.locator('#inspector:not(.closed)').waitFor()
    const latest=entries.at(-1).text
    await rendered(latest)
    await bottom(t,p,'reopen with selection',latest)
    assert.equal(await selected(),'')
    await update('重开后的新消息')
    await bottom(t,p,'append after reopen','重开后的新消息')
  })
  await t.test('explicitly clicking the open task again returns to the latest entry',async t=>{
    const {p,entries}=await fixture(t,browser,100,false,true)
    await wheel(p,-12000)
    assert.equal(await p.locator(pane).evaluate(b=>b.scrollTop),0)
    await p.click('#wf-node-source0 .task-row')
    await bottom(t,p,'repeat click',entries.at(-1).text)
  })
  await t.test('a transient layout clamp during replacement must not look like scrolling up',async t=>{
    const {p,update}=await fixture(t,browser,100,false,true)
    // Simulate a layout pass with temporarily empty content. The browser
    // clamps the offset itself, without wheel, pointer or keyboard input.
    await p.locator(pane).evaluate(box=>{
      const observer=new MutationObserver(()=>{
        observer.disconnect()
        const style=document.createElement('style')
        style.textContent='#ins-messages > * { display:none !important }'
        document.head.append(style)
        box.dataset.clamp=String(box.scrollTop)
        style.remove()
        void box.scrollHeight
      })
      observer.observe(box,{childList:true})
    })
    await update('重绘后的最新消息')
    assert.equal(await p.locator(pane).getAttribute('data-clamp'),'0')
    await bottom(t,p,'layout recovery','重绘后的最新消息')
  })
  await t.test('a forced refresh on delayed send acknowledgement respects intervening scroll',async t=>{
    const f=await fixture(t,browser)
    await f.p.fill('#ins-input','下一轮')
    await f.p.click('#ins-send-btn')
    await f.p.locator(pane+' article.optimistic').waitFor()
    await wheel(f.p,-900)
    const anchor=await position(f.p)
    assert.ok(anchor?.visible)
    await f.ack()
    const after=await position(f.p,anchor.text)
    t.diagnostic('ack text shift='+Math.round(after.y-anchor.y)+'px')
    assert.ok(after.visible && Math.abs(after.y-anchor.y)<=2)
  })
  await t.test('reload, live update and delayed send receipt follow unless scrolled up',async t=>{
    const {p,entries,rendered,update,ack}=await fixture(t,browser,100,false,true)
    await p.reload()
    await rendered(entries.at(-1).text)
    await bottom(t,p,'reload',entries.at(-1).text)
    await update('刷新后的进展')
    await bottom(t,p,'refresh','刷新后的进展')
    await p.fill('#ins-input','确认进度')
    await p.click('#ins-send-btn')
    await p.locator(pane+' article.optimistic').waitFor()
    await frames(p)
    const pendingGap=await gap(p)
    t.diagnostic('optimistic top='+await p.locator(pane).evaluate(b=>b.scrollTop)+' gap='+pendingGap)
    await ack()
    await bottom(t,p,'receipt','已收到这一轮')
    assert.ok(Math.abs(pendingGap)<=2,'optimistic message gap='+pendingGap)
    await wheel(p,-1000)
    const anchor=await position(p)
    await update('保持上翻位置')
    const after=await position(p,anchor.text)
    t.diagnostic('reading shift='+(after.y-anchor.y))
    assert.ok(after.visible && Math.abs(after.y-anchor.y)<=2)
  })
})

test('chat reading position in isolated Chromium',{
  skip:process.env.MINDFLOW_DIALOG_TESTS!=='1' && 'Set MINDFLOW_DIALOG_TESTS=1 for Chromium'
},async t=>{
  const browser=await launchChromium({scrollbars:true})
  t.after(()=>browser.close())
  // No EventSource notifications here. Only the running-node timers can
  // deliver these changes, including the refresh with unchanged history.
  const nextRead=p=>p.waitForResponse(r=>r.url()===origin+'/api/request' &&
    r.request().postDataJSON().name==='mindflow.readChat',{timeout:10000})
  const selectLine=async p=>{
    const anchor=await position(p)
    const line=await p.locator(pane+' .msg-body').filter({hasText:anchor.text}).evaluate(el=>{
      const range=document.createRange()
      range.selectNodeContents(el)
      const r=range.getClientRects()[range.getClientRects().length-1]
      return {x:r.left+1,y:r.top+r.height/2,end:r.right-1}
    })
    await p.mouse.move(line.x,line.y)
    await p.mouse.down()
    await p.mouse.move(line.end,line.y,{steps:8})
    await p.mouse.up()
    const selection=()=>p.evaluate(()=>getSelection().toString().trim())
    const selected=await selection()
    assert.equal(selected,anchor.text)
    return {anchor,selection,selected}
  }
  await t.test('a selection at the bottom pauses following until the reader scrolls back',async t=>{
    const {p,update}=await fixture(t,browser,80,true)
    const {anchor,selection,selected}=await selectLine(p)
    assert.ok(Math.abs(await gap(p))<=2)
    await update('选中时追加')
    const after=await position(p,anchor.text)
    t.diagnostic('selected at bottom shift='+(after.y-anchor.y)+'px, selected='+(await selection()).length+'/'+selected.length)
    assert.ok(after.visible && Math.abs(after.y-anchor.y)<=2)
    assert.equal(await selection(),selected)
    await p.evaluate(()=>getSelection().removeAllRanges())
    await wheel(p,20000)
    await update('恢复跟随')
    assert.ok(Math.abs(await gap(p))<=2)
  })
  await t.test('silent polls preserve a released text selection while reading older messages',async t=>{
    const {p,append,rendered}=await fixture(t,browser,80,true)
    await wheel(p,-1300)
    const {anchor,selection,selected}=await selectLine(p)
    const latest='静默追加的进度'
    for (const phase of ['unchanged','appended']) {
      if (phase==='appended') append(latest)
      await nextRead(p)
      await frames(p)
      // Allow the coalesced transcript paint to run before checking selection.
      await nextRead(p)
      await frames(p)
      const after=await position(p,anchor.text)
      const actual=await selection()
      t.diagnostic(phase+' shift='+(after.y-anchor.y)+'px, selected='+actual.length+'/'+selected.length)
      assert.ok(after.visible && Math.abs(after.y-anchor.y)<=2)
      assert.equal(actual,selected,phase+' poll discarded the selection')
    }
    await p.evaluate(()=>getSelection().removeAllRanges())
    await rendered(latest)
    assert.ok(Math.abs((await position(p,anchor.text)).y-anchor.y)<=2)
  })
  await t.test('silent appends stay below the reader and follow again at the bottom',async t=>{
    const {p,append,rendered}=await fixture(t,browser,80,true)
    await wheel(p,-1100)
    const anchor=await position(p),distance=await gap(p)
    append('上翻时静默追加')
    await rendered('上翻时静默追加')
    const after=await position(p,anchor.text)
    assert.ok(after.visible && Math.abs(after.y-anchor.y)<=2)
    assert.ok(await gap(p)>distance)
    await wheel(p,20000)
    append('底部静默追加')
    await rendered('底部静默追加')
    t.diagnostic('reading shift='+(after.y-anchor.y)+'px, bottom gap='+await gap(p)+'px')
    assert.ok((await position(p,'底部静默追加')).visible)
    assert.ok(Math.abs(await gap(p))<=2)
  })
  await t.test('phone photo survives refresh, retries explicitly and drops the old preview on revocation',async t=>{
    const {p,entries,update,reads,pictures,decode}=await fixture(t,browser,2)
    const path='/fixture/.mindflow-mobile-images/'+'a'.repeat(64)+'.png'
    const photo={ordinal:3,role:'user',kind:'message',text:'请查看图片',images:[{path}]}
    entries.push(photo)
    pictures.set(path,'data:image/png;base64,AAAA')
    decode()
    await update('首次读取')
    const card=p.locator(pane+' article[data-index="2"].media-only')
    const retry=card.getByRole('button',{name:'重试加载附图 1'})
    await retry.waitFor()
    await update('刷新保留重试入口')
    assert.deepEqual(reads,[path])
    pictures.delete(path)
    await retry.click()
    await card.locator('img').waitFor()
    await update('刷新保留缩略图')
    assert.deepEqual(reads,[path,path])
    await card.locator('.image-thumb').click()
    await p.locator('#image-lightbox[open]').waitFor()
    assert.equal(await p.innerText('#lb-title'),'附图 1')
    photo.images[0].unavailable=true
    await update('原图失效')
    await p.locator('#image-lightbox[open]').waitFor({state:'hidden'})
    assert.equal(await card.locator('[data-preview]').count(),0)
    assert.match(await card.innerText(),/暂不可用/)
    delete photo.images[0].unavailable
    await update('重新授权')
    await card.locator('img').waitFor()
    assert.deepEqual(reads,[path,path,path])
  })
  await t.test('view operations fold only paired shells, load on demand and stay expanded during streaming',async t=>{
    const {p,entries,update,reads,pictures,decode}=await fixture(t,browser,2)
    const samples=await p.evaluate(()=>Array.from({length:7},(_,i)=>{
      const canvas=document.createElement('canvas')
      canvas.width=200;canvas.height=90
      const ctx=canvas.getContext('2d')
      ctx.fillStyle='hsl('+(180+i*39)+' 54% 37%)'
      ctx.fillRect(0,0,200,90)
      ctx.fillStyle='white';ctx.font='bold 24px sans-serif'
      ctx.fillText('Sample 0'+(i+1),36,54)
      return canvas.toDataURL()
    }))
    samples.forEach((url,i)=>pictures.set('/demo/source-'+(i+1)+'.png',url))
    const field=p.locator('#ins-input')
    await field.fill('待补充的草稿')
    const shell=summary=>entries.push({ordinal:entries.length+1,kind:'tool',state:'completed',name:'shell',summary})
    function view(path,extra={}) {
      shell('预处理 '+entries.length)
      entries.push({ordinal:entries.length+1,role:'assistant',text:'Viewed image',imageOperation:'view',
        imagePreparationOrdinal:entries.length,images:[{path}],...extra})
    }
    shell('保留在组外')
    for (let i=1;i<=6;i++) view('/demo/source-'+i+'.png')
    await update('完成第一轮核对')
    const group=p.locator(pane+' .image-views')
    const title=group.locator('summary')
    assert.match(await title.innerText(),/已查看 6 张图片/)
    assert.equal(await group.locator('.view-tool').count(),6)
    assert.match(await p.locator(pane+' .tool-steps').textContent(),/保留在组外/)
    assert.deepEqual(reads,[])
    decode()
    await title.click()
    await group.locator('img').nth(5).waitFor({state:'attached'})
    assert.deepEqual(reads,Array.from({length:6},(_,i)=>'/demo/source-'+(i+1)+'.png'))
    assert.deepEqual(await group.locator('img').evaluateAll(images=>images.map(img=>img.src)),samples.slice(0,6))
    await group.locator('button').first().click()
    await p.locator('#image-lightbox[open]').waitFor()
    assert.equal(await p.locator('#lb-img').getAttribute('src'),samples[0])
    await p.keyboard.press('Escape')
    entries.pop()
    view('/demo/source-7.png')
    await update('新增一张')
    assert.match(await title.innerText(),/已查看 7 张图片/)
    await group.locator('img').nth(6).waitFor()
    assert.equal(reads.length,7)
    await p.setViewportSize({width:375,height:667})
    await frames(p)
    assert.ok(await group.evaluate(el=>el.open && el.scrollWidth<=el.clientWidth))
    assert.equal(await field.inputValue(),'待补充的草稿')
    await title.click()
    await update('核对结束')
    assert.equal(await group.evaluate(el=>el.open),false)
  })

  await t.test('legacy reused paths and unavailable views never impersonate earlier images',async t=>{
    const {p,entries,update,reads,decode}=await fixture(t,browser,2)
    const add=(path,extra={})=>entries.push({ordinal:entries.length+1,role:'assistant',text:'Viewed image',images:[{path}],...extra})
    decode()
    add('/tmp/out.png')
    await update('查看完成')
    await p.locator(pane+' article .image-thumb img').waitFor()
    assert.deepEqual(reads,['/tmp/out.png'])
    entries.pop()
    entries.push({kind:'tool',name:'shell',state:'completed',ordinal:entries.length+1})
    add('/tmp/out.png')
    add('/demo/unavailable.png',{imageOperation:'view',imageUnavailable:true})
    await update('下面是其他图片')
    const group=p.locator(pane+' .image-views')
    await group.locator('summary').click()
    assert.equal(await group.locator('.view-missing').count(),3)
    assert.equal(await group.locator('[data-preview]').count(),0)
    assert.equal(await group.locator('.view-tool').count(),1)
    assert.deepEqual(reads,['/tmp/out.png'])
    add('/demo/single.png')
    add('/demo/generated.png',{imageOperation:'generate',text:'Generated image'})
    add('/demo/view.png')
    add('/demo/attachment.png',{role:'user'})
    await update('正文结束')
    await p.locator(pane+' article .image-thumb img').nth(3).waitFor()
    assert.equal(await group.count(),1)
    assert.deepEqual(reads.slice(1),['/demo/single.png','/demo/generated.png','/demo/view.png','/demo/attachment.png'])
  })

  await t.test('plan sidebar directs image views to the full chat without reading files',async t=>{
    const {p,node,entries,notify,reads}=await fixture(t,browser,2)
    node.planId='plan'
    for (const ordinal of [3,4]) entries.push({ordinal,role:'assistant',text:'Viewed image',
      imageOperation:'view',images:[{path:'/demo/'+ordinal+'.png'}]})
    await notify('完成审阅')
    await p.click('#task-details [data-action="edit-plan"]')
    await p.click('#plan-dialog [data-p="chat"]')
    await p.click('#plan-chat .image-views summary')
    await p.locator('#plan-dialog [data-p="continue"]').waitFor()
    assert.match(await p.locator('#plan-chat').innerText(),/打开完整对话查看图片/)
    assert.equal(await p.locator('#plan-chat [data-preview]').count(),0)
    assert.deepEqual(reads,[])
  })

  await t.test('native right scrollbar drags during live updates without moving the canvas',async t=>{
    const f=await fixture(t,browser,260),{p}=f
    const box=p.locator(pane),r=await box.boundingBox()
    const canvas=()=>p.locator('#canvas-plane').evaluate(el=>el.style.transform)
    const before=await canvas()
    const x=r.x+r.width-13,y=r.y+r.height-12
    await p.mouse.move(x,y)
    await p.mouse.down()
    let last=await box.evaluate(b=>b.scrollTop)
    for (let i=1;i<=4;i++) {
      await p.mouse.move(x,y-i*58,{steps:4})
      await frames(p)
      const top=await box.evaluate(b=>b.scrollTop)
      assert.ok(top<last-300,'thumb must move up with pointer, got '+(top-last))
      await f.update('拖动中收到进展 '+i,true)
      assert.ok(Math.abs(await box.evaluate(b=>b.scrollTop)-top)<=2)
      last=top
    }
    await p.mouse.up()
    await box.locator('.msg-body').filter({hasText:'拖动中收到进展 4'}).waitFor()
    assert.ok(Math.abs(await box.evaluate(b=>b.scrollTop)-last)<=2)
    // The new content changed the track ratio. Grab the thumb at its new center.
    const center=await box.evaluate(b=>{
      const h=b.clientHeight, thumb=Math.max(32,h*h/b.scrollHeight)
      return thumb/2+(h-thumb)*b.scrollTop/(b.scrollHeight-h)
    })
    await p.mouse.move(x,r.y+center)
    await p.mouse.down()
    await p.mouse.move(x,r.y+r.height-1,{steps:6})
    await p.mouse.up()
    await frames(p)
    await f.update('拖回底部后跟随')
    assert.ok(Math.abs(await gap(p))<=2)
    await wheel(p,-90)
    assert.equal(await canvas(),before)
    await p.mouse.move(80,r.y+r.height/2)
    await p.mouse.wheel(0,90)
    await p.waitForFunction(before=>document.querySelector('#canvas-plane').style.transform!==before,before)
  })
  await t.test('history arriving just before wheel waits for motion but keeps updating during a long gesture',async t=>{
    const f=await fixture(t,browser),{p}=f
    const box=p.locator(pane)
    const start=await box.evaluate(b=>b.scrollTop)
    await p.clock.install()
    await p.clock.pauseAt(new Date(Date.now()+1000))
    f.node.liveState='working'
    const receive=async text=>{
      await f.notify(text)
      await p.waitForFunction(text=>document.querySelector('#ins-messages').history?.entries.at(-1)?.text===text,text)
    }
    const seen=text=>box.evaluate((b,text)=>b.textContent.includes(text),text)
    // WebKit can resolve readChat before delivering the native wheel event.
    await receive('先到达的更新')
    assert.equal(await seen('先到达的更新'),false)
    const tick=async()=>{
      await box.evaluate(b=>b.dispatchEvent(new WheelEvent('wheel',{deltaY:-80,bubbles:true})))
      await p.clock.runFor(60)
    }
    await tick()
    assert.equal(await seen('先到达的更新'),false)
    await box.evaluate(b=>{b.scrollTop-=80})
    await receive('忙碌中的最新更新')
    for (let i=0;i<8;i++) await tick()
    assert.equal(await seen('忙碌中的最新更新'),true)
    assert.ok(Math.abs(await box.evaluate(b=>b.scrollTop)-start+80)<=2)
    await receive('旧会话待刷新')
    f.node.orcaSessionId='other'
    f.entries.length=0
    await receive('切换后的内容')
    assert.equal(await seen('切换后的内容'),true)
    await p.clock.runFor(600)
    assert.equal(await seen('旧会话待刷新'),false)
    assert.equal(await seen('切换后的内容'),true)
  })
  await t.test('upward wheel wins a simultaneous refresh and streamed text stays below',async t=>{
    const f=await fixture(t,browser,260),{p}=f
    const box=p.locator(pane),r=await box.boundingBox()
    await p.mouse.move(r.x+r.width/2,r.y+r.height/2)
    f.node.liveState='working'
    for (let i=0;i<4;i++) {
      const before=await box.evaluate(b=>b.scrollTop)
      await p.mouse.wheel(0,-81)
      await f.update('滚动中追加 '+i)
      const moved=before-await box.evaluate(b=>b.scrollTop)
      assert.ok(Math.abs(moved-81)<=2,'wheel moved '+moved+'px')
    }
    const anchor=await position(p)
    f.entries.at(-1).text+='\n\n连续流式输出。'.repeat(32)
    await f.update('流式更新完成')
    assert.ok(Math.abs((await position(p,anchor.text)).y-anchor.y)<=2)
  })
  await t.test('late preview above the reader preserves the visible text',async t=>{
    const f=await fixture(t,browser),{p}=f
    f.entries[0].images=[{path:'/demo/history.png'}]
    await f.update('等待预览')
    await wheel(p,-1100)
    const anchor=await position(p)
    const thumb=p.locator(pane+' [data-preview]')
    const height=(await thumb.boundingBox()).height
    f.decode()
    await thumb.locator('img').waitFor({state:'attached'})
    await frames(p)
    assert.notEqual((await thumb.boundingBox()).height,height)
    assert.ok(Math.abs((await position(p,anchor.text)).y-anchor.y)<=2)
  })
  await t.test('small upward gesture inside the old 90px threshold stops following',async t=>{
    const f=await fixture(t,browser)
    await wheel(f.p,-56)
    const distance=await gap(f.p)
    assert.ok(distance>10 && distance<90)
    await stable(t,f,3)
  })
  await t.test('session pause and recovery keep the visible paragraph in place',async t=>{
    const f=await fixture(t,browser)
    await wheel(f.p,-900)
    const anchor=await position(f.p)
    for (const blocked of [true,false]) {
      Object.assign(f.node,{sessionBlocked:blocked,sessionBlockReason:blocked?'会话被占用':'',queuePaused:blocked})
      await f.update(blocked?'暂停派发':'恢复派发')
      assert.equal(await f.p.locator('.session-pause').isVisible(),blocked)
      const after=await position(f.p,anchor.text)
      assert.ok(after.visible && Math.abs(after.y-anchor.y)<=2)
    }
  })
  await t.test('middle stays still during updates, returning to bottom resumes following',async t=>{
    const f=await fixture(t,browser)
    await wheel(f.p,-Math.round(await f.p.locator(pane).evaluate(b=>(b.scrollHeight-b.clientHeight)/2)))
    await stable(t,f,5)
    await wheel(f.p,10000)
    await f.update('回到底部后的新消息')
    assert.ok(Math.abs(await gap(f.p))<=2)
    assert.ok((await position(f.p,'回到底部后的新消息')).visible)
  })
  await t.test('history reflow above the visible paragraph keeps that paragraph anchored',async t=>{
    const f=await fixture(t,browser)
    await wheel(f.p,-1100)
    const anchor=await position(f.p)
    assert.ok(anchor?.visible)
    f.entries[1].text+='\n\n补充资料。\n\n已核实步行时间。'
    await f.update('更早的记录已补全')
    await f.p.locator(pane+' .msg-body').filter({hasText:'已核实步行时间'}).waitFor({state:'attached'})
    const after=await position(f.p,anchor.text)
    t.diagnostic('reflow text shift='+Math.round(after.y-anchor.y)+'px')
    assert.ok(after.visible && Math.abs(after.y-anchor.y)<=2)
  })
})
