import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdirSync,readFileSync} from 'node:fs'
import {launchChromium,sampleSnapshot} from '../scripts/check-mindflow-dialogs.mjs'

const html=readFileSync(new URL('../mindflow-hub/public/index.html',import.meta.url),'utf8')
const shots=process.env.MF_DEVICE_SHOTS
const secret='synthetic-private-token'
const local={id:'local',label:'创作工作站',kind:'local',online:true}
const remote={id:'studio',label:'剪辑室 · 联合编辑小组的工作站',online:true,kind:'worker'}
const placeholder={id:'auto',kind:'placeholder',online:true,label:'占位设备'}

test('device modes, saved settings, connection recovery and optional tools', {
  skip:process.env.MINDFLOW_DIALOG_TESTS!=='1' && 'Set MINDFLOW_DIALOG_TESTS=1 for Chromium'
},async t=>{
  const browser=await launchChromium()
  t.after(()=>browser.close())
  if (shots) mkdirSync(shots,{recursive:true})
  for (const mode of ['local','remote-bridged','standalone','reconnect']) await t.test(mode,async t=>{
    const narrow=mode==='remote-bridged' || mode==='standalone'
    const p=await browser.newPage({serviceWorkers:'block',viewport:narrow?{width:375,height:667}:{width:1440,height:900}})
    p.setDefaultTimeout(5000)
    const failures=[],writes=[]
    t.after(async()=>{await p.close();assert.deepEqual(failures,[])})
    const snap=sampleSnapshot()
    const enabled=mode==='remote-bridged'||mode==='reconnect'
    const cfg={enabled,mode:enabled?'remote-bridged':mode,connected:mode==='remote-bridged',
      hubUrl:enabled?'https://studio.invalid':'',workerName:'剪辑室',workerId:'studio',
      tokenConfigured:enabled,token:secret}
    snap.hubMode=mode==='reconnect'?'local':mode
    snap.remoteUnavailable=mode==='reconnect'
    snap.hubConfig=cfg
    snap.hubHostname='hub.invalid'
    snap.catalog.hosts=mode==='local'?[local,placeholder]:mode==='standalone'?[placeholder]:
      [remote,{...remote,id:'second',label:'共享设备',online:true},{...remote,id:'sleep',label:'备用机',online:false},placeholder]
    snap.deployTargets=[{id:'one',name:'演示站',transport:'ssh',sshTarget:'demo@studio.invalid'}]
    snap.botTargets=[{id:'bot',name:'演示通知',mode:'webhook',maskedToken:'••••abcd',hookToken:secret}]
    let reject=false
    await p.route('**/*',route=>{
      const req=route.request()
      if (req.url()==='https://demo.invalid/') return route.fulfill({contentType:'text/html',body:html})
      if (!req.url().endsWith('/api/request')) return route.abort()
      const {name,input}=req.postDataJSON()
      if (name==='mindflow.setHubConfig') {
        writes.push(input)
        if (reject) return route.fulfill({json:{ok:false,error:'密钥错误 '+secret}})
        if (!input.enabled) {
          snap.remoteUnavailable=false
          snap.hubMode='local'
          snap.catalog.hosts=[local]
          Object.assign(cfg,{enabled:false,mode:'local'})
        }
      } else if (!['mindflow.getSnapshot','mindflow.getHubConfig'].includes(name)) failures.push(name)
      return route.fulfill({json:{ok:true,output:name==='mindflow.getSnapshot'?snap:cfg}})
    })
    p.on('pageerror',e=>failures.push(e.message))
    await p.addInitScript(theme=>{
      localStorage.setItem('mindflow_theme',theme)
      Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>{window.copied=text}}})
    },mode==='local'||mode==='standalone'?'light':'dark')
    const modal=p.locator('#modal-backdrop[open]')
    const open=async()=>{
      await p.click(mode==='reconnect'?'#sync-note [data-action=open-hub-modal]':'#hub-status-btn')
      await modal.locator('.device-manager').waitFor()
    }
    async function check(name) {
      assert.doesNotMatch(await modal.innerHTML(),new RegExp(secret+'|Mac Mini|MacBook Pro|占位设备'))
      assert.ok(await modal.evaluate(el=>[el,...el.querySelectorAll('.mf-body,.mf-foot')].every(x=>x.scrollWidth<=x.clientWidth+1)))
      if (shots) await p.screenshot({path:shots+'/'+name+'.png'})
    }
    await p.goto('https://demo.invalid/')
    await open()
    const summary=await modal.locator('.mf-head').innerText()
    assert.match(summary,({local:/本机直连 · 1 台在线/,'remote-bridged':/已连接 Hub · 2 台在线/,standalone:/独立 Hub · 0 台在线/,reconnect:/正在重连/})[mode])
    assert.equal(await modal.locator('details[open]').count(),0)
    assert.doesNotMatch(await modal.innerText(),/Ubuntu|macOS/)
    await check(mode)
    if (mode==='standalone') {
      assert.equal(await modal.locator('#configure-hub').count(),0)
      assert.equal(await modal.locator('.device-list li').count(),0)
      return
    }
    if (mode==='local') {
      for (const [index,target] of ['[data-action=edit-target]','[data-action=edit-bot]','[data-action=copy-setup]'].entries()) {
        const section=modal.locator('details').nth(index)
        await section.locator('summary').click()
        await section.locator(target).first().waitFor()
        if (index===2) {
          await section.locator(target).last().click()
          const command=await p.evaluate(()=>window.copied)
          assert.match(command,/install-mac-worker/)
          assert.ok(!command.includes(secret))
          await check('platforms')
        }
        await section.locator('summary').click()
      }
    }
    const edit=()=>p.click('#configure-hub')
    await edit()
    assert.equal(await p.inputValue('#hub-token-inp'),'')
    assert.equal(await p.inputValue('#hub-wname-inp'),cfg.workerName)
    await check(mode+'-settings')
    if (mode==='reconnect') {
      await p.click('[data-action=disconnect-remote-hub]')
      await modal.waitFor({state:'hidden'})
      await p.locator('#sync-note').waitFor({state:'hidden'})
      assert.deepEqual(writes,[{enabled:false}])
      assert.match(await p.innerText('#hub-status-btn'),/本机直连/)
      return
    }
    await p.fill('#hub-token-inp','discarded')
    await modal.locator('.mf-foot [data-action=close-modal]').click()
    await open()
    await edit()
    assert.deepEqual(writes,[])
    assert.equal(await p.inputValue('#hub-token-inp'),'')
    const save=()=>p.click('[data-action=save-remote-hub]')
    if (enabled) {
      await p.fill('#hub-wname-inp','合作编辑')
      await save()
      await modal.waitFor({state:'hidden'})
      assert.deepEqual(writes.pop(),{enabled:true,hubUrl:cfg.hubUrl,workerName:'合作编辑'})
      await open()
      await edit()
    }
    await p.fill('#hub-token-inp','credential-for-earlier-address')
    await p.fill('#hub-url-inp','https://other.invalid/')
    assert.equal(await p.inputValue('#hub-token-inp'),'')
    reject=true
    await save()
    await p.locator('#hub-error').filter({hasText:'验证失败'}).waitFor()
    assert.equal(writes[0].token,'')
    assert.equal(await p.inputValue('#hub-url-inp'),'https://other.invalid/')
    await check(mode+'-error')
    reject=false
    await p.fill('#hub-token-inp','new-demo')
    await save()
    await modal.waitFor({state:'hidden'})
    assert.deepEqual(writes[1],{enabled:true,hubUrl:'https://other.invalid',workerName:cfg.workerName,token:'new-demo'})
  })
})
