import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {launchChromium,sampleSnapshot} from '../scripts/check-mindflow-dialogs.mjs'

test('shared task materials and plan dependency controls are opt-in on desktop and phone',{
  skip:process.env.MINDFLOW_DIALOG_TESTS!=='1'
},async t=>{
  const browser=await launchChromium()
  t.after(()=>browser.close())
  const html=readFileSync(new URL('../mindflow-hub/public/index.html',import.meta.url),'utf8')
  for (const width of [1280,375]) {
    const p=await browser.newPage({viewport:{width:1280,height:800},serviceWorkers:'block',colorScheme:width===375?'dark':'light'})
    p.setDefaultTimeout(8000)
    const snap=sampleSnapshot()
    snap.catalog.hosts[0].directEngines={codex:true}
    const page=snap.pages[0]
    page.nodes=page.nodes.slice(0,3)
    const [a,b,child]=page.nodes
    for(const [i,n] of page.nodes.entries()) {
      n.title=['方案','评审','汇总'][i]
      n.outputs=[{title:'清单',summary:n.title+'成果'}]
      n.workDir='/demo'
    }
    b.parentId=null
    child.extraParentIds=[b.id]
    page.selectedNodeId=snap.selectedNodeId=child.id
    const writes=[]
    await p.route('**/*',route=>{
      const req=route.request()
      if(req.url()==='https://mindflow.invalid/') return route.fulfill({contentType:'text/html',body:html})
      if(!req.url().endsWith('/api/request')) return route.abort()
      const {name,input}=req.postDataJSON()
      const reply=output=>route.fulfill({json:{ok:true,output}})
      if(name==='mindflow.getSnapshot' || (name==='mindflow.mutate' && input.op==='selectNode')) return reply(snap)
      if(name==='mindflow.plan' && input.op==='list') return reply({plans:[],templates:[]})
      writes.push({name,input})
      return reply({...input.plan,id:'saved',rev:1})
    })
    await p.goto('https://mindflow.invalid/')
    await p.click('.wf-node[data-node-id=source2] .task-row')
    await p.click('[data-action=edit-plan]')
    await p.locator('[data-p=graph]').waitFor()
    await p.setViewportSize({width,height:800})
    await p.click('[data-p=graph]')
    await p.click('[data-p=add]')
    await p.click('[data-p=add]')
    const links=p.locator('input[data-dep]')
    await links.first().click()
    await links.last().click()
    const select=p.locator('[data-field=waitFor]')
    assert.equal(await select.inputValue(),'manual')
    assert.equal(await p.locator('[data-relation="派发"][data-edge-child=source2]').count(),2)
    await select.scrollIntoViewIfNeeded()
    assert.ok(await select.evaluate(el=>el.getBoundingClientRect().right<=innerWidth))
    await select.selectOption('any')
    await p.selectOption('#plan-material',{label:'评审 · 清单'})
    assert.deepEqual(writes,[])
    await p.click('[data-p=save]')
    await p.getByText('已保存草稿',{exact:true}).waitFor()
    assert.equal(writes.length,1)
    assert.equal(writes[0].input.op,'save')
    const join=writes[0].input.plan.steps[2]
    assert.equal(join.waitFor,'any')
    assert.equal(join.deps.length,2)
    assert.deepEqual(join.materials,[{title:'评审 · 清单',body:'评审成果'}])
    await p.close()
  }
})
