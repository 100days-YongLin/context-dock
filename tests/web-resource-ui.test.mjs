import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {launchChromium} from '../scripts/check-mindflow-dialogs.mjs'
import {mutateResources,taskInputs} from '../mindflow-hub/team.mjs'

const html=readFileSync(new URL('../mindflow-hub/public/index.html',import.meta.url),'utf8')
const url='https://developer.apple.com/cn/design/human-interface-guidelines'
const title='苹果设计规范'

test('web references switch direction explicitly and stay upstream through edit and linking',{
  skip:process.env.MINDFLOW_DIALOG_TESTS!=='1' && 'Set MINDFLOW_DIALOG_TESTS=1 for Chromium'
},async t=>{
  const browser=await launchChromium()
  t.after(()=>browser.close())
  for (const [width,height,theme] of [[1240,800,'dark'],[375,667,'light']]) {
    const p=await browser.newPage({serviceWorkers:'block',viewport:{width,height},deviceScaleFactor:2})
    p.setDefaultTimeout(3500)
    const task={id:'agent',title:'设计规范工程师',host:'local',agent:'codex',model:'astra',liveState:'idle',inputs:[],outputs:[]}
    const page={id:'demo',title:'设计评审',customPage:true,selectedNodeId:task.id,nodes:[task]}
    const snap={pages:[page],activePageId:page.id,hubMode:'standalone',plans:[],shelf:[],orcaSessions:[],
      catalog:{projects:[],hosts:[{id:'local',label:'演示设备',online:true}],models:[{value:'codex::astra',label:'Astra'}]}}
    const calls=[],errors=[]
    let seq=0
    p.on('pageerror',e=>errors.push(e.message))
    await p.context().route('**/*',route=>{
      const req=route.request()
      if (req.url()==='https://mindflow.invalid/') return route.fulfill({contentType:'text/html',body:html})
      if (req.url().endsWith('/api/events')) return route.fulfill({status:204})
      if (!req.url().endsWith('/api/request')) { errors.push(req.url()); return route.abort() }
      const {name,input}=req.postDataJSON()
      if (name==='mindflow.mutate') {
        calls.push(input)
        if (!mutateResources(page,input.op,input,()=> 'r'+(++seq),()=>{})) errors.push(input.op)
      } else if (name!=='mindflow.getSnapshot') errors.push(name)
      return route.fulfill({json:{ok:true,output:snap}})
    })
    const shot=async name=>{
      if (!process.env.MF_WEB_SHOTS) return
      await p.mouse.move(0,0)
      await p.screenshot({path:process.env.MF_WEB_SHOTS+'/'+name+'-'+width+'.png',animations:'disabled'})
    }
    const agent=p.locator('#wf-node-agent')
    const drag=async (port,target)=>{
      const a=await port.boundingBox()
      await p.mouse.move(a.x+a.width/2,a.y+a.height/2)
      await p.mouse.down()
      await p.mouse.move(target.x,target.y,{steps:8})
      await p.mouse.up()
    }
    const connect=async upstream=>{
      await drag(agent.locator(upstream?'.in-port':'.link-port'),{x:upstream?18:width-18,y:155})
      await p.click('[data-drop-choice=resource]')
    }
    await p.addInitScript(value=>localStorage.setItem('mindflow_theme',value),theme)
    await p.goto('https://mindflow.invalid/')
    await agent.waitFor()
    await connect(false)
    await p.fill('#res-title',title)
    const source=p.locator('#res-source'),submit=p.locator('#res-create')
    for (const [link,hint] of [['https://github.com/example/star-note','GitHub 仓库'],
      ['https://docs.feishu.cn/wiki/Example','飞书 Wiki'],['ssh://demo@example.invalid/test','SSH 服务器']]) {
      await source.fill(link)
      assert.ok((await p.innerText('#res-detect')).includes(hint))
      assert.doesNotMatch(await submit.innerText(),/切换/)
    }
    // Dispatch paste without writing to the machine's clipboard.
    await source.fill('')
    await source.evaluate((field,text)=>{
      const clipboardData=new DataTransfer()
      clipboardData.setData('text/plain',text)
      if (field.dispatchEvent(new ClipboardEvent('paste',{clipboardData,cancelable:true,bubbles:true}))) {
        field.value=text
        field.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'insertFromPaste'}))
      }
    },url)
    assert.match(await p.innerText('#res-detect'),/仅支持上游/)
    assert.equal(await submit.innerText(),'切换为上游输入')
    const check=async name=>{
      const r=await submit.boundingBox()
      assert.ok(r.y>=0 && r.y+r.height<=height)
      assert.ok(await p.locator('#modal-panel').evaluate(el=>el.scrollWidth<=el.clientWidth+1))
      await shot(name)
    }
    await check('switch')
    await submit.click()
    assert.equal(await source.inputValue(),url)
    assert.equal(await p.inputValue('#res-title'),title)
    assert.match(await p.innerText('.mf-origin'),/输入到 · 设计规范工程师/)
    assert.equal(calls.length,0)
    assert.equal(await p.locator('#res-drop').isVisible(),false)
    await check('upstream')
    await submit.click()
    const card=p.locator('#wf-node-r1')
    const edge=p.locator('path.upstream[data-edge-parent=r1][data-edge-child=agent]')
    await edge.waitFor()
    assert.deepEqual(taskInputs(page,task),[{id:'r1',title,url,kind:'web'}])
    assert.equal(calls.length,1)
    assert.equal(calls[0].connectDirection,'upstream')
    assert.equal(await card.locator('.res-title').innerText(),title)
    assert.equal(await card.locator('[aria-label=打开网页]').getAttribute('href'),url)
    if (width===1240) {
      await shot('connected')
      await p.context().route(url,route=>route.fulfill({contentType:'text/html',body:'fixture'}))
      const opened=p.waitForEvent('popup')
      await card.locator('[aria-label=打开网页]').click()
      const popup=await opened
      assert.equal(popup.url(),url)
      await popup.close()
      await card.locator('.task-row').click()
      assert.equal(await p.locator('#res-sync').count(),0)
      await source.fill('javascript:alert(1)')
      assert.equal(await p.locator('#modal-panel a').getAttribute('href'),null)
      await source.fill(url+'?lang=zh#intro')
      await p.fill('#res-title','规范 · 引言')
      await shot('edit')
      await p.click('#res-save')
      await card.locator('.res-title').filter({hasText:'规范 · 引言'}).waitFor()
      assert.equal(taskInputs(page,task)[0].url,url+'?lang=zh#intro')
      const center=async el=>{
        const r=await el.boundingBox()
        return {x:r.x+r.width/2,y:r.y+r.height/2}
      }
      await drag(agent.locator('.link-port'),await center(card))
      await p.locator('#toast').filter({hasText:'仅支持上游'}).waitFor()
      assert.equal(calls.length,2)
      await p.click('.edge-unlink[data-resource-id=r1]')
      await edge.waitFor({state:'detached'})
      await drag(card.locator('.link-port'),await center(agent))
      await edge.waitFor()
      assert.equal(calls.at(-1).direction,'upstream')
      await connect(true)
      await source.fill('https://example.invalid/guide?access_token=sample')
      assert.match(await p.innerText('#res-detect'),/不含凭据/)
      await source.fill('')
      assert.ok(await p.locator('#res-drop').isVisible())
      await source.fill('https://example.invalid/guide')
      await submit.click()
      await p.waitForSelector('#wf-node-r2')
      assert.equal(taskInputs(page,task)[1].title,'example.invalid')
      await p.mouse.dblclick(880,520)
      await p.click('[data-drop-choice=input]')
      await source.fill('http://example.invalid/notes')
      await submit.click()
      await p.waitForSelector('#wf-node-r3.free-resource')
      assert.equal(taskInputs(page,task).length,2)
    }
    assert.deepEqual(errors,[])
    await p.close()
  }
})
