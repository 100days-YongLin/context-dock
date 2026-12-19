import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import vm from 'node:vm'
import {launchChromium,sampleSnapshot} from '../scripts/check-mindflow-dialogs.mjs'

const source=readFileSync(new URL('../mindflow-ui/navigation.js',import.meta.url),'utf8')
function fixture() {
  const root={id:'root',liveState:'done'}
  const node={id:'child',parentId:'root',liveState:'failed',orcaSessionId:'sample'}
  const page={id:'page',nodes:[root,node]}
  const ui={snap:{pages:[page],plans:[]},busyNodes:new Set(),stoppingNodes:new Set()}
  const ctx=vm.createContext({ui,findHostMeta:()=>({online:true,id:'local'})})
  vm.runInContext(source.split('  function locateTask')[0],ctx)
  return {node,ui,issue:()=>ctx.downstreamBlockers(page,root)[0],status:()=>ctx.cardStatus(node,{online:true},null,page)}
}

test('only known failure categories appear in the parent without leaking payloads',()=>{
  const {node,issue}=fixture()
  for (const [text,label] of [
    ['直连引擎需要身份验证，请先在本机登录引擎','需要登录'],
    ['登录失效，请重新登录','需要登录'],
    ['网络重试失败','网络重试失败'],
    ['There was a network issue connecting to the server','网络连接异常'],
    ['网络重试失败，发送结果未确认','送达未确认']
  ]) {
    node.lastError=text+' token=private'
    assert.equal(issue().reason,'执行失败 · '+label)
    assert.equal(issue().kind,'failed')
  }
  node.lastErrorCode='DIRECT_LOGIN_REQUIRED'
  node.lastError='private'
  assert.equal(issue().reason,'执行失败 · 需要登录')
  node.liveState='done'
  assert.equal(issue(),undefined)
})

test('the scheduler marker never clears a real failure or starts a stopped task',()=>{
  const {node,ui,issue,status}=fixture()
  for (const [reason,label] of [['auth','登录失效'],['network','网络重试失败'],['receipt','回执未确认']]) {
    node.recovery={state:'checking',reason}
    assert.match(issue().reason,/自动核对中/)
    assert.equal(status().state,'failed')
    node.recovery.state='failed'
    assert.ok(issue().reason.includes(label))
    assert.equal(status().state,'failed')
    node.liveState='done'
    assert.notEqual(status().state,'done')
    delete node.recovery
    assert.equal(issue(),undefined)
    node.liveState='failed'
    assert.equal(issue().reason,'执行失败')
  }
  node.recovery={state:'checking',reason:'receipt'}
  ui.stoppingNodes.add(node.id)
  assert.equal(issue().reason,'执行失败')
  ui.stoppingNodes.clear()
  for (const state of ['interrupted','stopped','cancelled']) {
    node.liveState=state
    assert.equal(issue(),undefined)
    assert.equal(status().state,'interrupted')
  }
  node.liveState='done'
  node.recovery={state:'checking',reason:'constructor'}
  assert.equal(issue(),undefined)
  node.recovery={state:'private',reason:'network'}
  assert.equal(issue(),undefined)
})

test('confirmed returns and ownership conflicts supersede a failed receipt check',()=>{
  const {node,issue}=fixture()
  node.recovery={state:'failed',reason:'receipt'}
  node.sessionBlocked=true
  for (const [cause,text] of [['returned','Orca 已退回消息'],['occupied','会话被其他窗口占用']]) {
    node.sessionBlockCause=cause
    node.sessionBlockReason=text
    assert.doesNotMatch(issue().reason,/回执未确认/)
    assert.match(issue().reason,/已暂停派发/)
  }
})

test('scheduler updates reach the parent and drawer without any client dispatch',{
  skip:process.env.MINDFLOW_DIALOG_TESTS!=='1'
},async t=>{
  const browser=await launchChromium()
  t.after(()=>browser.close())
  const html=readFileSync(new URL('../mindflow-hub/public/index.html',import.meta.url),'utf8')
  const snap=sampleSnapshot(),page=snap.pages[0]
  snap.pages=[page]
  page.nodes.length=2
  const [root,child]=page.nodes
  for (const node of page.nodes) Object.assign(node,{title:node===root?'主任务':'路线复核',prompt:'',duty:'',note:'',
    liveState:'done',orcaSessionId:'session-'+node.id,sessionHost:'local'})
  Object.assign(child,{liveState:'failed',lastError:'private',recovery:{state:'checking',reason:'receipt'}})
  const p=await browser.newPage({serviceWorkers:'block',viewport:{width:375,height:720}})
  p.setDefaultTimeout(5000)
  const unexpected=[]
  p.on('pageerror',e=>unexpected.push(e.message))
  await p.route('**/*',route=>{
    const req=route.request()
    if (req.url()==='https://mindflow.invalid/') return route.fulfill({contentType:'text/html',body:html})
    if (!req.url().endsWith('/api/request')) return route.abort()
    const {name,input}=req.postDataJSON()
    const reply=output=>route.fulfill({json:{ok:true,output}})
    if (name==='mindflow.getSnapshot' || (name==='mindflow.mutate' && input.op==='selectNode')) return reply(snap)
    if (name==='mindflow.readChat') {
      const node=page.nodes.find(n=>n.id===input.nodeId)
      return reply({state:node.liveState,orcaSessionId:node.orcaSessionId,entries:[{role:'user',ordinal:1,text:'路线核对'}]})
    }
    unexpected.push(name)
    return route.abort()
  })
  const refresh=()=>p.evaluate(()=>window.dispatchEvent(new Event('online')))
  await p.goto('https://mindflow.invalid/')
  await p.click('#wf-node-'+root.id+' .task-row')
  const strip=p.locator('.downstream-blockers')
  await strip.filter({hasText:'下游自动核对中'}).waitFor()
  assert.doesNotMatch(await strip.innerText(),/private|下游需处理/)
  await p.locator('#inspector').evaluate(el=>Promise.all(el.getAnimations().map(a=>a.finished)))
  assert.match(await p.locator('#notif-btn').getAttribute('aria-label'),/自动核对中/)
  if (process.env.MF_RECOVERY_SHOTS) await p.screenshot({path:process.env.MF_RECOVERY_SHOTS+'/checking.png'})
  child.recovery={state:'failed',reason:'network'}
  await refresh()
  await strip.filter({hasText:'网络重试失败'}).waitFor()
  assert.match(await strip.innerText(),/下游需处理/)
  delete child.recovery
  await refresh()
  await strip.getByText('执行失败',{exact:true}).waitFor()
  child.recovery={state:'checking',reason:'receipt'}
  await refresh()
  await strip.filter({hasText:'自动核对中'}).waitFor()
  await strip.locator('button').click()
  await p.locator('#compose-queue').filter({hasText:'自动核对中'}).waitFor()
  await p.click('[data-turn-op=retry]')
  assert.equal(await p.inputValue('#ins-input'),'')
  child.liveState='done'
  delete child.recovery
  await refresh()
  await p.locator('#compose-queue').waitFor({state:'hidden'})
  await p.locator('.ins-state-badge').filter({hasText:'已完成'}).waitFor()
  child.recovery={state:'checking',reason:'auth'}
  child.liveState='interrupted'
  await refresh()
  await p.locator('#compose-queue').waitFor({state:'hidden'})
  await p.locator('.ins-state-badge').filter({hasText:'已中断'}).waitFor()
  assert.deepEqual(unexpected,[])
})
