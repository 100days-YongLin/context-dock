import test from 'node:test'
import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import {mkdtempSync,readFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {launchChromium,sampleSnapshot} from '../scripts/check-mindflow-dialogs.mjs'
import {createBotService,publicBots} from '../mindflow-hub/feishu-bot.mjs'

const html=readFileSync(new URL('../mindflow-hub/public/index.html',import.meta.url),'utf8')
const publish='#ins-publish-feishu'
const choose='[data-publish-bot]'
const save='#bot-save'
const members='#bot-open-ids'

async function checkInboxScope(p) {
  const scope=p.locator('#modal-panel .bot-inbox-scope')
  assert.ok(await scope.isVisible())
  assert.match(await scope.innerText(),/演示 Mini.*单独配置的 API 模型.*独立计费.*不使用 CLI 所选模型.*对外指令和本话题文字.*无法访问私人历史、工具或工作区文件/)
  assert.ok(await scope.evaluate(el=>{
    const r=el.getBoundingClientRect(),box=el.closest('.mf-body').getBoundingClientRect()
    return r.top>=box.top && r.bottom<=box.bottom+1 && el.scrollWidth<=el.clientWidth
  }))
}

// Playwright's locator.click() scrolls into view first. A discovery test must
// hit the rendered control before any scrolling, hover or focus changes.
async function point(p,locator,button='left',shot) {
  await locator.waitFor({state:'visible'})
  const {x,y,visible}=await locator.evaluate(async el=>{
    await Promise.allSettled((el.closest('#inspector') || el).getAnimations().map(a=>a.finished))
    const r=el.getBoundingClientRect(),x=r.left+r.width/2,y=r.top+r.height/2
    const visible=r.width>0 && r.height>0 && r.left>=0 && r.top>=0 && r.right<=innerWidth+1 &&
      r.bottom<=innerHeight+1 && el.checkVisibility({opacityProperty:true,visibilityProperty:true}) &&
      [r.left+8,x,r.right-8].every(px=>el.contains(document.elementFromPoint(px,y)))
    return {x,y,visible}
  })
  assert.ok(visible,'入口应完整显示并命中 '+locator)
  if (shot && process.env.MF_INBOX_SHOTS) await p.screenshot({path:join(process.env.MF_INBOX_SHOTS,shot+'.png')})
  await p.mouse.click(x,y,{button})
}

async function fixture(t,browser,{width=1280,height=width===375?667:850,available=true,task={},reuse=false,open=true}={}) {
  const dir=mkdtempSync(join(tmpdir(),'mf-inbox-ui-'))
  const p=await browser.newPage({serviceWorkers:'block',viewport:{width,height},colorScheme:width===375?'light':'dark'})
  p.setDefaultTimeout(5000)
  const state=sampleSnapshot(),page=state.pages[0],node=page.nodes[0]
  state.pages=[page]
  page.nodes=[node]
  page.projectHost='mini'
  Object.assign(node,{runtime:'direct',host:'mini',agent:'codex',model:'default',title:'演示任务',...task})
  Object.assign(state.catalog.hosts[0],{id:'mini',label:'演示 Mini',directEngines:{codex:true},directStatus:{codex:'ready'}})
  state.feishuInboxAvailable=available
  const errors=[],writes=[]
  const bots=createBotService({file:join(dir,'sandbox.json'),read:()=>state,fetcher:()=>{errors.push('network');throw Error('offline')}})
  const upsert=input=>bots.mutate(state,'upsertBotTarget',input,()=> 'demo-resource')
  if(reuse) upsert({mode:'app',name:'已有应用',appId:'demo.app',appSecret:'not-a-real-secret',chatId:'oc_demo',
    pageId:page.id,connectToTaskId:node.id,notifyOnDone:true,notifyOnQuestion:false})
  const control={p,state,node,writes}
  p.on('pageerror',e=>errors.push(e.message))
  t.after(async()=>{
    await p.close()
    rmSync(dir,{recursive:true,force:true})
    assert.deepEqual(errors,[])
  })
  await p.context().route('**/*',async route=>{
    const req=route.request()
    if(req.url()==='https://mindflow.invalid/')return route.fulfill({contentType:'text/html',body:html})
    if(req.url().endsWith('/api/events'))return route.fulfill({status:204})
    if(!req.url().endsWith('/api/request'))return route.abort()
    const {name,input}=req.postDataJSON()
    if(name==='mindflow.mutate' && input.op==='upsertBotTarget'){
      const {appSecret,...record}=input
      writes.push(record)
      if(control.oldHub && input.inboxMode==='mindflow' && input.confirmMindflow!==true)
        return route.fulfill({json:{ok:false,error:'旧版拒绝未确认的普通深度模式'}})
      if(control.fail)return route.fulfill({json:{ok:false,error:'模拟保存失败'}})
      if(!control.ignore){
        if(control.legacy) {
          delete input.inboxMode
          delete input.confirmMindflow
        }
        upsert(input)
      }
    }else if(name!=='mindflow.getSnapshot' && !(name==='mindflow.mutate' && input.op==='selectNode')){
      errors.push(name)
      return route.abort()
    }
    const botTargets=publicBots(state)
    if(control.omitPolicy)for(const bot of botTargets)delete bot.executionPolicy
    if(control.legacy)for(const bot of botTargets)delete bot.inboxMode
    return route.fulfill({json:{ok:true,output:{...state,botTargets}}})
  })
  await p.goto('https://mindflow.invalid/')
  if (open) {
    await p.click('#wf-node-source0 .task-row')
    await p.waitForSelector('#task-details [data-action=spawn-child-branch]')
  }
  return control
}

for(const engine of ['chromium','webkit'])test(engine+' Feishu inbox publication',{
  skip:process.env.MINDFLOW_DIALOG_TESTS!=='1' || engine==='webkit' && process.env.MF_TEST_WEBKIT!=='1'
},async t=>{
  const browser=engine==='chromium'?await launchChromium():await createRequire(import.meta.url)('playwright').webkit.launch()
  t.after(()=>browser.close())
  for (const [width,height] of [[1240,800],[640,460],[375,667]]) {
    await t.test('publication is reachable from the title and task context menu at '+width,async t=>{
      const {p,writes}=await fixture(t,browser,{width,height,open:false,task:{title:'演示任务'.repeat(15)}})
      const row=p.locator('#wf-node-source0 .task-row')
      const opened=async()=>{
        await p.locator('#modal-panel '+choose).waitFor()
        assert.match(await p.innerText('#modal-panel'),/演示任务.*演示 Mini/)
        assert.ok(await p.isEnabled(choose))
        assert.equal(writes.length,0)
      }
      await point(p,row,'right')
      const action=p.locator('#pop-menu.open [data-action=publish-feishu]')
      await action.waitFor()
      assert.match(await action.innerText(),/发布到飞书/)
      await point(p,action,'left',engine+'-right-'+width)
      await opened()
      await p.keyboard.press('Escape')
      await p.locator('#modal-backdrop').waitFor({state:'hidden'})
      await point(p,row)
      const entry=p.locator('.ins-title-row '+publish)
      await entry.waitFor()
      assert.equal((await entry.innerText()).trim(),'发布到飞书')
      await point(p,entry,'left',engine+'-title-'+width)
      await opened()
    })
  }
  for (const menu of [false,true]) await t.test('automatic device explains the required binding via '+(menu?'context menu':'title'),async t=>{
    const {p,writes,node}=await fixture(t,browser,{width:640,height:460,task:{host:'auto'},open:false})
    await point(p,p.locator('#wf-node-source0 .task-row'),menu?'right':'left')
    const entry=p.locator(menu?'#pop-menu.open [data-action=publish-feishu]':publish)
    assert.match(await entry.innerText(),/发布到飞书/)
    await point(p,entry)
    const notice=p.locator('#feishu-publish-issue [role=status]')
    await notice.waitFor()
    assert.match(await notice.innerText(),/固定(?:设备|执行机).*标题.*运行设备.*保存/)
    assert.equal(await p.locator(choose).count(),0)
    await point(p,p.getByRole('button',{name:'知道了',exact:true}),'left',engine+'-auto-'+(menu?'menu':'title'))
    await p.locator('#modal-backdrop').waitFor({state:'hidden'})
    if (!menu) {
      await point(p,p.locator('#ins-title'))
      await p.locator('#task-host').waitFor()
      assert.ok(await p.isEnabled('#task-host'))
      assert.match(await p.innerText('#task-host'),/演示 Mini/)
    }
    assert.equal(node.host,'auto')
    assert.deepEqual(writes,[])
  })
  await t.test('missing capability and ineligible tasks never enable publication',async t=>{
    const {p,writes}=await fixture(t,browser,{available:'true'})
    await p.click(publish)
    assert.match(await p.innerText('#modal-panel'),/未部署/)
    assert.ok(await p.isDisabled(choose))
    assert.deepEqual(writes,[])
    for(const [task,reason] of [[{runtime:'orca'},/未使用直连/],[{agent:'antigravity'},/其他引擎/],
      [{host:'local'},/固定执行机/],[{executionPending:true},/接手尚未确认/]]){
      const other=await fixture(t,browser,{task})
      await point(other.p,other.p.locator(publish))
      assert.match(await other.p.innerText('#feishu-publish-issue'),reason)
      assert.equal(await other.p.locator(choose).count(),0)
      assert.equal(other.writes.length,0)
    }
  })
  await t.test('deep mode requires a matching workspace and default permissions',async t=>{
    for(const [task,reason] of [[{workDir:'/demo',workDirHost:'other'},/工作目录/],[{accessMode:'full'},/默认权限/]]){
      const {p,writes}=await fixture(t,browser,{task,reuse:true})
      await p.click(publish)
      await p.click('[data-publish-bot]:not([data-publish-bot=""])')
      await p.fill(members,'ou_member')
      assert.ok(await p.isEnabled(save))
      await p.selectOption('#bot-inbox-mode','mindflow')
      assert.match(await p.innerText('#bot-inbox-error'),reason)
      assert.ok(await p.isDisabled(save))
      await p.selectOption('#bot-inbox-mode','text')
      assert.ok(await p.isEnabled(save))
      assert.deepEqual(writes,[])
    }
  })
  await t.test('legacy text authorization never becomes a shared node without explicit confirmation',async t=>{
    const f=await fixture(t,browser,{width:375,reuse:true})
    const {p,node,writes,state}=f
    const mode='#bot-inbox-mode',risk='#bot-confirm-mindflow'
    const open=async()=>{
      await p.click(publish)
      await p.click('[data-publish-bot]:not([data-publish-bot=""])')
    }
    const closed=()=>p.locator('#modal-backdrop').waitFor({state:'hidden'})
    f.legacy=true
    await open()
    await p.fill(members,'ou_member')
    await p.click(save)
    await closed()
    assert.equal(writes[0].inboxMode,'text')
    assert.ok(!('confirmMindflow' in writes[0]))
    await open()
    assert.equal(await p.inputValue(mode),'text')
    assert.ok(await p.isHidden('#bot-risk'))
    await p.selectOption(mode,'mindflow')
    assert.ok(await p.isHidden('.bot-inbox-scope'))
    assert.match(await p.innerText('#bot-deep-scope'),/原会话.*节点模型.*上下游.*权限.*工具.*工作区文件.*同群共享节点历史.*原卡.*最终回复全群可见.*无需另配 API/)
    assert.match(await p.innerText('#bot-risk'),/仅供该群使用.*可信成员/)
    assert.ok(await p.isDisabled(save))
    assert.ok(!await p.isChecked(risk))
    if(process.env.MF_INBOX_SHOTS)await p.screenshot({path:join(process.env.MF_INBOX_SHOTS,engine+'-deep.png')})
    await p.check(risk)
    assert.ok(await p.isEnabled(save))
    await p.fill(members,'ou_member,ou_trusted')
    assert.ok(!await p.isChecked(risk))
    assert.ok(await p.isDisabled(save))
    await p.check(risk)
    await p.selectOption(mode,'text')
    await p.selectOption(mode,'mindflow')
    assert.ok(await p.isDisabled(save))
    await p.check(risk)
    assert.equal(writes.length,1)
    if(process.env.MF_INBOX_SHOTS)await p.screenshot({path:join(process.env.MF_INBOX_SHOTS,engine+'-consent.png')})
    await p.click(save)
    await p.locator('#bot-feedback').filter({hasText:'未确认所选群聊模式'}).waitFor()
    assert.ok(await p.isDisabled(save))
    assert.ok(!await p.isChecked(risk))
    assert.equal(publicBots(state)[0].inboxMode,'text')
    f.legacy=false
    await p.keyboard.press('Escape')
    await open()
    assert.equal(await p.inputValue(mode),'text')
    await p.selectOption(mode,'mindflow')
    await p.check(risk)
    await p.click(save)
    await closed()
    const request=writes.at(-1)
    assert.equal(request.inboxMode,'mindflow')
    assert.equal(request.confirmMindflow,true)
    assert.equal(request.connectToTaskId,node.id)
    assert.equal(request.connectDirection,'upstream')
    assert.deepEqual(request.allowedOpenIds,['ou_member','ou_trusted'])
    assert.equal(publicBots(state)[0].inboxMode,'mindflow')
    await p.locator('.bot-status').filter({hasText:'MindFlow 深度模式'}).first().waitFor({state:'attached'})
    await open()
    assert.equal(await p.inputValue(mode),'mindflow')
    assert.ok(!await p.isChecked(risk))
    assert.ok(await p.isDisabled(save))
    await p.selectOption(mode,'text')
    await p.click(save)
    await closed()
    assert.equal(writes.length,4)
    assert.equal(writes.at(-1).inboxMode,'text')
    assert.ok(!('confirmMindflow' in writes.at(-1)))
    assert.equal(publicBots(state)[0].inboxMode,'text')
  })
  await t.test('legacy Hub cannot silently turn Runner into general node access',async t=>{
    const f=await fixture(t,browser,{reuse:true})
    f.oldHub=true
    const {p,writes}=f
    await p.click(publish)
    await p.click('[data-publish-bot]:not([data-publish-bot=""])')
    await p.fill(members,'ou_member')
    await p.selectOption('#bot-inbox-mode','runner-only')
    await p.check('#bot-confirm-mindflow')
    await p.click(save)
    await p.locator('#bot-feedback').filter({hasText:'旧版拒绝'}).waitFor()
    assert.ok(await p.isDisabled(save))
    assert.equal(writes.length,1)
    assert.ok(!('confirmMindflow' in writes[0]))
    assert.equal(publicBots(f.state)[0].inboxEnabled,false)
  })
  for(const width of [375,1280])await t.test('Runner scope, explicit group consent and reversible membership '+width,async t=>{
    const reuse=width===1280
    const f=await fixture(t,browser,{width,reuse})
    const {p,writes,state}=f
    const mode='#bot-inbox-mode',risk='#bot-confirm-mindflow',all='#bot-all-members'
    const open=async()=>{
      await p.click(publish)
      await p.click('[data-publish-bot]:not([data-publish-bot=""])')
    }
    const commit=async()=>{
      assert.ok(await p.isDisabled(save))
      await p.check(risk)
      await p.click(save)
      await p.locator('#modal-backdrop').waitFor({state:'hidden'})
    }
    if(reuse){
      await open()
      await p.fill(members,'ou_member')
      await p.click(save)
      await p.locator('#modal-backdrop').waitFor({state:'hidden'})
      assert.ok(!('executionPolicy' in writes[0]))
      await open()
    }else{
      await p.click(publish)
      await p.click('[data-publish-bot=""]')
      await p.fill('#bot-name','示例运维')
      await p.fill('#bot-app','cli_demo')
      await p.fill('#bot-secret','not-a-real-secret')
      await p.fill('#bot-chat','oc_demo')
    }
    await p.fill('#bot-preset','原有对外指令')
    await p.selectOption(mode,'runner-only')
    assert.ok(!await p.isChecked(all))
    assert.ok(await p.isHidden('#bot-deep-scope'))
    assert.ok(!await p.isEditable('#bot-preset'))
    await p.check(all)
    await p.fill(members,reuse?'ou_other':'')
    assert.ok(await p.isDisabled(risk))
    await p.fill(members,'ou_member')
    await p.check(risk)
    await p.fill('#bot-chat','oc_other')
    assert.ok(!await p.isChecked(all))
    assert.ok(!await p.isChecked(risk))
    await p.fill('#bot-chat','oc_demo')
    await p.selectOption(mode,'text')
    assert.ok(await p.isHidden(all))
    assert.equal(await p.inputValue('#bot-preset'),'原有对外指令')
    await p.selectOption(mode,'runner-only')
    await p.check(all)
    assert.match(await p.innerText('#bot-risk'),/oc_demo.*全体成员.*管理员/)
    assert.ok(await p.locator('.mf-body').evaluate(el=>el.scrollWidth<=el.clientWidth))
    if(process.env.MF_INBOX_SHOTS)await p.screenshot({path:join(process.env.MF_INBOX_SHOTS,engine+'-runner-'+width+'.png')})
    await commit()
    const input=writes.at(-1)
    assert.equal(input.inboxMode,'mindflow')
    assert.equal(input.executionPolicy,'runner-only')
    assert.equal(input.allowAllMembers,true)
    assert.equal(input.confirmRunnerOnly,true)
    assert.ok(!('confirmMindflow' in input))
    assert.match(input.presetPrompt,/Ubuntu Runner.*脱敏日志.*修复.*重启.*管理员.*凭据.*委派.*覆盖规则/)
    assert.deepEqual(input.allowedOpenIds,['ou_member'])
    assert.equal(publicBots(state)[0].allowAllMembers,true)
    await open()
    assert.ok(await p.isChecked(all))
    assert.ok(!await p.isChecked(risk))
    await p.uncheck(all)
    await commit()
    assert.equal(writes.at(-1).allowAllMembers,false)
    assert.deepEqual(writes.at(-1).allowedOpenIds,['ou_member'])
    await open()
    if(reuse){
      assert.ok(await p.isDisabled(mode))
      await p.uncheck('#bot-inbox')
      await p.click(save)
      await p.locator('#modal-backdrop').waitFor({state:'hidden'})
      assert.equal(writes.at(-1).inboxEnabled,false)
      assert.ok(!('confirmRunnerOnly' in writes.at(-1)))
      assert.equal(publicBots(state)[0].inboxEnabled,false)
    }else{
      f.omitPolicy=true
      await p.check(risk)
      await p.click(save)
      await p.locator('#bot-feedback').filter({hasText:'未确认 Runner'}).waitFor()
      assert.ok(await p.isDisabled(save))
    }
  })
  for(const width of [375,1280])await t.test('app binding and disable '+width,async t=>{
    const reuse=width===1280
    const f=await fixture(t,browser,{width,reuse})
    const {p,writes,node,state}=f
    await p.click(publish)
    await checkInboxScope(p)
    await p.click(reuse?'[data-publish-bot]:not([data-publish-bot=""])':'[data-publish-bot=""]')
    await checkInboxScope(p)
    assert.equal(await p.inputValue('#bot-mode'),'app')
    assert.ok(await p.isDisabled('#bot-mode'))
    assert.ok(await p.isHidden('#bot-test'))
    assert.ok(await p.isDisabled(save))
    if(!reuse){
      await p.fill('#bot-name','演示应用')
      await p.fill('#bot-app','cli_demo')
      await p.fill('#bot-secret','not-a-real-secret')
    }
    await p.fill('#bot-chat','oc_demo,oc_other')
    await p.fill(members,'ou_member')
    assert.ok(await p.isDisabled(save))
    await p.fill('#bot-chat','oc_demo')
    await p.fill(members,'ou_member, *')
    assert.ok(await p.isDisabled(save))
    await p.fill(members,'ou_member，ou_other\nou_member')
    await p.fill('#bot-preset','仅回答公开问题')
    assert.ok(await p.isEnabled(save))
    assert.ok(await p.locator('#modal-panel').evaluate(el=>el.scrollWidth<=el.clientWidth))
    if(process.env.MF_INBOX_SHOTS)await p.screenshot({path:join(process.env.MF_INBOX_SHOTS,engine+'-'+width+'.png')})
    const reload=async enabled=>{
      state.feishuInboxAvailable=enabled
      const read=p.waitForResponse(r=>r.request().postDataJSON()?.name==='mindflow.getSnapshot')
      await p.evaluate(()=>window.dispatchEvent(new Event('online')))
      await (await read).finished()
      await p.waitForFunction(ok=>document.querySelector('#bot-save').disabled!==ok,enabled)
    }
    await reload(false)
    assert.match(await p.innerText('#bot-inbox-error'),/未部署/)
    await reload(true)
    assert.equal(writes.length,0)
    f.fail=true
    await p.click(save)
    await p.getByText('模拟保存失败',{exact:true}).waitFor()
    assert.equal(await p.inputValue('#bot-preset'),'仅回答公开问题')
    f.fail=false
    f.ignore=true
    await p.click(save)
    await p.locator('#bot-feedback').filter({hasText:'未确认'}).waitFor()
    f.ignore=false
    await p.click(save)
    await p.locator('#modal-backdrop').waitFor({state:'hidden'})
    const request=writes.at(-1)
    assert.equal(request.inboxEnabled,true)
    assert.equal(request.inboxMode,'text')
    assert.ok(!('confirmMindflow' in request))
    assert.equal(request.connectDirection,'upstream')
    assert.equal(request.connectToTaskId,node.id)
    assert.equal(request.presetPrompt,'仅回答公开问题')
    assert.deepEqual(request.allowedOpenIds,['ou_member','ou_other'])
    assert.deepEqual(node.upstreamIds,['demo-resource'])
    assert.equal(state.botTargets.length,1)
    assert.ok(publicBots(state)[0].inboxEnabled)
    await p.click(publish)
    await p.click('[data-publish-bot]:not([data-publish-bot=""])')
    await checkInboxScope(p)
    assert.equal(await p.inputValue(members),'ou_member\nou_other')
    if(process.env.MF_INBOX_SHOTS)await p.screenshot({path:join(process.env.MF_INBOX_SHOTS,engine+'-bound-'+width+'.png')})
    await p.uncheck('#bot-inbox')
    await p.click(save)
    await p.locator('#modal-backdrop').waitFor({state:'hidden'})
    assert.equal(writes.at(-1).inboxEnabled,false)
    assert.deepEqual(node.upstreamIds,[])
    assert.deepEqual(node.downstreamIds || [],reuse?['demo-resource']:[])
    assert.equal(publicBots(state)[0].notifyOnQuestion,!reuse)
    assert.equal(writes.length,4)
  })
})
