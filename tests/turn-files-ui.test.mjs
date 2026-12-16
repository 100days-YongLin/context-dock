import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {launchChromium,sampleSnapshot} from '../scripts/check-mindflow-dialogs.mjs'

const pdf='Section3_Methodology_城市公共空间与儿童独立出行研究_双栏排版审阅版.pdf'
const answer=`## 交付文件与路径

- **单节返稿审阅版**　[第三章研究方法](./交付/${pdf})
- **核对数据**　[站点统计表](./交付/沿线站点统计.xlsx)
- **配套插图**　[步行路线图](./交付/街区步行路线.png)
- **可编辑稿**　[章节正文](./交付/第三章研究方法.docx)
- **在线交付**　[协作审阅页](https://review.invalid/docx/section3)

## 内容覆盖与版面检查

已核对双栏排版、图表编号与参考文献。图 3 的标注已移至图下，避免与路线相交。`
const html=readFileSync(new URL('../mindflow-hub/public/index.html',import.meta.url),'utf8')

test('current turn files follow the drawer, route safely and clear on the next send',{
  skip:process.env.MINDFLOW_DIALOG_TESTS!=='1' && 'Set MINDFLOW_DIALOG_TESTS=1 for Chromium'
},async t=>{
  const browser=await launchChromium()
  t.after(()=>browser.close())
  for (const theme of ['dark','light','mobile']) {
    const mobile=theme==='mobile',local=theme!=='light'
    const ctx=await browser.newContext({serviceWorkers:'block',viewport:mobile?{width:375,height:667}:{width:1480,height:860}})
    const snap=sampleSnapshot(),page=snap.pages[0],[node,other]=page.nodes
    snap.pages=[page];snap.tabLabels={};snap.hubMode=local?'local':'standalone'
    page.nodes=[node,other];page.title='论文修订';page.workDir='/demo/paper'
    for (const n of page.nodes) Object.assign(n,{parentId:null,orcaSessionId:'demo-'+n.id,sessionHost:'local',
      liveState:'done',title:n===node?'第三章 · 研究方法':'文献核对',note:'',prompt:'请交付本轮修订文件。',outputs:[{title:'早期成果',filePath:'/demo/旧稿.pdf'}]})
    if (mobile) node.outputs=[]
    node.lastAssistantMessage=theme==='light'?'已完成':answer
    let reading
    const calls=[],errors=[],pending=Promise.withResolvers()
    t.after(()=>pending.resolve())
    await ctx.route('**/*',async route=>{
      const req=route.request()
      if (req.resourceType()==='document' && new URL(req.url()).pathname==='/') return route.fulfill({contentType:'text/html',body:html})
      if (!req.url().endsWith('/api/request')) return route.abort()
      const {name,input}=req.postDataJSON()
      let output=snap
      if (name==='mindflow.readChat') {
        if (reading) await reading.promise
        const selected=input.nodeId===node.id
        output={epoch:'test',state:'done',entries:[
          {role:'user',text:'旧任务',ordinal:1},{role:'assistant',text:'已交付 [旧稿](/demo/旧稿.pdf)',ordinal:2},
          {role:'user',text:node.prompt,ordinal:3},{role:'assistant',text:selected?answer:'已核对引用。',ordinal:4}]}
      }
      if (name==='file.open' || name==='mindflow.readTaskFile') {
        calls.push({name,...input})
        output={mode:input.mode,filePath:pdf,text:'只读预览'}
      }
      if (name==='mindflow.runNode' || name==='mindflow.queue') {
        calls.push({name,...input})
        await pending.promise
        if (name==='mindflow.queue') output={snapshot:snap}
      }
      return route.fulfill({json:{ok:true,output}})
    })
    const p=await ctx.newPage()
    p.setDefaultTimeout(4500)
    p.on('pageerror',e=>errors.push(e.message))
    await p.addInitScript(value=>localStorage.setItem('mindflow_theme',value),theme==='light'?'light':'dark')
    const shot=async name=>{
      if (process.env.MF_TURN_SHOTS) await p.screenshot({path:process.env.MF_TURN_SHOTS+'/'+theme+'-'+name+'.png'})
    }
    await p.goto(local?'http://localhost:31234/':'https://mindflow.invalid/')
    const panel=p.locator('#turn-files'),links=panel.locator('li a'),toggle=panel.locator('#turn-files-toggle')
    const card=p.locator('#wf-node-source0 [data-action=open-node-outputs]')
    const trigger=p.locator('#task-details [data-action=toggle-turn-files]')
    if (local) assert.match(await card.getAttribute('aria-label'),/本轮 5/)
    if (!local) {
      assert.match(await card.getAttribute('aria-label'),/产出 1/)
      reading=Promise.withResolvers()
      await card.click()
      assert.equal(await panel.isVisible(),false)
      reading.resolve()
      await panel.waitFor()
      await card.click()
      assert.equal(await panel.isVisible(),false)
    } else {
      reading=Promise.withResolvers()
      await p.click('#wf-node-source0 .task-row')
      if (!mobile) {
        await trigger.click()
        await trigger.click()
      }
      assert.equal(await panel.isVisible(),false)
      reading.resolve()
    }
    await p.locator('#ins-messages .assistant').last().filter({hasText:'单节返稿'}).waitFor()
    await p.waitForTimeout(300)
    assert.equal(await panel.isVisible(),false)
    assert.match(await trigger.textContent(),/本轮 5/)
    if (!mobile) {
      assert.match(await p.innerText('#task-details'),/历史 1/)
      await p.click('[data-action=toggle-ins-meta]')
      assert.equal(await p.locator('.out-pill').getAttribute('draggable'),'true')
      assert.equal(await panel.isVisible(),false)
      await p.click('[data-action=toggle-ins-meta]')
    }
    await shot(mobile?'compact':'default')
    await trigger.click()
    await panel.waitFor()
    assert.equal(await panel.locator('#turn-files-count').textContent(),'5')
    assert.doesNotMatch(await panel.textContent(),/旧稿/)
    if (mobile) {
      await panel.getByText('滚动查看更多').waitFor()
      await p.mouse.move(1,1)
    } else {
      const drawer=await p.locator('#inspector').boundingBox(),box=await panel.boundingBox()
      assert.ok(box.x>=0 && drawer.x-box.x-box.width>=8 && drawer.x-box.x-box.width<24)
      assert.equal(await links.nth(3).isVisible(),false)
    }
    await shot('files')
    if (mobile) {
      await panel.getByText('滚动查看更多').waitFor()
      const list=panel.locator('ul')
      await list.evaluate(el=>{el.scrollTop=el.scrollHeight})
      await panel.getByText('向上查看更多').waitFor()
      const region=await list.boundingBox(), icon=await links.last().locator('.turn-file-icon').boundingBox()
      assert.ok(icon.y>=region.y && icon.y+icon.height<=region.y+region.height)
      await shot('last')
      await list.evaluate(el=>{el.scrollTop=0})
    } else {
      await p.click('#turn-files-more')
      await shot('expanded')
      const plane=p.locator('#canvas-plane')
      const before=await plane.getAttribute('style')
      await p.mouse.move(450,600);await p.mouse.down();await p.mouse.move(480,620,{steps:4});await p.mouse.up()
      assert.notEqual(await plane.getAttribute('style'),before)
    }
    assert.equal(await links.last().getAttribute('href'),'https://review.invalid/docx/section3')
    assert.equal(await links.last().getAttribute('rel'),'noopener noreferrer')
    await toggle.click()
    assert.equal(await links.first().isVisible(),false)
    await trigger.click()
    await trigger.click()
    assert.equal(await panel.isVisible(),false)
    await trigger.click()
    await links.first().click({button:'right'})
    await p.waitForSelector('.chat-file-menu')
    await shot('menu')
    assert.equal(await p.locator('.chat-file-menu [data-mode=finder]').count(),local?1:0)
    await p.keyboard.press('Escape')
    assert.equal(calls.length,0)
    await links.first().click()
    await p.locator(local?'#toast':'.file-preview').waitFor()
    assert.equal(calls.length,1)
    assert.equal(calls[0].name,local?'file.open':'mindflow.readTaskFile')
    assert.equal(calls[0].filePath,'./交付/'+pdf)
    assert.equal(calls[0].expectedSessionId,node.orcaSessionId)
    if (local) assert.equal(calls[0].fromChat,true)
    else {
      assert.deepEqual(calls[0].cursor,{epoch:'test',before:5})
      await p.keyboard.press('Escape')
    }
    await p.click('#ins-close-btn')
    assert.equal(await panel.isVisible(),false)
    await p.click('#wf-node-source1 .task-row')
    await p.locator('#ins-messages').filter({hasText:'已核对引用'}).waitFor()
    assert.equal(await panel.isVisible(),false)
    assert.equal(await trigger.count(),0)
    await p.click('[data-action=toggle-ins-meta]')
    assert.equal(await p.locator('.out-pill').isVisible(),true)
    assert.equal(await panel.isVisible(),false)
    await p.click('[data-action=toggle-ins-meta]')
    await p.click('#ins-close-btn')
    await card.click()
    await panel.waitFor()
    if (!mobile) {
      // A model change behind an existing waiting turn is a pure queue write.
      node.messageQueue=[{id:'queued-1',text:'稍后核对参考文献'}]
      node.queueRevision=1
      if (local) node.launchedModel='previous-model'
      await p.reload()
      await p.click('.queue-bubble')
      await trigger.waitFor()
      assert.equal(await panel.isVisible(),false)
      await trigger.click()
      await panel.waitFor()
      await p.fill('#ins-input','请复核插图')
      const request=p.waitForRequest(r=>r.url().endsWith('/api/request') && r.postDataJSON().name==='mindflow.queue')
      await p.click(local?'#ins-send-btn':'[data-queue-op=sendNow]')
      assert.equal((await request).postDataJSON().input.op,local?'enqueue':'sendNow')
      assert.equal(await panel.isVisible(),local)
    } else {
      await p.fill('#ins-input','开始下一轮')
      await p.click('#ins-send-btn')
      await p.waitForSelector('#ins-messages .optimistic')
      assert.equal(await panel.isVisible(),false)
    }
    if (!mobile) assert.match(await p.innerText('#task-details'),/(历史|产出) 1/)
    pending.resolve()
    assert.deepEqual(errors,[])
    await ctx.close()
  }
})

