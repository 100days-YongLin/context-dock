import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync,mkdtempSync,mkdirSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {addWorkspacePage} from '../mindflow-hub/labels.mjs'
import {launchChromium} from '../scripts/check-mindflow-dialogs.mjs'

test('release walkthrough stays local, connects all roles and can pause, inspect or replay', {
  skip:process.env.MINDFLOW_DIALOG_TESTS!=='1' && 'Set MINDFLOW_DIALOG_TESTS=1 for Chromium'
},async t=>{
  const browser=await launchChromium()
  t.after(()=>browser.close())
  const html=readFileSync(new URL('../mindflow-hub/public/index.html',import.meta.url),'utf8')
  const dir=process.env.MF_DEMO_SHOTS || mkdtempSync(join(tmpdir(),'mindflow-dialogs-example-'))
  mkdirSync(dir,{recursive:true})
  const snap={pages:[],plans:[],hubMode:'standalone',orcaSessions:[],shelf:[],
    catalog:{projects:[],models:[],hosts:[{id:'local',label:'示例设备',online:true}]}}
  let seq=0
  addWorkspacePage(snap,{workDir:''},{uid:k=>k+(++seq),title:'默认工作区',host:'local'})
  for (const [width,height,theme] of [[1360,860,'dark'],[1360,860,'light'],[375,667,'light'],[375,667,'dark']]) {
    const p=await browser.newPage({viewport:{width,height},deviceScaleFactor:2,serviceWorkers:'block'})
    p.setDefaultTimeout(4000)
    const errors=[]
    p.on('pageerror',err=>errors.push(err.message))
    await p.route('**/*',route=>{
      const req=route.request()
      if (req.resourceType()==='document') return route.fulfill({contentType:'text/html',body:html})
      if (req.url().endsWith('/api/events')) return route.fulfill({status:204})
      if (req.url().endsWith('/api/request') && req.postDataJSON().name==='mindflow.getSnapshot')
        return route.fulfill({json:{ok:true,output:snap}})
      errors.push(req.url())
      return route.abort()
    })
    await p.addInitScript(color=>localStorage.setItem('mindflow_theme',color),theme)
    await p.goto('https://mindflow.invalid/')
    await p.clock.install({time:new Date('2026-01-01T00:00:00Z')})
    await p.clock.pauseAt(new Date('2026-01-01T00:00:02Z'))
    const storage=()=>p.evaluate(()=>JSON.stringify(localStorage))
    const before=await storage()
    const nodes=()=>p.locator('.wf-node').evaluateAll(cards=>cards.map(c=>c.dataset.nodeId))
    const original=await nodes()
    await p.click('#tip-demo')
    const shot=async stage=>{
      await p.mouse.move(0,0)
      await p.locator('#modal-backdrop').screenshot({path:join(dir,theme+'-'+width+'-'+stage+'.png'),animations:'disabled'})
    }
    const text=id=>p.innerText('#demo-'+id)
    const click=id=>p.click('#demo-'+id)
    const select=i=>p.click('[data-demo="'+i+'"]')
    const checkLayout=async()=>{
      const issues=await p.locator('#modal-backdrop').evaluate(async box=>{
        // The click can return before Chromium's first layout. Observe the same
        // map after the renderer so its paths are measured in the pre-paint
        // resize delivery, even while Playwright's animation clock is paused.
        await new Promise(resolve=>{
          const observer=new ResizeObserver(()=>{
            observer.disconnect()
            resolve()
          })
          observer.observe(box.querySelector('.demo-map'))
        })
        const problems=[]
        for (const el of box.querySelectorAll('button,#mf-demo,#modal-title,.demo-map')) {
          const r=el.getBoundingClientRect()
          if (el.scrollWidth>el.clientWidth+1 || r.right>innerWidth || r.bottom>innerHeight || r.top<0)
            problems.push(el.id || el.textContent)
        }
        const cards=[...box.querySelectorAll('[data-demo]')].map(b=>b.getBoundingClientRect())
        const svg=box.querySelector('.demo-map svg')
        const {x,y}=svg.getBoundingClientRect()
        const links=[[0,2],[1,2],[2,3],[2,4],[2,5],[3,6],[4,6],[5,6]]
        if (svg.children.length!==links.length) problems.push('Expected eight connections')
        links.forEach(([a,b],i)=>{
          const path=svg.children[i]
          if (!path?.getAttribute('d') || !(path.getTotalLength()>0)) {
            problems.push('Empty connection '+a+' → '+b)
            return
          }
          for (const [index,len] of [[a,0],[b,path.getTotalLength()]]) {
            const p=path.getPointAtLength(len), r=cards[index]
            if (!(x+p.x>=r.left-1 && x+p.x<=r.right+1 && y+p.y>=r.top-1 && y+p.y<=r.bottom+1))
              problems.push([a,b])
          }
        })
        return problems
      })
      assert.deepEqual(issues,[])
    }
    await checkLayout()
    await shot('preview')
    assert.equal(await p.locator('[data-state=running]').count(),3)
    for (const i of [0,1,2]) await select(i)
    await click('play')
    assert.match(await text('stage'),/派发/)
    await p.clock.runFor(6400)
    await checkLayout()
    await shot('running')
    await click('play')
    const frozen=await p.innerText('.demo-map')
    await p.clock.runFor(2400)
    assert.equal(await p.innerText('.demo-map'),frozen)
    for (const [i,task] of [[3,'本地草稿'],[4,'双端冲突'],[5,'离线提示']]) {
      await select(i)
      assert.ok((await text('copy')).includes(task))
    }
    await shot('thread')
    await click('play')
    await p.clock.runFor(8200)
    assert.match(await text('copy'),/确认后再写入飞书/)
    assert.match(await text('copy'),/star-note-2.4.zip/)
    await checkLayout()
    await shot('summary')
    for (const [i,file] of [[3,'sync.patch'],[4,'回归报告.md'],[5,'更新日志.md']]) {
      await select(i)
      assert.ok((await text('copy')).includes(file))
    }
    await click('play')
    assert.match(await text('stage'),/派发/)
    await click('finish')
    assert.equal(await text('play'),'重播')
    await click('play')
    await click('back')
    await p.clock.runFor(1600)
    await shot('guide')
    await p.click('#guide-demo')
    assert.match(await text('play'),/运行演示/)
    await p.keyboard.press('Escape')
    assert.equal(await storage(),before)
    assert.deepEqual(await nodes(),original)
    assert.deepEqual(errors,[])
    await p.close()
  }
})
