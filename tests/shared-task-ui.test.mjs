import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {launchChromium} from '../scripts/check-mindflow-dialogs.mjs'
import {applyLayout} from '../mindflow-hub/layout.mjs'
import {mutateParents} from '../mindflow-hub/parents.mjs'

const html=readFileSync(new URL('../mindflow-hub/public/index.html',import.meta.url),'utf8')
const task=(id,title,fields={})=>({id,title,host:'local',agent:'codex',model:'astra',liveState:'done',
  orcaSessionId:'mock-'+id,sessionHost:'local',createdAt:1,inputs:[],outputs:[],...fields})

test('shared task has one session, separate links and stable layout across views',{
  skip:process.env.MINDFLOW_DIALOG_TESTS!=='1' && 'Set MINDFLOW_DIALOG_TESTS=1 for Chromium'
},async t=>{
  const browser=await launchChromium()
  t.after(()=>browser.close())
  const p=await browser.newPage({serviceWorkers:'block',viewport:{width:1180,height:755},hasTouch:true})
  p.setDefaultTimeout(3200)
  const writer=task('writer','写入 Overleaf',{parentId:'b',duty:'屏幕控制',offset:{x:14,y:6},updatedAt:Date.now()})
  const page={id:'paper',title:'论文修订',customPage:true,workDir:'/demo/paper',selectedNodeId:'a',
    nodes:[task('a','ReferenceSearch',{offset:{x:8,y:6}}),task('b','ReferenceSearch'),writer,task('c','引用核对')]}
  const snap={pages:[page],activePageId:page.id,selectedNodeId:'a',hubMode:'standalone',plans:[],shelf:[],orcaSessions:[],
    catalog:{projects:[],hosts:[{id:'local',label:'演示工作站',online:true}],models:[{value:'codex::astra',label:'Astra'}]}}
  const errors=[],links=[]
  p.on('pageerror',e=>errors.push(e.message))
  let reject=false
  await p.route('**/*',async route=>{
    const req=route.request()
    if (req.url()==='https://mindflow.invalid/') return route.fulfill({contentType:'text/html',body:html})
    if (!req.url().endsWith('/api/request')) return route.abort()
    const {name,input}=req.postDataJSON()
    let output=snap
    if (name==='mindflow.mutate') {
      if (input.op==='layout') applyLayout(page,input)
      else if (['addParent','removeParent'].includes(input.op)) {
        links.push(input)
        if (reject) return route.fulfill({json:{ok:false,error:'连接未保存'}})
        mutateParents(page,input)
      } else if (!['selectNode','selectPage'].includes(input.op)) errors.push(input.op)
    } else if (name==='mindflow.readChat') output={epoch:'demo',entries:[],state:'done'}
    else if (name!=='mindflow.getSnapshot') errors.push(name)
    return route.fulfill({json:{ok:true,output}})
  })
  const shot=async name=>{
    await p.mouse.move(0,0)
    if (process.env.MF_PARENT_SHOTS) await p.screenshot({path:process.env.MF_PARENT_SHOTS+'/'+name+'.png',animations:'disabled'})
  }
  const card=id=>p.locator('#wf-node-'+id)
  const port=id=>card(id).locator('.link-port')
  const edge=id=>p.locator('path[data-edge-parent="'+id+'"][data-edge-child="writer"]')
  const remove=id=>p.locator('.edge-unlink[data-parent-id="'+id+'"]')
  const drag=async (from,to)=>{
    const a=await port(from).boundingBox(),b=await card(to).boundingBox()
    await p.mouse.move(a.x+a.width/2,a.y+a.height/2)
    await p.mouse.down()
    await p.mouse.move(b.x+b.width/2,b.y+b.height/2,{steps:8})
    await p.mouse.up()
  }
  const inspect=async ids=>{
    for (const id of ids) {
      await edge(id).waitFor({state:'attached'})
      assert.ok(await edge(id).evaluate(path=>path.getTotalLength()>0 && getComputedStyle(path).stroke!=='none'))
    }
    assert.equal(await card('writer').count(),1)
    assert.equal(await p.locator('[data-edge-child=writer]').count(),ids.length)
    assert.equal(writer.orcaSessionId,'mock-writer')
    const rects=[]
    for (const id of ids) {
      const button=remove(id)
      // Only a single, unselected link on a hover-capable device needs disclosure.
      if (ids.length===1 && await p.evaluate(()=>matchMedia('(hover:hover)').matches)) {
        await button.locator('..').hover()
      }
      await button.click({trial:true,timeout:1500})
      const r=await button.boundingBox()
      assert.ok(r.width>0 && rects.every(b=>Math.abs(b.y-r.y)>=r.height || Math.abs(b.x-r.x)>=r.width))
      rects.push(r)
    }
  }
  await p.goto('https://mindflow.invalid/')
  await edge('b').waitFor()
  const before=await card('writer').boundingBox()
  // Enlarge around the card, then check painted size, SVG endpoints and hit targets.
  const center={x:before.x+before.width/2,y:before.y+before.height/2}
  const zoomIn=async ()=>{
    await card('writer').evaluate(el=>{
      const box=el.getBoundingClientRect()
      for (let i=0;i<7;i++) el.dispatchEvent(new WheelEvent('wheel',{
        bubbles:true,ctrlKey:true,deltaY:-1,clientX:box.x+box.width/2,clientY:box.y+box.height/2
      }))
    })
    await p.locator('#zoom-readout').filter({hasText:'140%'}).waitFor()
  }
  await zoomIn()
  const zoomed=await card('writer').boundingBox()
  assert.ok(Math.abs(zoomed.width-before.width*1.4)<1)
  assert.ok(Math.abs(zoomed.x+zoomed.width/2-center.x)<1 && Math.abs(zoomed.y+zoomed.height/2-center.y)<3)
  assert.equal(await p.locator('#canvas-plane').evaluate(el=>Number(getComputedStyle(el).zoom)),1.4)
  await inspect(['b'])
  const checkEndpoint=()=>p.waitForFunction(()=>{
    const box=document.querySelector('#wf-node-writer').getBoundingClientRect()
    const path=document.querySelector('path[data-edge-parent="b"][data-edge-child="writer"]')
    const tip=path.getPointAtLength(path.getTotalLength()).matrixTransform(path.getScreenCTM())
    return Math.abs(tip.x-box.x)<1 && Math.abs(tip.y-box.y-box.height/2)<1
  })
  await checkEndpoint()
  for (const dx of [42,-42]) {
    const r=await card('writer').boundingBox()
    await p.mouse.move(r.x+64,r.y+30)
    await p.mouse.down()
    await p.mouse.move(r.x+64+dx,r.y+30,{steps:5})
    await p.mouse.up()
    // Wait for the saved layout, not the temporary translate3d drag preview.
    await p.waitForFunction(x=>{
      const card=document.querySelector('#wf-node-writer')
      return card.style.transform.startsWith('translate(') && Math.abs(card.getBoundingClientRect().x-x)<1
    },r.x+dx)
    assert.equal(writer.offset.x,dx>0?44:14)
    await checkEndpoint()
  }
  await p.click('[data-action=zoom-reset]')
  assert.deepEqual(await card('writer').boundingBox(),before)
  await drag('a','writer')
  await inspect(['b','a'])
  assert.deepEqual(await card('writer').boundingBox(),before)
  assert.deepEqual(links,[{op:'addParent',pageId:'paper',nodeId:'writer',parentId:'a'}])
  await drag('a','writer')
  await p.locator('#toast').filter({hasText:'已连接'}).waitFor()
  await drag('writer','a')
  await p.locator('#toast').filter({hasText:'循环'}).waitFor()
  assert.equal(links.length,1)
  await p.reload()
  await inspect(['b','a'])
  await shot('two-parents')
  await card('writer').locator('.task-row').click()
  await p.click('#task-details [data-action=task-parents]')
  assert.equal(await p.locator('#pop-menu .parent-link-row').count(),2)
  await p.click('#pop-menu [data-action=visit-parent][data-node-id=a]')
  await p.locator('#task-details .ins-meta-toggle').filter({hasText:'下属 1'}).waitFor()
  await p.click('#ins-close-btn')
  await p.click('[data-overview-tab]')
  await p.waitForSelector('.overview-partition')
  await inspect(['b','a'])
  assert.equal(await card('c').count(),0)
  await shot('overview')
  // Schedule a redraw before the wheel transform in the same frame.
  await p.evaluate(()=>{
    document.querySelector('#theme-toggle-btn').click()
    for (let i=0;i<8;i++) document.querySelector('#stage').dispatchEvent(
      new WheelEvent('wheel',{bubbles:true,ctrlKey:true,deltaY:1,clientX:340,clientY:220}))
  })
  await p.locator('#zoom-readout').filter({hasText:'55%'}).waitFor()
  await checkEndpoint()
  await p.click('[data-action=zoom-reset]')
  await p.evaluate(()=>document.querySelector('#theme-toggle-btn').click())
  await p.click('[data-action=enter-partition-page]')
  await card('c').waitFor()
  assert.deepEqual(await card('writer').boundingBox(),before)
  reject=true
  await drag('c','writer')
  await p.locator('#toast').filter({hasText:'连接未保存'}).waitFor()
  await inspect(['b','a'])
  reject=false
  await port('c').tap()
  await card('writer').locator('.task-row').tap()
  await inspect(['b','a','c'])
  await p.click('[data-action=reset-layout]')
  await p.waitForSelector('#wf-node-writer[style=""]')
  await inspect(['b','a','c'])
  await p.click('#theme-toggle-btn')
  await p.locator('#toast').waitFor({state:'hidden',timeout:5000})
  await shot('auto')
  await card('writer').locator('.shared-parents').tap()
  await p.waitForSelector('#pop-menu .parent-link-row')
  await shot('menu')
  await p.keyboard.press('Escape')
  await p.setViewportSize({width:640,height:640})
  await card('writer').locator('.shared-parents').tap()
  await p.waitForSelector('#pop-menu .parent-link-row')
  await shot('narrow')
  await p.tap('#pop-menu [data-parent-id=a]')
  await p.setViewportSize({width:1180,height:755})
  await edge('a').waitFor({state:'detached'})
  await inspect(['b','c'])
  await zoomIn()
  await inspect(['b','c'])
  await checkEndpoint()
  await remove('b').click()
  await edge('b').waitFor({state:'detached'})
  assert.equal(writer.parentId,'c')
  await edge('c').waitFor({state:'attached'})
  await p.click('[data-action=zoom-reset]')
  await card('writer').locator('.unlink-port').click()
  await edge('c').waitFor({state:'detached'})
  assert.equal(writer.parentId,null)
  assert.deepEqual(links.slice(-3).map(x=>[x.op,x.parentId]),[['removeParent','a'],['removeParent','b'],['removeParent','c']])
  // Unnamed duty and two labels with nearly identical midpoints.
  // A different workspace's card must never acquire a connection from this one.
  writer.parentId='b'
  writer.extraParentIds=['a']
  writer.duty=''
  page.nodes[0].offset={x:0,y:106}
  snap.pages.push({id:'other',title:'另一个工作区',customPage:true,workDir:'/demo/other',
    nodes:[task('foreign','其他任务',{updatedAt:Date.now()})]})
  await p.reload()
  await inspect(['b','a'])
  await p.setViewportSize({width:1280,height:1080})
  await p.click('[data-overview-tab]')
  await card('foreign').waitFor()
  const count=links.length
  await drag('a','foreign')
  await p.locator('#toast').filter({hasText:'同一子项目'}).waitFor()
  assert.equal(links.length,count)
  await remove('a').click()
  await edge('a').waitFor({state:'detached'})
  assert.deepEqual(links.at(-1),{op:'removeParent',pageId:'paper',nodeId:'writer',parentId:'a'})
  assert.deepEqual(errors,[])
})
