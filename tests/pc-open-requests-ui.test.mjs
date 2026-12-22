import test from 'node:test'
import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import {existsSync,readFileSync} from 'node:fs'
import {launchChromium,sampleSnapshot} from '../scripts/check-mindflow-dialogs.mjs'

const html=readFileSync(new URL('../mindflow-hub/public/index.html',import.meta.url),'utf8')
const origin='http://localhost:31234'

async function fixture(t,browser,mode) {
  const context=await browser.newContext({serviceWorkers:'block'})
  const p=await context.newPage()
  p.setDefaultTimeout(4000)
  const snap=sampleSnapshot(),page=snap.pages[0]
  snap.pages=[page]
  page.nodes=page.nodes.slice(0,3)
  for(const n of page.nodes) Object.assign(n,{agent:'codex',runtime:'direct',model:'default',sessionHost:'local',
    orcaSessionId:'demo-'+n.id,liveState:'done',parentId:null})
  Object.assign(snap,{hubMode:'remote-bridged',hubConfig:{enabled:true,connected:true}})
  if(mode==='manual')page.nodes[0].liveState='waiting'
  const gate=Promise.withResolvers(),selection=Promise.withResolvers(),calls=[],errors=[]
  t.after(async()=>{gate.resolve();selection.resolve();await context.close();assert.deepEqual(errors,[])})
  p.on('pageerror',e=>errors.push(e.message))
  await p.addInitScript(mode=>{
    window.EventSource=class extends EventTarget { constructor(){super();window.feed=this} }
    if(mode!=='selection') localStorage.setItem('mindflow_client_nav_v1',JSON.stringify({
      pageId:'source',selectedNodeId:'source0',inspectorOpen:true}))
  },mode)
  const count=key=>calls.filter(c=>c===key).length
  await context.route('**/*',async route=>{
    const req=route.request()
    if(req.url()===origin+'/')return route.fulfill({contentType:'text/html',body:html})
    if(req.url()!==origin+'/api/request')return route.abort()
    const {name,input}=req.postDataJSON()
    const reply=output=>route.fulfill({json:{ok:true,output}})
    if(name==='mindflow.getSnapshot'){
      calls.push('snapshot')
      return reply(snap)
    }
    if(name==='mindflow.client' && input.op==='status'){
      calls.push('status')
      return reply({bindings:[],agents:[]})
    }
    if(name==='mindflow.mutate' && input.op==='selectNode' && input.pageId===page.id){
      calls.push('select-'+input.nodeId)
      if(input.nodeId==='source1')await selection.promise
      page.selectedNodeId=snap.selectedNodeId=input.nodeId
      return reply(snap)
    }
    if(name!=='mindflow.readChat'){errors.push(name);return route.abort()}
    const node=page.nodes.find(n=>n.id===input.nodeId)
    if(input.pageId!==page.id || input.expectedSessionId!==node.orcaSessionId)errors.push('binding')
    calls.push('chat')
    const index=count('chat')
    const data={state:node.liveState,orcaSessionId:node.orcaSessionId,
      entries:[{role:'assistant',ordinal:1,text:'记录 '+input.nodeId+' / '+index}]}
    if(mode!=='selection' && index===(mode==='manual'?2:1)){
      await gate.promise
      if(mode==='failure')return route.fulfill({status:503,json:{ok:false,error:'模拟失败'}})
    }
    return reply(data)
  })
  await p.goto(origin)
  await p.waitForFunction(()=>window.feed && document.querySelector('#wf-node-source0'))
  const click=(...ids)=>p.evaluate(ids=>ids.forEach(i=>document.querySelector('#wf-node-source'+i+' .task-row').click()),ids)
  const wait=async (key,n=1)=>{
    for(let i=0;i<100 && count(key)<n;i++)await p.waitForTimeout(20)
    assert.ok(count(key)>=n,key+' missing')
  }
  const visible=text=>p.locator('#ins-messages .msg-body').filter({hasText:text}).waitFor()
  return {p,page,gate,selection,click,calls,count,visible,wait}
}

for(const engine of ['chromium','webkit'])test('PC opening requests in '+engine,{
  skip:process.env.MINDFLOW_DIALOG_TESTS!=='1'
},async t=>{
  let browser
  if(engine==='webkit'){
    let webkit
    try { ({webkit}=createRequire(import.meta.url)('playwright')) }
    catch(e){if(e.code==='MODULE_NOT_FOUND')return t.skip('Playwright required');throw e}
    if(!existsSync(webkit.executablePath()))return t.skip('WebKit required')
    browser=await webkit.launch()
  } else browser=await launchChromium()
  t.after(()=>browser.close())
  await t.test('already selected, in flight and last click wins',async t=>{
    const {click,calls,wait,selection,visible,p,page}=await fixture(t,browser,'selection')
    await click(0,0)
    await visible('source0 / 1')
    await click(1)
    await wait('select-source1')
    await click(1,0,2,2)
    await visible('source2 / 4')
    assert.deepEqual(calls.filter(x=>x.startsWith('select')),['select-source1'])
    selection.resolve()
    await wait('select-source2')
    await p.waitForTimeout(120)
    assert.equal(page.selectedNodeId,'source2')
    assert.deepEqual(calls.filter(x=>x.startsWith('select')),['select-source1','select-source2'])
    assert.equal((await p.locator('#ins-messages .msg-body').textContent()).trim(),'记录 source2 / 4')
    t.diagnostic(calls.join(' '))
  })
  await t.test('manual verification during a focus read still refreshes',async t=>{
    const {p,wait,gate,count,visible,calls}=await fixture(t,browser,'manual')
    await visible('source0 / 1')
    await p.evaluate(()=>window.dispatchEvent(new Event('focus')))
    await wait('chat',2)
    await p.locator('#ins-messages [data-chat=verify]').click()
    assert.equal(count('chat'),2)
    gate.resolve()
    await visible('source0 / 3')
    assert.equal(count('chat'),3)
    t.diagnostic(calls.join(' '))
  })
  for(const mode of ['unchanged','changed','failure','online'])await t.test(mode+' during first read',async t=>{
    const {p,page,wait,gate,count,calls,visible}=await fixture(t,browser,mode)
    await wait('chat')
    if(mode==='changed')page.nodes[0].lastAssistantMessage='已更新'
    await p.evaluate(mode=>window.dispatchEvent(new Event(mode==='online'?'online':'focus')),mode)
    await wait('snapshot',2)
    await p.waitForTimeout(200)
    assert.equal(count('snapshot'),2)
    assert.equal(count('chat'),1)
    assert.equal(count('status'),0)
    gate.resolve()
    const expected=mode==='unchanged'?1:2
    await visible('source0 / '+expected)
    await wait('status')
    await p.waitForTimeout(150)
    assert.equal(count('chat'),expected)
    t.diagnostic(calls.join(' '))
  })
})
