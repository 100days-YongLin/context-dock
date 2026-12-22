import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {setTimeout as delay} from 'node:timers/promises'
import {launchChromium,sampleSnapshot} from '../scripts/check-mindflow-dialogs.mjs'

const html=readFileSync(new URL('../mindflow-hub/public/index.html',import.meta.url),'utf8')
const origin='http://127.0.0.1:31234'
const sid='11111111-1111-8111-8111-111111111111'

// A connected but silent event stream leaves progress entirely to polling.
// Serve every byte in memory. The second card can only change via getSnapshot.
async function fixture(t,browser,stale=false){
  const context=await browser.newContext({serviceWorkers:'block',viewport:{width:1440,height:920}})
  t.after(()=>context.close())
  const p=await context.newPage()
  p.setDefaultTimeout(6500)
  const snap=sampleSnapshot(),page=snap.pages[0]
  snap.pages=[page]
  page.nodes=page.nodes.slice(0,2)
  const [task,other]=page.nodes
  for(const n of page.nodes)Object.assign(n,{parentId:null,agent:'codex',runtime:'direct',model:'default',
    sessionHost:'local',liveState:'working',title:n===task?'访谈汇总':'独立校对',
    orcaSessionId:n===task?sid:'22222222-2222-8222-8222-222222222222'})
  Object.assign(snap.catalog.hosts[0],{directEngines:{codex:true},directStatus:{codex:'ready'},directModels:{codex:[]}})
  snap.totalRunning=stale?0:2
  page.runningCount=2
  let body='初始记录'
  const errors=[],calls=[],pending=new Set(),holds=new Map()
  function hold(name){
    let signal,release
    const started=new Promise(resolve=>{signal=resolve})
    const wait=new Promise(resolve=>{release=resolve})
    holds.set(name,{signal,wait})
    return {started,release}
  }
  p.on('pageerror',e=>errors.push(e.message))
  await p.addInitScript(()=>{
    window.EventSource=class extends EventTarget {
      constructor(){
        super()
        window.stream=this
        setTimeout(()=>this.onopen?.(new Event('open')),0)
      }
      close(){}
    }
  })
  await context.route('**/*',async route=>{
    const req=route.request()
    if(req.url()===origin+'/')return route.fulfill({contentType:'text/html',body:html})
    if(req.url()!==origin+'/api/request')return route.abort()
    const {name,input}=req.postDataJSON()
    const reply=output=>route.fulfill({json:{ok:true,output}})
    if(name==='mindflow.client')return reply({agents:[],bindings:[]})
    if(name==='mindflow.getAccessMode')return reply({mode:'default'})
    if(name==='mindflow.mutate' && input.op==='selectNode')return reply(snap)
    const chat=name==='mindflow.readChat'
    if(!chat && name!=='mindflow.getSnapshot'){
      errors.push(name)
      return route.abort()
    }
    if(chat && (input.pageId!==page.id || input.nodeId!==task.id || input.expectedSessionId!==sid))
      errors.push('wrong chat binding')
    if(pending.has(name))errors.push('overlapping '+name)
    pending.add(name)
    calls.push({name,at:Date.now()})
    const output=chat?{orcaSessionId:sid,state:task.liveState,entries:[{ordinal:1,role:'assistant',text:body}]}:
      structuredClone(snap)
    try{
      const hold=holds.get(name)
      if(hold){
        hold.signal()
        await hold.wait
      }
      await delay(90)
      await reply(output)
    }finally{pending.delete(name)}
  })
  await p.goto(origin)
  await p.locator('#wf-node-source0 .task-row').click()
  await p.locator('#ins-messages').getByText(body,{exact:true}).waitFor()
  await p.waitForFunction(()=>window.stream && document.querySelector('#wf-node-source1 .status.working'))
  const start=Date.now()
  calls.length=0
  t.after(()=>{
    t.diagnostic(calls.map(c=>c.name.slice(9)+'@'+(c.at-start)+'ms').join(', '))
    assert.deepEqual(errors,[])
  })
  function advance(text,done=false){
    body=text
    other.liveState='done'
    task.liveState=done?'done':'working'
    page.runningCount=done?0:1
    snap.totalRunning=stale?0:page.runningCount
  }
  async function visible(text,done=false,timeout=6500){
    await Promise.all([
      p.locator('#wf-node-source1 .status.done').waitFor({timeout}),
      p.locator('#wf-node-source0 .status.'+(done?'done':'working')).waitFor({timeout}),
      p.locator('#ins-messages').getByText(text,{exact:true}).waitFor({timeout})
    ])
    t.diagnostic(text+' visible at '+(Date.now()-start)+'ms')
  }
  return {p,calls,advance,visible,hold,snap}
}

