import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {launchChromium,sampleSnapshot} from '../scripts/check-mindflow-dialogs.mjs'

const html=readFileSync(new URL('../mindflow-hub/public/index.html',import.meta.url),'utf8')
const sid='aaaaaaaa-aaaa-8aaa-aaaa-aaaaaaaaaaaa'
const user={role:'user',text:'检查示例路线',ordinal:1}
const approval={role:'user',text:'> 是否允许？\n\n允许',ordinal:3,answerQuestion:true}
const failure={kind:'error',text:'直连执行失败',ordinal:4}

test('chat recovery with isolated direct sessions',{skip:process.env.MINDFLOW_DIALOG_TESTS!=='1'},async t=>{
  const browser=await launchChromium()
  t.after(()=>browser.close())
  async function fixture(t,entries,props={},width=1440) {
    const context=await browser.newContext({serviceWorkers:'block',viewport:{width,height:800}})
    const snap=sampleSnapshot(), page=snap.pages[1], node=page.nodes[0]
    snap.pages[0].nodes.length=1
    snap.catalog.hosts[0].directEngines={codex:true}
    Object.assign(node,{runtime:'direct',agent:'codex',model:'default',sessionHost:'local',title:'路线复核',
      orcaSessionId:sid,liveState:'failed',lastError:entries.at(-1)?.text,failureKey:'sample:4',...props})
    if (props.steerTurnId) {
      snap.activePageId=page.id
      snap.selectedNodeId=node.id
      snap.catalog.hosts[0].id=node.host=node.sessionHost='book'
    }
    const calls=[],errors=[]
    t.after(async()=>{await context.close();assert.deepEqual(errors,[])})
    await context.route('**/*',async route=>{
      const req=route.request()
      if (req.url()==='https://mindflow.invalid/') return route.fulfill({contentType:'text/html',body:html})
      if (!req.url().endsWith('/api/request')) return route.abort()
      const {name,input}=req.postDataJSON()
      const reply=output=>route.fulfill({json:{ok:true,output}})
      if (name==='mindflow.getSnapshot') return reply(snap)
      if (name==='mindflow.mutate' && ['selectPage','selectNode'].includes(input.op)) {
        snap.activePageId=input.pageId
        return reply(snap)
      }
      if (name==='mindflow.readChat') return reply({state:node.liveState,entries,epoch:'sample',orcaSessionId:sid,
        lastError:node.lastError,failureKey:node.failureKey,pendingQuestion:node.pendingQuestion})
      calls.push({name,...input})
      return route.fulfill({json:{ok:false,error:'发送结果未确认'}})
    })
    const p=await context.newPage()
    p.setDefaultTimeout(4000)
    p.on('pageerror',err=>errors.push(err.message))
    await p.goto('https://mindflow.invalid/')
    return {p,calls}
  }
  async function locate(p) {
    await p.click('#notif-btn')
    const hold=p.locator('[data-notif-key^="hold:"]')
    assert.equal(await hold.count(),1)
    assert.match(await hold.innerText(),/路线复核/)
    if (process.env.MF_RECOVERY_SHOTS) await p.screenshot({path:process.env.MF_RECOVERY_SHOTS+'/'+p.viewportSize().width+'.png'})
    await hold.click()
    await p.locator('#ins-messages article.user').first().waitFor()
  }
  await t.test('global blocker opens another workspace and retries the prompt only once',async t=>{
    const {p,calls}=await fixture(t,[user,approval,failure])
    await locate(p)
    assert.equal(await p.locator('.turn-error').count(),1)
    assert.equal(await p.locator('[data-chat=reuse]').count(),1)
    await p.click('[data-turn-op=retry]')
    await p.locator('[data-opt-op=review]').waitFor()
    assert.equal(await p.locator('[data-opt-op=retry]').count(),0)
    assert.deepEqual(calls.map(c=>[c.nodeId,c.promptOverride]),[['target0',user.text]])
  })
  await t.test('missing original prompt never falls back to an approval',async t=>{
    const {p,calls}=await fixture(t,[approval,failure])
    await locate(p)
    await p.click('[data-turn-op=retry]')
    assert.equal(await p.inputValue('#ins-input'),'')
    assert.deepEqual(calls,[])
  })
  await t.test('direct hold names the engine, stopped history is not failure',async t=>{
    const {p,calls}=await fixture(t,[user,{kind:'error',text:'直连任务已停止',ordinal:2}],
      {liveState:'interrupted',sessionBlocked:true,sessionBlockReason:'结果未确认',queuePaused:true},375)
    await locate(p)
    assert.match(await p.innerText('#ins-messages'),/已停止/)
    assert.equal(await p.locator('.turn-error').count(),0)
    assert.match(await p.innerText('.session-pause'),/Codex 直连/)
    await p.click('[data-action=resume-message-queue]')
    assert.doesNotMatch(await p.innerText('#confirm-detail'),/Orca/)
    assert.deepEqual(calls,[])
  })
  await t.test('an interrupted turn without a legacy error row still explains the stop',async t=>{
    const {p,calls}=await fixture(t,[user],{liveState:'interrupted',queuePaused:true,messageQueue:[{id:'later',text:'下一步'}]})
    await locate(p)
    assert.match(await p.innerText('#ins-messages'),/上一轮已停止/)
    assert.doesNotMatch(await p.innerText('#ins-messages'),/当前轮已停止/)
    assert.equal(await p.locator('.turn-error').count(),0)
    assert.deepEqual(calls,[])
  })
  for(const busy of [false,true])await t.test('lost sendNow receipt survives a stale snapshot and requires review'+(busy?' during a turn':''),async t=>{
    const turn='bbbbbbbb-bbbb-4bbb-abbb-bbbbbbbbbbbb'
    const {p,calls}=await fixture(t,[user],{liveState:busy?'working':'done',queuePaused:!busy,
      ...(busy && {steerTurnId:turn}),queueRevision:7,messageQueue:[{id:'later',text:'下一步',
        expectedSessionId:sid,...(busy && {expectedHost:'book'})}]})
    if (busy) await p.click('#wf-node-target0 .task-row')
    else await locate(p)
    const send=p.locator('[data-queue-op=sendNow]')
    const stale=p.waitForResponse(r=>r.request().postDataJSON()?.name==='mindflow.getSnapshot' && calls.length>0)
    await send.click()
    await stale
    await p.locator('.queue-state').filter({hasText:'待核对'}).waitFor()
    assert.ok(await send.isDisabled())
    await send.evaluate(button=>button.click())
    assert.match(await p.innerText('#compose-queue'),/不会自动重发.*确认未收到再撤回修改/)
    assert.deepEqual(calls,[{name:'mindflow.queue',pageId:'target',nodeId:'target0',op:'sendNow',itemId:'later',
      expectedSessionId:sid,expectedQueueRevision:7,...(busy && {expectedTurnId:turn})}])
    await p.click('[data-queue-op=withdraw]')
    await p.locator('#confirm-detail').filter({hasText:'Codex 直连'}).waitFor()
    assert.match(await p.innerText('#confirm-detail'),/确认未收到再撤回修改.*不会自动重发/)
    await p.click('#action-confirm [value=cancel]')
    assert.match(await p.innerText('#compose-queue'),/下一步/)
    assert.deepEqual(calls.map(c=>c.op),['sendNow'])
  })
  await t.test('lost approval receipt can only be checked, not resubmitted',async t=>{
    const pendingQuestion={id:'choice',ordinal:2,questions:[{title:'是否允许？',options:[{label:'允许'}]}]}
    const {p,calls}=await fixture(t,[user],{liveState:'waiting',hasPendingQuestion:true,pendingQuestion,
      pendingQuestionKey:sid+':2',messageQueue:[{id:'future',text:'下一步'}]})
    await locate(p)
    assert.match(await p.innerText('#compose-queue'),/待发.*等你答复/)
    assert.ok(await p.locator('[data-queue-op=sendNow]').isDisabled())
    const form=p.locator('#pending-question-card')
    await form.locator('button.question-option').click()
    await form.locator('.question-submit').click()
    await form.getByText('核对答复状态').click()
    await p.locator('#toast').filter({hasText:'未重复提交'}).waitFor()
    assert.deepEqual(calls.map(c=>c.questionId),['choice'])
  })
})
