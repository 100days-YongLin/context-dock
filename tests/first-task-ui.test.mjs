import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {addWorkspacePage} from '../mindflow-hub/labels.mjs'
import {launchChromium} from '../scripts/check-mindflow-dialogs.mjs'

test('fresh dashboard separates demo, workspace, model choice and first dispatch', {
  skip:process.env.MINDFLOW_DIALOG_TESTS!=='1' && 'Set MINDFLOW_DIALOG_TESTS=1 for Chromium'
},async t=>{
  const browser=await launchChromium()
  t.after(()=>browser.close())
  const html=readFileSync(new URL('../mindflow-hub/public/index.html',import.meta.url),'utf8')
  const agents=[{agent:'antigravity',model:'gemini-4-neon',label:'Gemini',login:'signed-out'},
    {agent:'codex',model:'astra',label:'Astra',login:'signed-in'}]
  for (const local of [true,false]) {
    const context=await browser.newContext({serviceWorkers:'block',viewport:{width:375,height:667}})
    const snap={pages:[],plans:[],hubMode:local?'local':'standalone',orcaSessions:[],shelf:[],
      catalog:{projects:[],models:agents.map(({agent,model,label})=>({agent,model,label,value:agent+'::'+model})),
        hosts:[{id:'local',label:'演示设备',online:true}]}}
    let id=0
    const seed=(title,workDir='')=>addWorkspacePage(snap,{workDir},{uid:k=>k+(++id),title,host:'local'})
    seed('默认工作区')
    const calls=[]
    await context.route('**/*',route=>{
      const req=route.request()
      if (req.resourceType()==='document') return route.fulfill({contentType:'text/html',body:html})
      if (!req.url().endsWith('/api/request')) return route.abort()
      const {name,input}=req.postDataJSON()
      if (name==='mindflow.getSnapshot') return route.fulfill({json:{ok:true,output:snap}})
      calls.push(input.op || name)
      if (name==='mindflow.client') return route.fulfill({json:{ok:true,output:{agents,bindings:[]}}})
      if (input.op==='updateNode') Object.assign(snap.pages[0].nodes[0],input)
      if (input.op==='addPage') seed(input.title,input.workDir)
      return route.fulfill({json:{ok:true,output:snap}})
    })
    const p=await context.newPage()
    p.setDefaultTimeout(3500)
    await p.goto(local?'http://localhost:31234/':'https://mindflow.invalid/')
    await p.click('#tip-next')
    await p.click('#guide-demo')
    await p.click('[data-demo="4"]')
    await p.click('#demo-next')
    assert.match(await p.innerText('#modal-panel'),/暂无项目目录/)
    assert.deepEqual(calls.filter(op=>op!=='status'),[])
    await p.keyboard.press('Escape')
    if (local) {
      await p.click('.login-warning')
      await p.locator('#pop-menu [data-agent=codex]').filter({hasText:'已登录'}).waitFor()
      await p.keyboard.press('Escape')
      assert.ok(!calls.includes('updateNode'))
      await p.click('.wf-node .task-row')
      await p.locator('#relay-note').filter({hasText:'未登录'}).waitFor()
      await p.fill('#ins-input','演示草稿')
      assert.equal(await p.isDisabled('#ins-send-btn'),true)
      await p.click('#ins-meta [data-action=open-model-popover]')
      await p.click('[data-action=pick-node-model][data-agent=codex]')
      await p.waitForSelector('#ins-send-btn:enabled')
      assert.equal(await p.inputValue('#ins-input'),'演示草稿')
      await p.click('#ins-close-btn')
    }
    await p.click('#add-ws-tab-btn')
    await p.fill('#custom-ws-dir','/demo/practice')
    await p.fill('#custom-ws-title','练习')
    await p.click('[data-action=create-custom-page]')
    await p.locator('#tip-next').filter({hasText:'新建任务'}).click()
    assert.ok(await p.isChecked('#task-engines [value=codex]'))
    assert.match(await p.innerText('#task-login'),/安装并登录/)
    assert.ok(await p.isDisabled('#save-task'))
    await p.check('#task-engines [value=orca]')
    await p.click('#task-example')
    assert.match(await p.inputValue('#task-text'),/record_task_output/)
    if (local) {
      assert.equal(await p.inputValue('#task-model'),'codex::astra')
      await p.selectOption('#task-model','antigravity::gemini-4-neon')
      assert.equal(await p.isDisabled('#run-task'),true)
    } else {
      assert.ok(!calls.includes('status'))
      await p.click('#run-task')
      await p.click('#action-confirm [value=cancel]')
      assert.match(await p.inputValue('#task-text'),/首次体验/)
    }
    await p.keyboard.press('Escape')
    for (const page of snap.pages) for (const node of page.nodes) node.createdAt=1
    await p.reload()
    await p.click('[data-overview-tab]')
    await p.click('#overview-empty [data-action=open-add-workspace]')
    assert.equal(await p.locator('#modal-panel [data-action=remove-page]').count(),0)
    assert.equal(await p.locator('#modal-panel [data-action=merge-page]').count(),0)
    assert.ok(!calls.includes('addNode') && !calls.includes('mindflow.runNode'))
    if (local) {
      snap.catalog.projects=[{id:'design',hostId:'local',groupName:'演示',title:'设计指南',workDir:'/demo/design'}]
      await p.reload()
      await p.click('#mf-guide')
      const recommended=p.locator('#guide-project')
      assert.match(await recommended.innerText(),/设计指南[\s\S]*demo\/design/)
      assert.equal(calls.filter(op=>op==='addPage').length,1)
      await recommended.click()
      await p.locator('#ws-tabs .active').filter({hasText:'设计指南'}).waitFor()
      assert.equal(calls.filter(op=>op==='addPage').length,2)
      const node=snap.pages.at(-1).nodes[0]
      node.outputs=[{title:'示例报告',filePath:'/demo/outputs/test/result.md'}]
      await p.reload()
      await p.click('#tip-close')
      await p.getByRole('button',{name:'产出 1',exact:true}).click()
      await p.locator('.out-pill').filter({hasText:'result.md'}).waitFor()
      assert.ok(!calls.includes('mindflow.runNode'))
    }
    await context.close()
  }
})
