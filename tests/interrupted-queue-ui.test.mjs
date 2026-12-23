import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {createRequire} from 'node:module'
import {launchChromium,sampleSnapshot} from '../scripts/check-mindflow-dialogs.mjs'

const sid='11111111-1111-8111-8111-111111111111'
const selector='#compose-queue [data-action="resume-message-queue"]'
const html=readFileSync(new URL('../context-dock-plugin/src/editor.html',import.meta.url),'utf8')
const item={id:'q_sample',text:'请检查新图',expectedHost:'local',expectedSessionId:sid,
  imageMeta:[{name:'a.png'},{name:'b.png'}],fileMeta:[]}

async function fixture(t,browser,width,patch={}) {
  const snap=sampleSnapshot(),page=snap.pages[0],node=page.nodes[0]
  snap.pages=[page]
  Object.assign(snap.catalog.hosts[0],{id:'local',online:true,directEngines:{codex:true}})
  page.nodes=[node]
  Object.assign(node,{title:'核对路线',model:'default',host:'local',runtime:'direct',agent:'codex',sessionHost:'local',orcaSessionId:sid,
    liveState:'interrupted',queuePaused:true,queueRevision:9,messageQueue:[item],...patch})
  const p=await browser.newPage({serviceWorkers:'block',viewport:{width,height:width===375?667:850}})
  p.setDefaultTimeout(4500)
  const writes=[],errors=[],gate=Promise.withResolvers()
  p.on('pageerror',e=>errors.push(e.message))
  t.after(async()=>{gate.resolve();await p.close();assert.deepEqual(errors,[])})
  await p.route('**/*',async route=>{
    const req=route.request()
    if (req.url()==='https://mindflow.invalid/') return route.fulfill({contentType:'text/html',body:html})
    if (!req.url().endsWith('/api/request')) return route.abort()
    const {name,input}=req.postDataJSON()
    const reply=output=>route.fulfill({json:{ok:true,output}})
    if (name==='mindflow.getSnapshot' || name==='mindflow.mutate' && input.op==='selectNode') return reply(snap)
    if (name==='mindflow.readChat') return reply({state:'interrupted',orcaSessionId:sid,
      entries:[{role:'user',text:'核对路线',ordinal:1},{kind:'error',text:'直连任务已停止',ordinal:2}]})
    writes.push({name,input})
    if(name!=='mindflow.queue' || input.op!=='resume') return route.abort()
    if (await gate.promise) return reply({snapshot:snap})
    node.queuePaused=false
    node.queueRevision++
    return reply({snapshot:snap})
  })
  await p.goto('https://mindflow.invalid/')
  await p.click(node.messageQueue.length?'.queue-bubble':'#wf-node-source0 .task-row')
  await p.locator('#ins-messages .sys-note-pill').filter({hasText:'已停止'}).waitFor()
  return {p,writes,gate,node,page}
}

for (const engine of ['chromium','webkit']) test(engine+' stopped turn and later queued pictures',{
  skip:process.env.MINDFLOW_DIALOG_TESTS!=='1' || engine==='webkit' && process.env.MF_TEST_WEBKIT!=='1'
},async t=>{
  const browser=engine==='chromium'?await launchChromium():await createRequire(import.meta.url)('playwright').webkit.launch()
  t.after(()=>browser.close())
  for (const width of [375,1360]) await t.test('explicit ordered resume at '+width,async t=>{
    const {p,writes,gate,page,node}=await fixture(t,browser,width)
    await p.fill('#ins-input','保留的草稿')
    const button=p.locator(selector)
    if(process.env.MF_STOP_SHOTS) await p.waitForTimeout(450)
    if(process.env.MF_STOP_SHOTS) await p.screenshot({path:process.env.MF_STOP_SHOTS+'-'+engine+'-'+width+'.png'})
    assert.match(await p.innerText('#ins-messages'),/上一轮已停止/)
    assert.doesNotMatch(await p.innerText('#ins-messages'),/当前轮已停止/)
    assert.match(await p.innerText('#compose-queue'),/等待发送.*按队列顺序/s)
    assert.match(await p.innerText('.queue-att-tag'),/2/)
    assert.equal(await button.innerText(),'继续发送')
    assert.deepEqual(writes,[])
    const box=await button.boundingBox()
    assert.ok(box.x>=0 && box.x+box.width<=width && box.y+box.height<=p.viewportSize().height)
    await button.click()
    await p.waitForFunction(s=>document.querySelector(s)?.disabled,selector)
    await button.evaluate(el=>el.click())
    gate.resolve()
    await button.waitFor({state:'hidden'})
    assert.deepEqual(writes,[{name:'mindflow.queue',input:{op:'resume',pageId:page.id,nodeId:node.id,expectedSessionId:sid,expectedQueueRevision:9}}])
    assert.equal(await p.inputValue('#ins-input'),'保留的草稿')
  })
  await t.test('snapshot adds a queue without changing the transcript or automatically sending',async t=>{
    const {p,node,writes}=await fixture(t,browser,375,{messageQueue:[]})
    assert.match(await p.innerText('#ins-messages'),/当前轮已停止/)
    node.messageQueue=[item]
    node.queueRevision++
    await p.evaluate(()=>window.dispatchEvent(new Event('online')))
    await p.locator(selector).waitFor()
    await p.locator('#ins-messages .sys-note-pill').filter({hasText:'上一轮已停止'}).waitFor()
    assert.deepEqual(writes,[])
  })
  await t.test('an unchanged resume receipt keeps the paused queue and draft',async t=>{
    const {p,writes,gate}=await fixture(t,browser,375)
    await p.fill('#ins-input','保留草稿')
    gate.resolve(true)
    await p.click(selector)
    await p.locator('#toast').filter({hasText:'恢复结果未确认'}).waitFor()
    assert.equal(await p.inputValue('#ins-input'),'保留草稿')
    assert.match(await p.innerText('.queue-att-tag'),/2/)
    assert.equal(writes.length,1)
  })
  for(const [name,patch] of Object.entries({unknown:{messageQueue:[item,{...item,id:'q_other',deliveryState:'unknown'}]},
    pending:{hasPendingQuestion:true},blocked:{sessionBlocked:true,sessionBlockReason:'结果未确认'}}))
    await t.test(name+' cannot resume directly',async t=>{
      const {p,writes}=await fixture(t,browser,375,patch)
      assert.equal(await p.getByRole('button',{name:'继续发送',exact:true,disabled:false}).count(),0)
      assert.deepEqual(writes,[])
    })
})
