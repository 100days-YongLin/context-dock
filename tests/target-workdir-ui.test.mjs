import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {launchChromium,sampleSnapshot} from '../scripts/check-mindflow-dialogs.mjs'

test('cross-device launch directories', {skip:process.env.MINDFLOW_DIALOG_TESTS!=='1'},async t=>{
  const browser=await launchChromium()
  t.after(()=>browser.close())
  const html=readFileSync(new URL('../mindflow-hub/public/index.html',import.meta.url),'utf8')
  async function fixture(t,{direct=true,projects=[],width=1280,needsProject=true}={}) {
    const snap=sampleSnapshot()
    const page=snap.pages[0], node=page.nodes[0]
    page.nodes=[node]
    page.projectHost='source'
    page.workDir='/source/project'
    page.title='示例工作区'
    Object.assign(node,{title:'检查发布说明',host:'remote',launchOptions:{needsProject},prompt:''})
    if (direct) Object.assign(node,{runtime:'direct',agent:'codex',model:'default'})
    snap.catalog.hosts=[{id:'source',online:true,label:'原设备'},
      {id:'remote',online:true,label:'开发机',orcaAvailable:!direct,...(direct && {directEngines:{codex:true}})}]
    snap.catalog.projects=projects
    if (direct) {
      snap.catalog.models=[]
      snap.catalog.hosts.push({...snap.catalog.hosts[1],id:'other',label:'备用机'})
    }
    const context=await browser.newContext({serviceWorkers:'block',viewport:{width,height:width===375?720:900}})
    t.after(()=>context.close())
    const calls=[],errors=[]
    await context.route('**/*',route=>{
      const req=route.request()
      if (req.url()==='http://localhost:31234/') return route.fulfill({contentType:'text/html',body:html})
      if (!req.url().endsWith('/api/request')) return route.abort()
      const {name,input}=req.postDataJSON()
      if (name==='mindflow.mutate' && input.op==='updateNode' && input.host) node.host=input.host
      if (name==='mindflow.runNode') calls.push(input)
      return route.fulfill({json:{ok:true,output:name==='mindflow.plan'?{plans:[]}:snap}})
    })
    const p=await context.newPage()
    p.on('pageerror',e=>errors.push(e.message))
    t.after(()=>assert.deepEqual(errors,[]))
    p.setDefaultTimeout(4000)
    await p.goto('http://localhost:31234/')
    await p.locator('.wf-node .task-row').first().click()
    await p.fill('#ins-input','核对文档')
    async function send() {
      const sent=p.waitForRequest(r=>r.url().endsWith('/api/request') && r.postDataJSON()?.name==='mindflow.runNode')
      await p.click('#ins-send-btn')
      await (await sent).response()
      assert.equal(calls.length,1)
      return calls[0]
    }
    return {p,calls,send}
  }
  const projects=[{hostId:'source',title:'本机',workDir:'/source/project'},{hostId:'remote',title:'示例',workDir:'/srv/example'}]
  await t.test('empty directory catalog still permits a direct launch on narrow screens',async t=>{
    const {p,calls,send}=await fixture(t,{width:375})
    assert.equal(await p.isVisible('#target-project'),false)
    const field=p.locator('#target-workdir')
    for (const value of ['','~/work','relative/project']) {
      await field.fill(value)
      await p.click('#ins-send-btn')
      assert.equal(await p.inputValue('#ins-input'),'核对文档')
      assert.equal(await field.evaluate(el=>el===document.activeElement),true)
      assert.equal(calls.length,0)
    }
    await field.fill('  /srv/docs draft  ')
    assert.equal(await field.evaluate(el=>el.getBoundingClientRect().right<=innerWidth),true)
    if (process.env.MF_DIR_SHOTS) {
      await p.locator('#toast').waitFor({state:'hidden'})
      await p.screenshot({path:process.env.MF_DIR_SHOTS+'/directory.png',animations:'disabled'})
    }
    assert.equal((await send()).targetWorkDir,'/srv/docs draft')
  })
  await t.test('changing devices clears the previous path and suggestions but not the prompt',async t=>{
    const {p}=await fixture(t,{projects})
    await p.fill('#target-workdir','/srv/old')
    await p.click('[data-action=open-host-popover]')
    await p.click('[data-action=pick-node-host][data-host-id=other]')
    await p.locator('#target-directory label').filter({hasText:'备用机'}).waitFor()
    assert.equal(await p.inputValue('#target-workdir'),'')
    assert.equal(await p.locator('#target-directories option').count(),0)
    assert.equal(await p.inputValue('#ins-input'),'核对文档')
  })
  await t.test('only destination projects suggested and an unlisted directory works',async t=>{
    const {p,send}=await fixture(t,{projects})
    assert.deepEqual(await p.locator('#target-directories option').evaluateAll(rows=>rows.map(r=>r.value)),['/srv/example'])
    await p.fill('#target-workdir','D:\\work')
    assert.equal((await send()).targetWorkDir,'D:\\work')
  })
  await t.test('legacy Orca task still requires a listed project',async t=>{
    const {p,calls,send}=await fixture(t,{direct:false,projects})
    assert.equal(await p.isVisible('#target-workdir'),false)
    await p.click('#ins-send-btn')
    assert.equal(calls.length,0)
    await p.selectOption('#target-project','/srv/example')
    assert.equal((await send()).targetWorkDir,'/srv/example')
  })
  await t.test('no directory override when not needed',async t=>{
    const {p,send}=await fixture(t,{needsProject:false})
    assert.equal(await p.isVisible('#target-workdir'),false)
    assert.equal(Object.hasOwn(await send(),'targetWorkDir'),false)
  })
})
