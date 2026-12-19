import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {addWorkspacePage} from '../mindflow-hub/labels.mjs'
import {launchChromium} from '../scripts/check-mindflow-dialogs.mjs'

test('first workspace requires a directory decision and opens an unsent multi-agent draft', {
  skip:process.env.MINDFLOW_DIALOG_TESTS!=='1'
},async t=>{
  const browser=await launchChromium()
  t.after(()=>browser.close())
  const html=readFileSync(new URL('../mindflow-hub/public/index.html',import.meta.url),'utf8')
  const hosts=['local','remote'].map(id=>({id,label:id,online:true,directEngines:{codex:true,antigravity:true}}))
  hosts[0].directStatus={codex:'ready',antigravity:'signed-out'}
  const snap={pages:[],plans:[],hubMode:'local',orcaSessions:[],shelf:[],catalog:{projects:[],models:[],hosts}}
  let id=0
  const seed=({title,workDir,host})=>addWorkspacePage(snap,{workDir},{uid:k=>k+(++id),title,host})
  seed({title:'默认工作区',workDir:'',host:'local'})
  const p=await browser.newPage({viewport:{width:375,height:667},serviceWorkers:'block'})
  p.setDefaultTimeout(4000)
  const writes=[],errors=[]
  p.on('pageerror',e=>errors.push(e.message))
  let pick={cancelled:true}
  await p.route('**/*',r=>{
    const req=r.request()
    if (req.resourceType()==='document') return r.fulfill({contentType:'text/html',body:html})
    if (!req.url().endsWith('/api/request')) return r.abort()
    const {name,input}=req.postDataJSON()
    const reply=output=>r.fulfill({json:{ok:true,output}})
    if (name==='mindflow.getSnapshot') return reply(snap)
    if (name==='mindflow.client') return reply({agents:[],bindings:[]})
    if (name==='mindflow.plan' && input.op==='list') return reply({plans:[],templates:[]})
    if (name==='vault.pickFolder' && input.mode==='folder') return reply(pick)
    writes.push(input)
    if (input.op==='addPage') seed(input)
    return reply(snap)
  })
  await p.goto('http://localhost:31234/')
  await p.click('#tip-next')
  assert.equal(await p.locator('#guide-task,#guide-team').count(),0)
  assert.match(await p.innerText('#guide-agents'),/Codex CLI\s*(?:已检测|目录就绪)[\s\S]*Antigravity CLI\s*未登录/)
  assert.match(await p.innerText('#guide-login'),/登录.*系统账号/)
  assert.match(await p.innerText('#modal-panel'),/读取权限/)
  await p.click('#guide-workspace')
  const dir=p.locator('#custom-ws-dir'),create=p.locator('[data-action=create-custom-page]')
  await dir.press('Enter')
  await create.click()
  assert.match(await p.innerText('#ws-dir-hint'),/请先指定/)
  await dir.fill('/demo/keep')
  await p.click('#ws-pick-dir')
  await p.waitForSelector('#ws-pick-dir:enabled')
  assert.equal(await dir.inputValue(),'/demo/keep')
  pick={cancelled:false,path:'/demo/示例 项目'}
  await p.click('#ws-pick-dir')
  await p.waitForSelector('#ws-pick-dir:enabled')
  assert.equal(await dir.inputValue(),pick.path)
  assert.equal(await p.inputValue('#custom-ws-title'),'示例 项目')
  await p.selectOption('#custom-ws-host','remote')
  assert.ok(await p.isHidden('#ws-pick-dir'))
  assert.equal(await dir.inputValue(),'')
  await p.check('#ws-default-dir')
  assert.match(await p.innerText('#ws-dir-hint'),/默认目录/)
  await p.selectOption('#custom-ws-host','local')
  assert.ok(!await p.isChecked('#ws-default-dir'))
  await p.fill('#custom-ws-title','自定义')
  await p.click('#ws-pick-dir')
  await p.waitForSelector('#ws-pick-dir:enabled')
  assert.deepEqual(writes,[])
  await create.click()
  await p.click('#tip-team')
  await p.click('#guide-team')
  await p.click('[data-p="sequence:dev"]')
  assert.equal(await p.locator('#plan-dialog [data-field=prompt]').count(),3)
  assert.deepEqual(await p.locator('#plan-dialog [data-field=dir]').evaluateAll(els=>els.map(e=>e.value)),Array(3).fill(pick.path))
  assert.deepEqual(writes.map(w=>[w.op,w.title,w.workDir]),[['addPage','自定义',pick.path]])
  assert.deepEqual(errors,[])
})