test('PC running task refresh',{skip:process.env.MINDFLOW_DIALOG_TESTS!=='1',concurrency:true},async t=>{
  const browser=await launchChromium()
  t.after(()=>browser.close())
  await Promise.all([
    ...[false,true].map(stale=>t.test('no input with silent SSE, '+(stale?'stale':'current')+' running count',async t=>{
      const f=await fixture(t,browser,stale)
      f.advance('第二阶段')
      await f.visible('第二阶段')
      f.advance('校对已完成',true)
      await f.visible('校对已完成',true)
    })),
    ...['mindflow.readChat','mindflow.getSnapshot'].map(blocked=>t.test('slow '+blocked+' leaves the other poll active',{timeout:22000},async t=>{
      const f=await fixture(t,browser)
      const {started,release}=f.hold(blocked)
      try{
        // Advance only once the stalled response has captured the old state.
        await started
        await delay(180)
        f.advance('独立轮询')
        if(blocked==='mindflow.readChat')
          await f.p.locator('#wf-node-source1 .status.done').waitFor()
        else
          await f.p.locator('#ins-messages').getByText('独立轮询',{exact:true}).waitFor()
        assert.equal(f.calls.filter(c=>c.name===blocked).length,1)
        assert.ok(f.calls.some(c=>c.name!==blocked))
      }finally{release()}
      await f.visible('独立轮询')
    })),
    t.test('visible unfocused window updates without pointer or keyboard input',async t=>{
      const f=await fixture(t,browser)
      await f.p.evaluate(()=>{
        Object.defineProperty(document,'hasFocus',{value:()=>false})
        window.dispatchEvent(new Event('blur'))
      })
      f.advance('失焦时更新')
      await f.visible('失焦时更新')
    }),
    ...[false,true].map(done=>t.test('focus without visibilitychange catches up once, '+(done?'terminal':'running'),async t=>{
      const f=await fixture(t,browser)
      await f.p.evaluate(()=>window.dispatchEvent(new Event('blur')))
      f.advance('恢复焦点后的正文',done)
      await f.p.evaluate(()=>window.dispatchEvent(new Event('focus')))
      await f.visible('恢复焦点后的正文',done,2000)
      await delay(350)
      assert.deepEqual(f.calls.map(c=>c.name).sort(),['mindflow.getSnapshot','mindflow.readChat'])
    })),
    t.test('simultaneous resume signals coalesce during a slow snapshot',async t=>{
      const f=await fixture(t,browser)
      await f.p.evaluate(()=>{
        Object.defineProperty(document,'hidden',{configurable:true,value:true})
        document.dispatchEvent(new Event('visibilitychange'))
      })
      f.advance('恢复可见后的正文')
      await f.p.evaluate(snap=>window.stream.dispatchEvent(new MessageEvent('mindflow.changed',{data:JSON.stringify(snap)})),f.snap)
      assert.equal(f.calls.length,0)
      await f.p.evaluate(()=>{
        delete document.hidden
        for(let i=0;i<3;i++){
          document.dispatchEvent(new Event('visibilitychange'))
          window.dispatchEvent(new Event('pageshow'))
          window.dispatchEvent(new Event('focus'))
          window.dispatchEvent(new Event('online'))
        }
      })
      await f.visible('恢复可见后的正文',false,2000)
      await delay(350)
      assert.deepEqual(f.calls.map(c=>c.name).sort(),['mindflow.getSnapshot','mindflow.readChat'])
    })
  ])
})
