import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {launchChromium,sampleSnapshot} from '../scripts/check-mindflow-dialogs.mjs'

const html=readFileSync(new URL('../mindflow-hub/public/index.html',import.meta.url),'utf8')
const origin='https://mindflow.invalid'
const frames=p=>p.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))))
const pane='#ins-messages'
const gap=p=>p.locator(pane).evaluate(el=>Math.round(el.scrollHeight-el.clientHeight-el.scrollTop))

async function fixture(t,browser) {
  const context=await browser.newContext({serviceWorkers:'block',viewport:{width:1440,height:900}})
  const errors=[]
  const receipt=Promise.withResolvers()
  t.after(async()=>{receipt.resolve();await context.close();assert.deepEqual(errors,[])})
  const snap=sampleSnapshot(),page=snap.pages[0],node=page.nodes[0]
  snap.pages=[page]
  page.nodes=[node]
  snap.tabLabels={}
  Object.assign(node,{title:'调研记录',orcaSessionId:'demo',sessionHost:'local',liveState:'done',prompt:'',note:''})
  const entries=Array.from({length:48},(_,i)=>({ordinal:i+1,role:i%2?'assistant':'user',text:'历史记录第 '+(i+1)+' 条，核对站点。'}))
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
    if (name==='mindflow.getSnapshot' || (name==='mindflow.mutate' && input.op==='selectNode')) return respond(snap)
    if (name==='mindflow.readChat') return respond({entries,state:node.liveState,epoch:'demo',orcaSessionId:'demo'})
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
  assert.ok(Math.abs(await gap(p))<=2,'initial history opens at bottom')
  const update=async text=>{
    append(text)
    await p.evaluate(s=>window.feed.dispatchEvent(new MessageEvent('mindflow.changed',{data:JSON.stringify(s)})),snap)
    await rendered(text)
  }
  return {p,node,entries,update,ack:async()=>{receipt.resolve();await rendered('已收到这一轮')}}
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

test('chat reading position in isolated Chromium',{
  skip:process.env.MINDFLOW_DIALOG_TESTS!=='1' && 'Set MINDFLOW_DIALOG_TESTS=1 for Chromium'
},async t=>{
  const browser=await launchChromium()
  t.after(()=>browser.close())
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
})
