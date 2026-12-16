import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {launchChromium,sampleSnapshot} from '../scripts/check-mindflow-dialogs.mjs'

test('chat file context menu, shortcuts, copied paths and remote preview', {
  skip:process.env.MINDFLOW_DIALOG_TESTS!=='1' && 'Set MINDFLOW_DIALOG_TESTS=1 for Chromium'
},async t=>{
  const browser=await launchChromium()
  t.after(()=>browser.close())
  const html=readFileSync(new URL('../mindflow-hub/public/index.html',import.meta.url),'utf8')
  const dir='/demo/示例资料/城市步行指南/研究计划/城市公共空间与无障碍路线/附录/插图及调研资料/2026年12月修订版'
  const text='已核对章节与附图。\n\n1. **修订路线说明**\n\n   [chap01.tex](./正文/chap01.tex#L12) 已更新街区通行条件及沿途设施说明。\n\n2. **同步更新图表**\n\n   [路线图](/demo/map.pdf)、[调研记录](~/notes.md) 和 [网页](https://example.org)。'
  for (const theme of ['dark','light','remote']) {
    const local=theme!=='remote', width=theme==='light'?375:1200
    const ctx=await browser.newContext({serviceWorkers:'block',viewport:{width,height:700}})
    const snap=sampleSnapshot(),page=snap.pages[0],node=page.nodes[0]
    snap.pages=[page]; page.nodes=[node]; page.workDir=dir; page.title='城市步行指南'
    snap.tabLabels={}; snap.hubMode=local?'local':'standalone'
    Object.assign(node,{title:'核对路线说明',orcaSessionId:'demo',sessionHost:'local',liveState:'done',prompt:'请复核第一章的图文。',lastAssistantMessage:text})
    const calls=[]
    let downgrade=false
    await ctx.route('**/*',r=>{
      const req=r.request()
      if (req.resourceType()==='document') return r.fulfill({contentType:'text/html',body:html})
      if (!req.url().endsWith('/api/request')) return r.abort()
      const {name,input}=req.postDataJSON()
      let output=snap
      if (name==='mindflow.readChat') output={state:'done',entries:[{role:'user',text:node.prompt},{role:'assistant',text}]}
      if (['file.open','file.readText','mindflow.readTaskFile'].includes(name)) {
        calls.push({name,...input})
        output=name==='file.open'?{mode:downgrade?'finder':input.mode}:
          {filePath:'/demo/notes.md',...(!input.pathOnly && {text:'演示预览'})}
      }
      return r.fulfill({json:{ok:true,output}})
    })
    const p=await ctx.newPage()
    p.setDefaultTimeout(4000)
    await p.addInitScript(theme=>{
      localStorage.setItem('mindflow_theme',theme)
      Object.defineProperty(navigator,'clipboard',{value:{writeText:async s=>{window.copied=s}}})
    },theme)
    await p.goto(local?'http://localhost:31234/':'https://mindflow.invalid/')
    await p.click('.wf-node .task-row')
    const link=p.locator('#ins-messages a.md-file-link').first()
    const menu=p.locator('#pop-menu.open .chat-file-menu')
    const item=mode=>menu.locator('[data-mode="'+mode+'"]')
    const shot=async name=>{
      if (process.env.MF_FILE_SHOTS) await p.screenshot({path:process.env.MF_FILE_SHOTS+'/'+theme+'-'+name+'.png'})
    }
    await link.waitFor()
    await p.waitForTimeout(320)
    await link.click({button:'right'})
    const bounds=await menu.boundingBox()
    assert.ok(bounds.x>=0 && bounds.x+bounds.width<=width && bounds.y>=0 && bounds.y+bounds.height<=700)
    assert.equal(await menu.locator('code').innerText(),dir+'/正文/chap01.tex')
    if (local) await item('finder').hover()
    await shot('menu')
    assert.deepEqual(calls,[])
    if (local) {
      await item('settings').click()
      await shot('settings')
      await item('settings').click()
    }
    await item('copy').click()
    assert.equal(await p.evaluate(()=>window.copied),dir+'/正文/chap01.tex')
    assert.deepEqual(calls,[])
    const ask=async action=>{
      const sent=p.waitForRequest(r=>r.url().endsWith('/api/request') &&
        ['file.open','file.readText','mindflow.readTaskFile'].includes(r.postDataJSON().name))
      await action()
      const {name,input}=(await sent).postDataJSON()
      return {name,...input}
    }
    await p.locator('#ins-messages a.md-file-link').nth(1).click({button:'right'})
    await item('copy').click()
    assert.equal(await p.evaluate(()=>window.copied),'/demo/map.pdf')
    assert.deepEqual(calls,[])
    const web=p.locator('#ins-messages a[href^="https://"]')
    assert.equal(await web.evaluate(a=>a.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,cancelable:true}))),true)
    assert.equal(await menu.count(),0)
    const home=p.locator('#ins-messages a.md-file-link').nth(2)
    await home.click({button:'right'})
    if (local) {
      const path=await ask(()=>item('copy').click())
      assert.equal(path.name,'file.readText')
      assert.equal(path.pathOnly,true)
      assert.equal(path.expectedSessionId,'demo')
      await p.waitForFunction(()=>window.copied==='/demo/notes.md')
    } else {
      assert.equal(await item('finder').count(),0)
      assert.equal(await item('settings').count(),0)
      await item('copy').click()
      assert.equal(await p.evaluate(()=>window.copied),'~/notes.md')
      assert.deepEqual(calls,[])
      const read=await ask(()=>link.click({modifiers:['Shift','Meta']}))
      assert.equal(read.name,'mindflow.readTaskFile')
      await p.locator('.file-preview').waitFor()
      assert.equal(calls.length,1)
      await ctx.close()
      continue
    }
    const check=async (action,mode)=>{
      const request=await ask(action)
      assert.deepEqual(request,{name:'file.open',filePath:'./正文/chap01.tex#L12',workDir:dir,host:'local',
        pageId:page.id,nodeId:node.id,expectedSessionId:'demo',fromChat:true,mode})
    }
    await check(()=>link.click(),'orca')
    await link.focus()
    await p.keyboard.press('Shift+F10')
    await menu.waitFor()
    await p.keyboard.press('Escape')
    assert.equal(await menu.count(),0)
    assert.equal(await link.evaluate(a=>a===document.activeElement),true)
    await link.click({button:'right'})
    await item('settings').click()
    await item('system').click()
    assert.equal(calls.length,2)
    await p.reload()
    // Navigation restores the open chat over the canvas, including on narrow screens.
    await link.waitFor({state:'visible'})
    assert.equal(await link.innerText(),'chap01.tex')
    await check(()=>link.click(),'system')
    await check(()=>link.click({modifiers:['Meta']}),'orca')
    await check(()=>link.click({modifiers:['Shift','Meta']}),'system')
    for (const mode of ['orca','system']) {
      await link.click({button:'right'})
      await check(()=>item(mode).click(),mode)
    }
    await link.dispatchEvent('contextmenu',{clientX:width-1,clientY:699})
    const edge=await menu.boundingBox()
    assert.ok(edge.x+edge.width<=width && edge.y+edge.height<=700)
    await p.keyboard.press('End')
    await check(()=>p.keyboard.press('Enter'),'finder')
    await p.locator('#toast').filter({hasText:'已在 Finder 中显示'}).waitFor()
    assert.equal(calls.length,8)
    await p.locator('#ins-messages').evaluate(box=>{
      box.stepSid='step-1'
      box.panelPlan={steps:[{sid:'step-1',dir:'/demo/step',host:'local'}]}
    })
    await link.click({button:'right'})
    await item('copy').click()
    assert.equal(await p.evaluate(()=>window.copied),'/demo/step/正文/chap01.tex')
    downgrade=true
    const step=await ask(()=>link.click())
    assert.equal(step.mode,'system')
    assert.equal(step.expectedSessionId,'step-1')
    assert.equal(step.workDir,'/demo/step')
    await p.locator('#toast').filter({hasText:'已在 Finder 中显示'}).waitFor()
    await ctx.close()
  }
})
