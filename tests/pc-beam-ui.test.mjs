import test from 'node:test'
import assert from 'node:assert/strict'
import {existsSync,readFileSync} from 'node:fs'
import {createRequire} from 'node:module'
import {join} from 'node:path'
import {launchChromium,sampleSnapshot} from '../scripts/check-mindflow-dialogs.mjs'

const html=readFileSync(new URL('../mindflow-hub/public/index.html',import.meta.url),'utf8')
const origin='https://mindflow.invalid'
const card='#wf-node-source0'
const pane='#ins-messages'
const shots=process.env.MINDFLOW_BEAM_SHOTS
const draft='待核对第二段路线'
const reading='第 36 段 · 核对站台位置'

async function fixture(t,browser,canvasOnly=false) {
  const context=await browser.newContext({serviceWorkers:'block',viewport:{width:1512,height:940},reducedMotion:'no-preference'})
  const p=await context.newPage()
  const snap=sampleSnapshot(),page=snap.pages[0],errors=[],reads=[]
  snap.pages=[page]
  page.nodes=page.nodes.slice(0,2)
  page.runningCount=0
  for (const [i,node] of page.nodes.entries()) Object.assign(node,{
    parentId:null,title:i?'路线校对':'站台调研',agent:'codex',model:'default',runtime:'direct',note:'',prompt:'',
    sessionHost:'local',liveState:'done',orcaSessionId:(i?'22222222':'11111111')+'-1111-8111-8111-111111111111'
  })
  const [task]=page.nodes
  Object.assign(snap.catalog.hosts[0],{label:'示例工作站',directEngines:{codex:true},directStatus:{codex:'ready'},directModels:{codex:[]}})
  const entries=Array.from({length:54},(_,i)=>({ordinal:i+1,role:i%2?'assistant':'user',text:'第 '+(i+1)+' 段 · 核对站台位置'}))
  const start=Date.now()
  t.after(async()=>{
    await context.close()
    t.diagnostic(reads.join(' '))
    assert.deepEqual(errors,[])
  })
  p.on('pageerror',err=>errors.push(err.message))
  // The stream reports connected but never pushes changes. No focus, pointer
  // or keyboard event is dispatched after the reading position is established.
  await p.addInitScript(()=>{
    window.EventSource=class extends EventTarget {
      constructor(){super();setTimeout(()=>this.onopen?.(new Event('open')),0)}
      close(){}
    }
  })
  await context.route('**/*',route=>{
    const request=route.request()
    if(request.url()===origin+'/')return route.fulfill({contentType:'text/html',body:html})
    if(request.url()!==origin+'/api/request')return route.abort()
    const {name,input}=request.postDataJSON()
    const reply=output=>route.fulfill({json:{ok:true,output}})
    if(name==='mindflow.mutate' && input.op==='selectNode')return reply(snap)
    reads.push(name.slice(9)+'@'+(Date.now()-start))
    if(name==='mindflow.getSnapshot')return reply(snap)
    if(name==='mindflow.readChat' && input.nodeId===task.id && input.expectedSessionId===task.orcaSessionId)
      return reply({state:task.liveState,entries,epoch:'demo',orcaSessionId:task.orcaSessionId})
    errors.push(name)
    return route.abort()
  })
  p.setDefaultTimeout(6500)
  await p.goto(origin)
  function change(state,text){
    entries.push({ordinal:entries.length+1,role:'assistant',text})
    task.lastAssistantMessage=text
    for(const n of page.nodes)n.liveState=state
    snap.totalRunning=page.runningCount=state==='working'?2:0
    return Date.now()
  }
  await p.locator(card+' .status.done').waitFor()
  if(canvasOnly)return {p,change,reads}
  await p.click(card+' .task-row')
  await p.locator(pane+' .msg-body').filter({hasText:reading}).waitFor()
  await p.fill('#ins-input',draft)
  const line=p.locator(pane+' .msg-body').filter({hasText:reading})
  await line.evaluate(el=>{
    el.scrollIntoView({block:'center'})
    const range=document.createRange()
    range.selectNodeContents(el)
    getSelection().removeAllRanges()
    getSelection().addRange(range)
  })
  await p.evaluate(()=>Promise.all(document.getAnimations().filter(a=>a.playState==='running' && a.effect.getTiming().iterations===1).map(a=>a.finished.catch(()=>{}))))
  const y=async()=>line.evaluate(el=>el.getBoundingClientRect().top)
  const initial=await y()
  assert.ok(await p.locator(pane).evaluate(b=>b.scrollHeight-b.clientHeight-b.scrollTop>300))
  async function checkReading(){
    assert.equal(await p.inputValue('#ins-input'),draft)
    assert.equal(await p.evaluate(()=>getSelection().toString().trim()),reading)
    const shift=(await y())-initial
    t.diagnostic('reading shift='+shift+'px')
    assert.ok(Math.abs(shift)<=2)
  }
  return {p,change,checkReading}
}