test('output count stays beside the title without shifting the queue or covering tools',{
  skip:process.env.MINDFLOW_DIALOG_TESTS!=='1' && 'Set MINDFLOW_DIALOG_TESTS=1 for Chromium'
},async t=>{
  const browser=await launchChromium()
  t.after(()=>browser.close())
  const snap=sampleSnapshot(), page=snap.pages[0]
  snap.pages=[page]
  snap.tabLabels={}
  page.title='版本发布'
  page.workDir='/demo/release'
  snap.catalog.hosts[0].label='演示工作站'
  page.nodes=[8,59,1,0].map((count,i)=>({
    id:'task'+i,parentId:i?'task0':null,host:'local',sessionHost:'local',orcaSessionId:'fixture-'+i,
    agent:'codex',model:'astra',liveState:i?'done':'working',updatedAt:Date.now(),
    title:['版本发布 · 产品经理','UI 工程师 · 工作区合并与长标题下的交付文件核对及多设备同步验收','前端复核','发布文档'][i],
    inputs:[],outputs:Array.from({length:count},(_,j)=>({title:'成果 '+j,filePath:'/demo/result-'+j+'.pdf'}))
  }))
  page.selectedNodeId=snap.selectedNodeId='task0'
  page.nodes[0].messageQueue=['检查窄屏显示','核对新建任务流程','整理发布说明','检查更新记录'].map((text,i)=>({id:'q'+i,text}))
  const p=await browser.newPage({serviceWorkers:'block',viewport:{width:1050,height:660},hasTouch:true})
  const errors=[]
  p.on('pageerror',err=>errors.push(err.message))
  p.setDefaultTimeout(4000)
  await p.route('**/*',route=>{
    const req=route.request()
    if (req.url()==='https://mindflow.invalid/') return route.fulfill({contentType:'text/html',body:html})
    if (!req.url().endsWith('/api/request')) return route.abort()
    const {name,input}=req.postDataJSON()
    if (!(name==='mindflow.getSnapshot' || name==='mindflow.readChat' || input.op==='selectNode')) errors.push(name)
    const output=name==='mindflow.readChat'?{entries:[],epoch:'test',state:'done'}:snap
    return route.fulfill({json:{ok:true,output}})
  })
  const shot=async name=>{
    if (process.env.MF_BADGE_SHOTS) await p.screenshot({path:process.env.MF_BADGE_SHOTS+'/'+name+'.png',animations:'disabled'})
  }
  const card=i=>p.locator('#wf-node-task'+i)
  const badge=i=>card(i).locator('[data-action=open-node-outputs]')
  const queue=p.locator('.queue-bubble')
  async function check(i,count) {
    const el=badge(i)
    assert.equal(await el.innerText(),String(count))
    assert.equal(await el.getAttribute('aria-label'),'产出 '+count)
    assert.equal(await el.getAttribute('title'),'查看产出 '+count)
    const before=await card(i).boundingBox(),initial=await el.boundingBox(),bubble=await queue.boundingBox()
    assert.ok(initial.y-before.y<14 && before.x+before.width-initial.x-initial.width<24)
    await el.hover()
    assert.deepEqual(await el.boundingBox(),initial)
    assert.deepEqual(await card(i).boundingBox(),before)
    assert.deepEqual(await queue.boundingBox(),bubble)
    assert.ok(await card(i).evaluate(node=>{
      const rect=selector=>node.querySelector(selector).getBoundingClientRect()
      const title=rect('.card-title'),tools=rect('.card-hover-tools'),count=rect('.output-count'),port=rect('.link-port')
      const matches=(r,s)=>document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)?.closest(s)
      return title.right<=tools.left && tools.right<=count.left && count.right<=port.left &&
        node.getBoundingClientRect().bottom-rect('.card-telemetry').bottom<15 &&
        matches(count,'.output-count') && matches(port,'.link-port') &&
        [...node.querySelectorAll('.card-hover-tools button')].every(b=>matches(b.getBoundingClientRect(),'button')===b)
    }))
  }
  await p.goto('https://mindflow.invalid/')
  await queue.waitFor()
  await shot('dark')
  await check(0,8)
  await check(2,1)
  assert.equal(await badge(3).count(),0)
  assert.equal((await card(2).boundingBox()).height,(await card(3).boundingBox()).height)
  const root=await card(0).boundingBox(),bubble=await queue.boundingBox()
  assert.equal(bubble.y-root.y-root.height,15)
  await check(1,59)
  await shot('hover')
  await badge(1).click()
  await p.waitForSelector('.out-pill')
  await p.click('#ins-close-btn')
  await p.click('#theme-toggle-btn')
  await p.click('[data-overview-tab]')
  await p.waitForSelector('.overview-partition')
  await check(1,59)
  await shot('light-overview')
  await p.setViewportSize({width:375,height:667})
  await badge(0).waitFor()
  await p.mouse.move(0,0)
  await shot('narrow')
  await badge(0).tap()
  await p.waitForSelector('.out-pill')
  assert.deepEqual(errors,[])
})
