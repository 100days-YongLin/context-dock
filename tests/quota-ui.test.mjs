import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {launchChromium,sampleSnapshot} from '../scripts/check-mindflow-dialogs.mjs'

const html=readFileSync(new URL('../mindflow-hub/public/index.html',import.meta.url),'utf8')
const shots=process.env.MF_QUOTA_SHOTS
const now=Date.UTC(2026,11,27,2,30)
const quota=(status,...windows)=>({status,windows,checkedAt:now})
const ready=host=>({host,codex:quota('ready',
  {label:'5 小时',remainingPercent:72,resetsAt:now+7200000},
  {label:'每周',remainingPercent:38,resetsAt:now+86400000}),
  antigravity:quota('ready',{label:'Gemini · 每日',remainingPercent:95,resetsAt:now+36000000},
    {label:'Claude / GPT · 每日',remainingCount:16}),secret:'fixture-private'})

test('quota is an explicit per-device read, isolated from canvas and stale responses',{
  skip:process.env.MINDFLOW_DIALOG_TESTS!=='1' && 'Set MINDFLOW_DIALOG_TESTS=1 for Chromium'
},async t=>{
  const browser=await launchChromium()
  t.after(()=>browser.close())
  for (const mode of ['remote-bridged','local','standalone']) await t.test(mode,async t=>{
    const narrow=mode==='local',width=narrow?320:1040,height=narrow?568:720
    const page=await browser.newPage({viewport:{width,height},timezoneId:'Asia/Shanghai',serviceWorkers:'block'})
    const snap=sampleSnapshot(),calls=[],errors=[]
    t.after(async()=>{await page.close();assert.deepEqual(errors,[])})
    snap.tabLabels={'page:source':'街区漫游指南'}
    snap.hubMode=mode
    snap.hubConfig={enabled:mode==='remote-bridged',connected:true,workerId:'studio',mode}
    snap.catalog.hosts=[{id:'auto',kind:'placeholder',online:true},{id:'local',kind:'local',label:'本机 · 设计工作站',online:true},
      {id:'studio',label:'创意工作站',kind:'worker',online:true},{id:'mini',label:'剪辑室 · 联合工作组的备用执行设备',kind:'worker',online:true},
      {id:'sleep',label:'渲染机',kind:'worker',online:false}]
    for (const p of snap.pages) {
      p.title=p.id==='source'?'城市漫游':'素材整理'
      p.projectHost=narrow?'local':'studio'
      p.nodes.forEach((n,i)=>{n.host=p.projectHost;n.title=['街区漫游指南','资料收集','路线设计','地图绘制','图文排版','校对','发布'][i]})
    }
    page.on('pageerror',e=>errors.push(e.message))
    let respond=ready
    await page.route('**/*',async route=>{
      const req=route.request()
      if (req.url()==='http://127.0.0.1:18960/') return route.fulfill({contentType:'text/html',body:html})
      if (!req.url().endsWith('/api/request')) return route.abort()
      const {name,input}=req.postDataJSON()
      if (name==='mindflow.client' && input.op==='status') return route.fulfill({json:{ok:true,output:{bindings:[]}}})
      if (name==='mindflow.getQuota' || name==='mindflow.getLocalQuota') {
        calls.push(input)
        const data=await respond(input.host,input.agent)
        const output=name==='mindflow.getLocalQuota' && data?{host:data.host,[input.agent]:data[input.agent]}:data
        return route.fulfill({json:output?{ok:true,output}:{ok:false,error:'fixture-private'}})
      }
      if (!['mindflow.getSnapshot','mindflow.getHubConfig'].includes(name)) errors.push(name)
      return route.fulfill({json:{ok:true,output:name==='mindflow.getSnapshot'?snap:snap.hubConfig}})
    })
    await page.addInitScript(theme=>localStorage.setItem('mindflow_theme',theme),narrow?'dark':'light')
    page.setDefaultTimeout(4000)
    await page.goto('http://127.0.0.1:18960/')
    await page.locator('.wf-node').first().waitFor()
    const btn=page.locator('#quota-button'),panel=page.locator('#quota-panel'),host=page.locator('#quota-host')
    const refresh=page.locator('#quota-refresh'),result=page.locator('#quota-results')
    const see=text=>result.getByText(text,{exact:true}).first().waitFor()
    const transform=()=>page.locator('#canvas-plane').evaluate(el=>el.style.transform)
    const start=await transform()
    assert.deepEqual(calls,[])
    const box=await btn.boundingBox()
    assert.ok(box.x>=0 && box.x+box.width<=width)
    await page.mouse.click(box.x+box.width/2,box.y+box.height/2)
    await see('剩余 72%')
    await see('剩余 16 次')
    assert.match(await result.innerText(),/12:30 重置/)
    assert.doesNotMatch(await result.innerText(),/fixture-private/)
    const local=narrow?'local':'studio'
    assert.deepEqual(calls,mode==='standalone'?[{host:'studio'}]:[{host:local,agent:'codex'},{host:local,agent:'antigravity'}])
    assert.equal(await host.locator('option').count(),narrow?1:3)
    assert.ok(await panel.evaluate(el=>[el,...el.querySelectorAll('header,label,#quota-results')].every(x=>x.scrollWidth<=x.clientWidth+1)))
    if (shots) await page.screenshot({path:shots+'/quota-'+mode+'.png'})
    await page.keyboard.press('Escape')
    assert.equal(await panel.isVisible(),false)
    assert.equal(await btn.evaluate(el=>el===document.activeElement),true)
    assert.equal(await transform(),start)
    if (mode==='local') {
      respond=async (host,agent)=>{
        if (agent==='codex') await new Promise(resolve=>setTimeout(resolve,8100))
        return {...ready(host),codex:quota('error')}
      }
      await btn.click()
      await see('剩余 16 次')
      await see('正在查询…')
      await result.getByText('查询失败，请刷新重试').waitFor({timeout:12000})
      await see('剩余 16 次')
      assert.equal(calls.length,4)
      await page.locator('#quota-close').click()
      return
    }
    if (mode!=='remote-bridged') return
    let resume
    respond=(host,agent)=>agent==='antigravity'?new Promise(resolve=>{resume=resolve}):{...ready(host),codex:quota('ready',{label:'每日',remainingPercent:65})}
    await btn.click()
    await see('剩余 65%')
    resume(ready('studio'))
    await see('剩余 16 次')
    respond=(host,agent)=>agent==='codex'?new Promise(resolve=>{resume=resolve}):null
    await refresh.click()
    await see('查询失败，请刷新重试')
    await see('剩余 65%')
    assert.match(await result.innerText(),/刷新中/)
    resume(ready('studio'))
    await see('剩余 72%')
    await page.keyboard.press('Escape')
    let release
    respond=(host,agent)=>agent==='codex'?new Promise(resolve=>{release=resolve}):ready(host)
    await btn.click()
    await see('剩余 16 次')
    await see('正在查询…')
    assert.ok(release && await refresh.isDisabled())
    respond=host=>({host,codex:quota('signed-out'),antigravity:quota('unsupported')})
    await host.selectOption('mini')
    await see('未登录')
    await see('暂不支持查询')
    const late=page.waitForResponse(r=>r.request().postData()?.includes('"host":"studio"'))
    release(ready('studio'))
    await late
    await page.waitForTimeout(80)
    assert.doesNotMatch(await result.innerText(),/72%/)
    await host.selectOption('sleep')
    await see('执行机离线，连接后再查询。')
    assert.equal(calls.length,9)
    respond=()=>ready('studio')
    await host.selectOption('mini')
    await see('无法确认该设备的额度，请刷新重试。')
    respond=()=>null
    await refresh.click()
    await page.waitForFunction(()=>!document.querySelector('#quota-refresh').disabled)
    assert.doesNotMatch(await result.innerText(),/fixture-private/)
    respond=host=>({host,codex:quota('missing'),antigravity:quota('ready',{label:'每日',remainingCount:0},{label:'无效',remainingPercent:110})})
    await refresh.click()
    await see('未安装')
    await see('剩余 0 次')
    assert.doesNotMatch(await result.innerText(),/110/)
    respond=host=>({...ready(host),codex:quota('ready',...Array.from({length:24},(_,i)=>({label:'窗口 '+i,remainingPercent:i})))})
    await refresh.click()
    await see('剩余 23%')
    await result.hover()
    await page.mouse.wheel(0,450)
    await page.waitForFunction(()=>document.querySelector('#quota-results').scrollTop>0)
    assert.equal(await transform(),start)
    await page.mouse.click(950,200)
    assert.equal(await panel.isVisible(),false)
  })
})