async function measure(t,browser,engine){
  const {p,change,checkReading}=await fixture(t,browser)
  const shot=state=>shots && p.screenshot({path:join(shots,engine+'-'+state+'.png')})
  // WebKit can expose a static computed transform on composited pseudo-elements.
  // Sample only the top and bottom borders, excluding the rotating status dot.
  async function border(){
    const {x,y,width,height}=await p.locator(card).boundingBox()
    const strip=async top=>{
      const png=await p.screenshot({clip:{x:x+18,y:top,width:width-36,height:3}})
      // Compare RGB values, not PNG metadata or the frame timestamp.
      return p.evaluate(async encoded=>{
        const bytes=Uint8Array.from(atob(encoded),ch=>ch.charCodeAt(0))
        const img=await createImageBitmap(new Blob([bytes],{type:'image/png'}))
        const canvas=document.createElement('canvas')
        canvas.width=img.width
        canvas.height=img.height
        const ctx=canvas.getContext('2d')
        ctx.drawImage(img,0,0)
        img.close()
        return Array.from(ctx.getImageData(0,0,canvas.width,canvas.height).data)
      },png.toString('base64'))
    }
    return [...await strip(y),...await strip(y+height-3)]
  }
  async function motion(){
    await p.waitForTimeout(250) // Let the 160ms border color transition settle.
    const before=await border()
    await p.waitForTimeout(370)
    const after=await border()
    assert.equal(after.length,before.length)
    return after.filter((v,i)=>Math.abs(v-before[i])>5).length
  }
  const text=label=>p.locator(pane+' .msg-body').filter({hasText:label})
  const running=async(state,timeout)=>{
    await Promise.all([card+' .status.','#wf-node-source1 .status.','#inspector .ins-state-badge.']
      .map(selector=>p.locator(selector+state).waitFor({timeout})))
    assert.equal(await p.locator('.wf-node .beam-clip').count(),state==='working'?2:0)
  }
  await running('done',6500)
  const start=change('working','开始核对路线')
  // Record slow baselines before applying the same 6.5s bound as running refresh.
  await running('working',22000)
  await text('开始核对路线').waitFor()
  await p.locator(pane+' .chat-progress').waitFor()
  const startMs=Date.now()-start
  t.diagnostic('idle to running='+startMs+'ms')
  await checkReading()
  await shot('running')
  const moving=await motion()
  await shot('running-next')
  t.diagnostic('running border changed channels='+moving)
  const progress=change('working','站台信息已核对')
  await text('站台信息已核对').waitFor()
  t.diagnostic('progress='+(Date.now()-progress)+'ms')
  await checkReading()
  await shot('progress')
  const stop=change('done','路线核对完成')
  await running('done',6500)
  await text('路线核对完成').waitFor()
  await p.locator(pane+' .chat-progress').waitFor({state:'detached'})
  t.diagnostic('stop='+(Date.now()-stop)+'ms')
  await checkReading()
  await shot('done')
  assert.equal(await motion(),0,'finished border still moving')
  assert.ok(moving>10,'running border did not move')
  assert.ok(startMs<=6500,'start took '+startMs+'ms')
}

test('PC beam follows work while reading',{skip:process.env.MINDFLOW_DIALOG_TESTS!=='1',concurrency:true},async t=>{
  await Promise.all(['chromium','webkit'].map(engine=>t.test(engine,async t=>{
    let browser
    if(engine==='webkit'){
      const require=createRequire(import.meta.url)
      let webkit
      try { ({webkit}=require('playwright')) } catch(err){
        if(err.code==='MODULE_NOT_FOUND')return t.skip('Set NODE_PATH to Playwright for WebKit')
        throw err
      }
      if(!existsSync(webkit.executablePath()))return t.skip('Playwright WebKit not installed')
      browser=await webkit.launch()
    }else browser=await launchChromium()
    t.after(()=>browser.close())
    await t.test('no input with chat closed',async t=>{
      const {p,change,reads}=await fixture(t,browser,true)
      const start=change('working','开始调研')
      await p.locator(card+' .beam-clip').waitFor({timeout:22000})
      const startMs=Date.now()-start
      const stop=change('done','本轮完成')
      await p.locator(card+' .status.done').waitFor()
      const stopMs=Date.now()-stop
      t.diagnostic('canvas start='+startMs+'ms stop='+stopMs+'ms')
      assert.equal(await p.locator('.beam-clip').count(),0)
      assert.ok(!reads.some(c=>c.startsWith('readChat')))
      assert.ok(startMs<=6500 && stopMs<=6500)
    })
    await t.test('no input while reading selected history',t=>measure(t,browser,engine))
  })))
})
