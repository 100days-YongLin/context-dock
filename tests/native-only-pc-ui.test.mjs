import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {addWorkspacePage} from '../mindflow-hub/labels.mjs'
import {launchChromium} from '../scripts/check-mindflow-dialogs.mjs'

const html=readFileSync(new URL('../mindflow-hub/public/index.html',import.meta.url),'utf8')
const sid='12345678-1234-8abc-8abc-123456789012'
test('native Hub PC composer and creation',{skip:process.env.MINDFLOW_DIALOG_TESTS!=='1'},async t=>{
  const browser=await launchChromium()
  t.after(()=>browser.close())
  async function sendAndWait(p,name) {
    // The request event can precede the fixture's calls.push. Wait for its reply.
    const [response]=await Promise.all([
      p.waitForResponse(r=>r.url().endsWith('/api/request') && r.request().postDataJSON()?.name===name),
      p.click('#ins-send-btn')
    ])
    assert.equal((await response.json()).ok,true)
  }
  async function fixture(t,fields={},offline=false,problem) {
    const ctx=await browser.newContext({serviceWorkers:'block',viewport:{width:1440,height:920}})
    t.after(()=>ctx.close())
    const hosts=['mini','notebook','archive'].map(id=>({id,label:id,online:id!=='archive' && !(offline && id==='notebook'),
      directEngines:{codex:true},directStatus:{codex:'ready'},orcaAvailable:false}))
    const snap={nativeOnly:true,defaultWorker:'notebook',hubMode:'standalone',pages:[],plans:[],orcaSessions:[],
      shelf:[],catalog:{hosts,models:[],projects:[]}}
    let seq=0
    addWorkspacePage(snap,{}, {uid:k=>k+(++seq),title:'示例',host:'mini'})
    const n=snap.pages[0].nodes[0]
    Object.assign(n,{runtime:'orca',agent:'antigravity',model:'archived',orcaSessionId:'old',host:'archive',
      sessionHost:'archive',executionPending:true,executionWorkerId:'notebook',liveState:'offline',
      launchOptions:{modelMissing:true,needsProject:true},...fields})
    const calls=[],errors=[]
    await ctx.route('**/*',async route=>{
      const r=route.request()
      if (r.url()==='http://localhost:31234/') return route.fulfill({contentType:'text/html',body:html})
      if (!r.url().endsWith('/api/request')) return route.abort()
      const {name,input}=r.postDataJSON()
      const reply=output=>route.fulfill({json:{ok:true,output}})
      if (name==='mindflow.getSnapshot' || input.op==='selectNode') return reply(snap)
      if (name==='mindflow.readChat') return reply({state:'done',entries:[{ordinal:1,role:'assistant',text:'离线记录'}]})
      calls.push({name,...input})
      if (name==='mindflow.executionCatalog') return reply({workers:problem==='denied'?[]:[{workerId:'mini',online:true,ready:true}],effective:{workerId:'notebook'}})
      if (name==='mindflow.configureExecution') {
        if (problem==='lost') return route.abort()
        n.executionWorkerId=input.workerId
        return reply({effective:{workerId:n.executionWorkerId}})
      }
      if (input.op==='addNode') snap.pages[0].nodes.push({...input,id:input.nodeId,inputs:[],outputs:[],orcaSessionId:'',liveState:'idle'})
      if (name==='mindflow.runNode') {
        const task=snap.pages[0].nodes.find(v=>v.id===input.nodeId)
        Object.assign(task,{runtime:'direct',agent:'codex',model:'default',orcaSessionId:sid,sessionHost:'mini',
          host:'mini',liveState:'working',executionPending:false,launchOptions:{}})
      }
      if (name==='mindflow.queue') {
        n.messageQueue=[{id:input.itemId,text:input.text}]
        return reply({snapshot:snap})
      }
      return reply(snap)
    })
    const p=await ctx.newPage()
    p.setDefaultTimeout(3000)
    p.on('pageerror',e=>errors.push(e.message))
    t.after(()=>assert.deepEqual(errors,[]))
    await p.goto('http://localhost:31234/')
    await p.waitForSelector('.wf-node .task-row')
    return {p,calls}
  }
  await t.test('new task uses configured worker ahead of project and online order',async t=>{
    const {p,calls}=await fixture(t)
    await p.click('.zoom-btn[data-action=add-root-task]')
    assert.equal(await p.inputValue('#task-host'),'notebook')
    assert.ok(await p.isDisabled('#task-engines [value=orca]'))
    await p.fill('#task-text','新指令')
    await p.click('#run-task')
    await p.waitForSelector('#ins-messages article.assistant')
    assert.deepEqual(calls.map(c=>c.op || c.name),['addNode','mindflow.runNode'])
    assert.equal(calls[0].host,'notebook')
    assert.ok(calls.every(c=>c.runtime==='direct'))
  })
  await t.test('explicit Mini selection, first send bound to original SID, then queue',async t=>{
    const {p,calls}=await fixture(t)
    await p.click('.wf-node .task-row')
    await p.fill('#ins-input','继续处理')
    await p.click('#ins-meta [data-action=open-host-popover]')
    await p.click('[data-action=pick-node-host][data-host-id=mini]')
    await p.locator('#ins-meta [data-action=open-host-popover]').filter({hasText:'mini'}).waitFor()
    assert.equal(await p.inputValue('#ins-input'),'继续处理')
    assert.deepEqual(calls.map(c=>c.name),['mindflow.executionCatalog','mindflow.configureExecution'])
    assert.equal(calls[1].workerId,'mini')
    assert.equal(calls[1].includeChildren,false)
    await sendAndWait(p,'mindflow.runNode')
    await p.fill('#ins-input','下一条')
    await p.waitForSelector('#ins-send-btn[aria-label="加入待发队列"]')
    await sendAndWait(p,'mindflow.queue')
    assert.deepEqual(calls.slice(2).map(c=>c.name),['mindflow.runNode','mindflow.queue'])
    assert.deepEqual([calls[2].runtime,calls[2].expectedSessionId,calls[2].promptOverride,calls[2].steer],
      ['direct','old','继续处理',false])
    assert.equal(calls[3].op,'enqueue')
  })
  await t.test('automatic Hub projection sends only a new ordinary message to the original SID',async t=>{
    const {p,calls}=await fixture(t)
    await p.click('.wf-node .task-row')
    await p.getByText('离线记录',{exact:true}).first().waitFor()
    await p.fill('#ins-input','/status')
    await p.press('#ins-input','Enter')
    assert.equal(await p.inputValue('#ins-input'),'/status')
    assert.deepEqual(calls,[])
    await p.fill('#ins-input','新问题')
    await sendAndWait(p,'mindflow.runNode')
    assert.deepEqual(calls.map(c=>[c.name,c.runtime,c.expectedSessionId,c.promptOverride]),[
      ['mindflow.runNode','direct','old','新问题']])
  })
  for (const problem of ['denied','lost']) await t.test('selection '+problem+' keeps draft without dispatch',async t=>{
    const {p,calls}=await fixture(t,{},false,problem)
    await p.click('.wf-node .task-row')
    await p.fill('#ins-input','草稿')
    await p.click('#ins-meta [data-action=open-host-popover]')
    const response=p.waitForEvent(problem==='lost'?'requestfailed':'response',r=>
      r.url().endsWith('/api/request') && (r.request?.() || r).postDataJSON().name===
        (problem==='lost'?'mindflow.configureExecution':'mindflow.executionCatalog'))
    await p.click('[data-action=pick-node-host][data-host-id=mini]')
    await response
    await p.getByText(/Failed to fetch|请求失败|网络异常|目标设备未获当前项目授权/).first().waitFor()
    await p.press('#ins-input','Enter')
    assert.equal(await p.inputValue('#ins-input'),'草稿')
    assert.deepEqual(calls.map(c=>c.name),problem==='lost'?['mindflow.executionCatalog','mindflow.configureExecution']:['mindflow.executionCatalog'])
  })
  for (const fields of [{executionPending:false},{executionUnconfirmed:true},{hasPendingQuestion:true},{messageQueue:[{id:'saved',text:'旧消息'}]}])
    await t.test('no replay '+Object.keys(fields)[0],async t=>{
      const {p,calls}=await fixture(t,fields)
      await p.click('.wf-node .task-row')
      await p.fill('#ins-input','留存')
      await p.press('#ins-input','Enter')
      assert.ok(await p.isDisabled('#ins-send-btn'))
      assert.equal(await p.inputValue('#ins-input'),'留存')
      assert.deepEqual(calls,[])
    })
  await t.test('offline default is not silently replaced',async t=>{
    const {p,calls}=await fixture(t,{},true)
    await p.click('.zoom-btn[data-action=add-root-task]')
    assert.equal(await p.inputValue('#task-host'),'notebook')
    await p.fill('#task-text','新指令')
    assert.ok(await p.isDisabled('#run-task'))
    await p.selectOption('#task-host','mini')
    assert.ok(await p.isEnabled('#run-task'))
    assert.deepEqual(calls,[])
  })
})
