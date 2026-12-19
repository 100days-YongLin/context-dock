import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {addWorkspacePage} from '../mindflow-hub/labels.mjs'
import {launchChromium} from '../scripts/check-mindflow-dialogs.mjs'

const html=readFileSync(new URL('../mindflow-hub/public/index.html',import.meta.url),'utf8')
const sid='12345678-1234-8abc-8abc-123456789012'
const cli={codex:true,antigravity:false}
const models=[{value:'codex::sample',label:'Codex · Sample',agent:'codex',model:'sample'}]

test('direct engine selection and isolated handoff', {skip:process.env.MINDFLOW_DIALOG_TESTS!=='1'},async t=>{
  const browser=await launchChromium()
  t.after(()=>browser.close())
  async function fixture(t,{width=1440,engines=cli,orca=false,session='',questionId,rejectFirst=false}={}) {
    const context=await browser.newContext({serviceWorkers:'block',viewport:{width,height:width===375?667:920}})
    t.after(()=>context.close())
    const host={id:'local',label:'演示设备',online:true,...(engines && {directEngines:engines})}
    const snap={pages:[],plans:[],hubMode:'local',orcaSessions:[],shelf:[],
      catalog:{projects:[],models:orca?models:[],hosts:[host,{...host,id:'offline',online:false,label:'备用设备'}]}}
    let index=0
    const seed=(title,workDir='')=>addWorkspacePage(snap,{workDir},{uid:key=>key+(++index),title,host:'local'})
    seed('默认工作区')
    const original=snap.pages[0].nodes[0]
    if (session) Object.assign(original,{orcaSessionId:session,agent:'codex',model:'sample',sessionHost:'local',liveState:'done',prompt:'不能重发的旧指令'})
    const pendingQuestion=questionId===undefined?null:{id:questionId,ordinal:7,questions:[{title:'是否允许？',options:[{label:'允许'}]}]}
    if (pendingQuestion) Object.assign(original,{liveState:'waiting',hasPendingQuestion:true,pendingQuestionKey:session+':7',pendingQuestion})
    const calls=[],errors=[]
    await context.route('**/*',route=>{
      const req=route.request()
      if (req.url()==='http://localhost:31234/') return route.fulfill({contentType:'text/html',body:html})
      if (!req.url().endsWith('/api/request')) return route.abort()
      const {name,input}=req.postDataJSON()
      const reply=output=>route.fulfill({json:{ok:true,output}})
      if (name==='mindflow.getSnapshot') return reply(snap)
      if (name==='mindflow.client') return reply({agents:models.map(m=>({...m,login:'signed-out'})),bindings:[]})
      if (name==='mindflow.readChat') return reply({state:original.liveState,pendingQuestion,entries:[{ordinal:1,role:'assistant',text:'历史可见'}]})
      if (input.op==='selectNode') return reply(snap)
      calls.push({name,...input})
      if (name==='mindflow.runNode' && rejectFirst) {
        rejectFirst=false
        return route.fulfill({json:{ok:false,error:'消息未发送，测试拒绝'}})
      }
      const page=snap.pages.find(p=>p.id===input.pageId)
      if (input.op==='addPage') seed(input.title,input.workDir)
      if (input.op==='addNode') page.nodes.push({...input,id:input.nodeId,inputs:[],outputs:[],orcaSessionId:'',liveState:'idle'})
      if (input.op==='updateNode') Object.assign(page.nodes.find(n=>n.id===input.nodeId),input)
      if (name==='mindflow.runNode') Object.assign(page.nodes.find(n=>n.id===input.nodeId),{orcaSessionId:sid,sessionHost:'local'})
      return reply(snap)
    })
    const p=await context.newPage()
    p.setDefaultTimeout(3500)
    p.on('pageerror',e=>errors.push(e.message))
    t.after(()=>assert.deepEqual(errors,[]))
    await p.goto('http://localhost:31234/')
    const shot=async name=>{
      if (process.env.MF_DIRECT_SHOTS) await p.screenshot({path:process.env.MF_DIRECT_SHOTS+'/'+name+'.png',animations:'disabled'})
    }
    return {p,calls,original,shot}
  }

  await t.test('no Orca models, narrow screen, no implicit login or launch',async t=>{
    const {p,calls,shot}=await fixture(t,{width:375})
    await p.click('#tip-next')
    assert.match(await p.innerText('#guide-agents'),/Codex CLI\s*已检测/)
    assert.doesNotMatch(await p.innerText('#guide-agents'),/已登录/)
    await shot('welcome')
    await p.click('#guide-workspace')
    await p.fill('#custom-ws-dir','/demo/project')
    await p.fill('#custom-ws-title','练习')
    await p.click('[data-action=create-custom-page]')
    await p.locator('#tip-next').filter({hasText:'新建任务'}).click()
    await p.click('#task-example')
    await p.check('#task-engines [value=antigravity]')
    assert.ok(await p.isDisabled('#run-task'))
    assert.match(await p.innerText('#task-login'),/未检测到/)
    await p.check('#task-engines [value=codex]')
    await p.selectOption('#task-host','offline')
    assert.ok(await p.isDisabled('#run-task'))
    assert.match(await p.innerText('#task-login'),/离线/)
    await p.selectOption('#task-host','local')
    assert.equal(await p.inputValue('#task-model'),'codex::default')
    assert.ok(await p.isEnabled('#run-task'))
    assert.equal(await p.locator('#modal-panel').evaluate(el=>el.scrollWidth<=el.clientWidth),true)
    await shot('narrow')
    await p.click('#save-task')
    await p.waitForSelector('#ins-input')
    assert.deepEqual(calls.map(c=>c.op),['addPage','addNode'])
    assert.deepEqual([calls[1].runtime,calls[1].agent,calls[1].model],['direct','codex','default'])
  })
  await t.test('Orca model remains selectable and its login does not affect direct',async t=>{
    const {p,calls,shot}=await fixture(t,{orca:true,engines:{...cli,antigravity:true}})
    await p.click('.zoom-btn[data-action=add-root-task]')
    await p.fill('#task-text','检查项目')
    await p.check('#task-engines [value=orca]')
    assert.equal(await p.inputValue('#task-model'),'codex::sample')
    await p.check('#task-engines [value=antigravity]')
    await shot('engines')
    await p.click('#run-task')
    await p.waitForSelector('#ins-messages article.assistant')
    assert.deepEqual(calls.map(c=>c.op || c.name),['addNode','mindflow.runNode'])
    assert.deepEqual([calls[0].runtime,calls[0].agent,calls[0].model],['direct','antigravity','default'])
    assert.ok(await p.isHidden('#ins-orca-btn'))
  })
  await t.test('old conversation opens and hands off to a new child without replay',async t=>{
    const {p,calls,original,shot}=await fixture(t,{session:'old-session'})
    const before=structuredClone(original)
    await p.click('.wf-node .task-row')
    await p.waitForSelector('#ins-messages article.assistant')
    await p.fill('#ins-input','原会话草稿')
    await p.click('[data-action=direct-handoff]')
    assert.equal(await p.inputValue('#task-text'),'')
    assert.equal(await p.locator('#task-engines [value=orca]').count(),0)
    await shot('handoff')
    await p.fill('#task-text','只执行新指令')
    await p.click('#run-task')
    await p.waitForSelector('#ins-orca-btn',{state:'hidden'})
    await p.waitForSelector('#ins-messages article.assistant')
    assert.deepEqual(calls.map(c=>c.op || c.name),['addNode','mindflow.runNode'])
    assert.equal(calls[0].parentId,original.id)
    assert.equal(calls[1].promptOverride,'只执行新指令')
    assert.equal(calls[1].requestId,calls[0].nodeId)
    assert.doesNotMatch(JSON.stringify(calls),/旧指令|原会话草稿/)
    assert.deepEqual(original,before)
    await p.click('#task-details .parent-task')
    await p.waitForSelector('[data-action=direct-handoff]')
    assert.equal(await p.inputValue('#ins-input'),'原会话草稿')
  })
  await t.test('an unbound Orca node requires an explicit choice when no models are listed',async t=>{
    const {p,calls}=await fixture(t)
    await p.click('.wf-node .task-row')
    await p.fill('#ins-input','保留草稿')
    assert.ok(await p.isDisabled('#ins-send-btn'))
    await p.click('#ins-meta [data-action=open-model-popover]')
    await p.click('#pop-menu [data-runtime=direct][data-agent=codex]')
    await p.waitForSelector('#ins-send-btn:enabled')
    assert.equal(await p.inputValue('#ins-input'),'保留草稿')
    assert.deepEqual(calls.map(c=>[c.op,c.runtime,c.agent,c.model]),[['updateNode','direct','codex','default']])
  })
  await t.test('UUIDv8 never offers Orca actions even without runtime metadata',async t=>{
    const {p}=await fixture(t,{session:sid})
    await p.click('.wf-node .task-row')
    await p.waitForSelector('#ins-messages article.assistant')
    assert.ok(await p.isHidden('#ins-orca-btn'))
    assert.equal(await p.locator('[data-action=copy-orca-id]:visible,[data-action=direct-handoff]').count(),0)
    assert.match(await p.innerText('#ins-meta'),/Codex 直连/)
  })
  for (const surface of ['#pending-question-card','.canvas-question']) {
    await t.test(surface+' binds the direct approval to the original ID',async t=>{
      const {p,calls}=await fixture(t,{session:sid,questionId:'original-approval'})
      if (surface.startsWith('#')) await p.click('.wf-node .task-row')
      await p.click(surface+' button.question-option')
      const response=p.waitForResponse(r=>r.request().postDataJSON()?.name==='mindflow.runNode')
      await p.click(surface+' .question-submit')
      await response
      assert.equal(calls.length,1)
      const [answer]=calls
      assert.equal(answer.expectedSessionId,sid)
      assert.equal(answer.questionId,'original-approval')
      assert.equal(answer.answerQuestion,true)
      assert.ok(answer.requestId)
    })
  }
  await t.test('missing approval ID cannot fall through to the next question',async t=>{
    const {p,calls}=await fixture(t,{session:sid,questionId:''})
    await p.click('.wf-node .task-row')
    await p.click('#pending-question-card button.question-option')
    await p.click('#pending-question-card .question-submit')
    await p.getByText(/缺少标识/).first().waitFor()
    assert.equal(calls.length,0)
  })
  await t.test('retry retains the request ID and a new identical message gets a new ID',async t=>{
    const {p,calls}=await fixture(t,{session:sid,rejectFirst:true})
    await p.click('.wf-node .task-row')
    await p.fill('#ins-input','重复文本')
    await p.click('#ins-send-btn')
    const retry=p.waitForResponse(r=>r.request().postDataJSON()?.name==='mindflow.runNode')
    await p.click('[data-opt-op=retry]')
    await retry
    await p.fill('#ins-input','重复文本')
    const response=p.waitForResponse(r=>r.request().postDataJSON()?.name==='mindflow.runNode')
    await p.click('#ins-send-btn')
    await response
    assert.equal(calls.length,3)
    assert.ok(calls[0].requestId)
    assert.equal(calls[0].requestId,calls[1].requestId)
    assert.notEqual(calls[1].requestId,calls[2].requestId)
  })
  await t.test('legacy worker retains its model list',async t=>{
    const {p,calls}=await fixture(t,{engines:null,orca:true})
    await p.click('.zoom-btn[data-action=add-root-task]')
    assert.ok(await p.isHidden('#task-engines'))
    assert.equal(await p.inputValue('#task-model'),'codex::sample')
    await p.click('#save-task')
    await p.waitForSelector('#ins-input')
    assert.equal(calls[0].op,'addNode')
    assert.equal(calls[0].runtime,undefined)
  })
})
