import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {launchChromium,sampleSnapshot} from '../scripts/check-mindflow-dialogs.mjs'

const html=readFileSync(new URL('../mindflow-hub/public/index.html',import.meta.url),'utf8')
const opt={skip:process.env.MINDFLOW_DIALOG_TESTS!=='1'}
const signedOut=()=>({username:'',autoConnect:false,running:false,online:false,pageId:'',label:'',error:''})
const secret=' 例子🌱123456 '
async function fixture(t,width=1280) {
  const browser=await launchChromium()
  t.after(()=>browser.close())
  const theme=width===375?'light':'dark'
  const p=await browser.newPage({viewport:{width,height:760},colorScheme:theme,serviceWorkers:'block'})
  p.setDefaultTimeout(6000)
  const snap=sampleSnapshot(),state=signedOut(),calls=[],errors=[]
  snap.hubMode='local'
  const page=snap.pages[0]
  page.title='StarNote <b>草稿</b>'
  const lan={mode:'web',pageId:'',running:false,addresses:[{address:'192.168.1.2',label:'en0'}],devices:[]}
  let fail='',exact=false,expected=secret
  p.on('pageerror',e=>errors.push(e.message))
  await p.addInitScript(theme=>localStorage.setItem('mindflow_theme',theme),theme)
  await p.route('**/*',route=>{
    const req=route.request()
    if (req.resourceType()==='document') return route.fulfill({contentType:'text/html',body:html})
    if (!req.url().endsWith('/api/request')) return route.abort()
    const {name,input}=req.postDataJSON()
    const reply=output=>route.fulfill({json:{ok:true,output}})
    if (name==='mindflow.getSnapshot') return reply(snap)
    if (name!=='mindflow.mobile') return reply({})
    const {password,...safe}=input
    calls.push(safe)
    if (password!==undefined) exact=password===expected
    if (input.op===fail) return route.fulfill({status:400,json:{ok:false,error:'unexpected '+secret}})
    switch(input.op) {
      case 'status':return reply(lan)
      case 'cloudRegister':case 'cloudLogin':
        state.username=input.username.toLowerCase()
        if (input.pageId) Object.assign(state,{running:true,autoConnect:true,pageId:input.pageId,label:page.title})
        break
      case 'cloudStart':Object.assign(state,{running:true,autoConnect:input.remember===true,pageId:input.pageId,label:input.label});break
      case 'cloudStop':delete state.allPages;Object.assign(state,signedOut(),{username:state.username});break
      case 'cloudLogout':delete state.allPages;Object.assign(state,signedOut());break
    }
    if (input.allPages===true) state.allPages=true
    return reply(state)
  })
  const control=op=>p.locator('[data-cloud="'+op+'"]')
  const toggle=()=>p.click('#phone-account-toggle')
  const form=p.locator('#phone-account')
  const capture=async key=>{
    assert.ok(await form.evaluate(el=>el.scrollWidth<=el.clientWidth+1))
    if (process.env.MF_MOBILE_SHOTS) await p.locator('#modal-backdrop').screenshot({
      path:process.env.MF_MOBILE_SHOTS+'/account-'+key+'-'+theme+'.png',animations:'disabled'})
  }
  await p.goto('http://localhost:31572/')
  return {p,state,lan,calls,page,control,toggle,form,capture,fail:op=>{fail=op},expectPassword:value=>{expected=value;exact=false},exact:()=>exact,errors}
}

test('local account credentials, one-click scoped connection and independent stop/logout',opt,async t=>{
  const {p,calls,page,control,toggle,form,capture,fail,exact,errors,state}=await fixture(t)
  await p.click('#mobile-pair-btn')
  await control('cloudLogin').waitFor()
  assert.equal(await p.getAttribute('#mobile-pair-btn','aria-label'),'账号和设备')
  for (const phrase of [page.title,'同一账号','服务器','重启','自动连接']) assert.ok((await form.innerText()).includes(phrase))
  assert.ok(await form.getByRole('radio',{name:'全部画布'}).isChecked())
  assert.match(await form.innerText(),/未来新增/)
  await capture('login')
  const user=p.locator('#phone-account-name'),pass=p.locator('#phone-account-password')
  await user.fill('??')
  await control('cloudLogin').click()
  await user.fill('Example_1')
  await pass.fill('short')
  await control('cloudRegister').click()
  assert.deepEqual(calls.map(c=>c.op),['status','cloudStatus'])
  fail('cloudLogin')
  await pass.fill(secret)
  await pass.press('Enter')
  await p.waitForSelector('#phone-account-notice:not(:empty)')
  assert.ok(exact())
  assert.equal(await pass.inputValue(),'')
  assert.ok(!(await form.innerText()).includes(secret))
  assert.ok(!await p.evaluate(s=>JSON.stringify([localStorage,sessionStorage]).includes(s),secret))
  fail('')
  await pass.fill(secret)
  await control('cloudRegister').evaluate(b=>{b.click();b.click()})
  await control('cloudStop').waitFor()
  for (const op of ['cloudLogin','cloudRegister']) {
    assert.deepEqual(calls.filter(c=>c.op===op),[{op,username:'Example_1',pageId:page.id,allPages:true}])
  }
  assert.ok(!calls.some(c=>c.op==='cloudStart'))
  assert.ok(state.autoConnect && state.running)
  assert.ok(exact())
  assert.equal(await pass.count(),0)
  assert.equal(await form.locator('b').count(),0)
  for (const phrase of [page.title,'同一账号','服务器','重启']) assert.ok((await form.innerText()).includes(phrase))
  assert.equal(await form.getByRole('radio').count(),0)
  assert.equal(await form.locator('.phone-account-scope strong').innerText(),'全部画布')
  await capture('confirm')
  await control('cloudStop').click()
  await control('cloudStart').waitFor()
  assert.ok(!state.running && !state.autoConnect)
  assert.match(await form.innerText(),/已暂停/)
  assert.ok(await form.getByRole('radio',{name:'全部画布'}).isChecked())
  await form.getByRole('radio',{name:'当前画布'}).check()
  assert.doesNotMatch(await form.innerText(),/未来新增/)
  await control('cloudStart').evaluate(b=>{b.click();b.click()})
  await control('cloudStop').waitFor()
  assert.deepEqual(calls.filter(c=>c.op==='cloudStart'),[{op:'cloudStart',pageId:page.id,label:page.title,remember:true}])
  state.online=true
  await form.getByText('已连接',{exact:true}).waitFor()
  await control('cloudStop').click()
  await control('cloudLogout').click()
  await pass.waitFor()
  assert.equal(state.username,'')
  await pass.fill(secret)
  await toggle()
  assert.equal(await pass.count(),0)
  assert.deepEqual(errors,[])
})

test('existing LAN stays available with other canvas shared, uncertain stop is never replayed',opt,async t=>{
  const {p,state,lan,page,control,calls,form,capture,fail,errors}=await fixture(t,375)
  Object.assign(lan,{running:true,mode:'android',pageId:page.id,fp:'a'.repeat(64),expiresAt:Date.now()+900000})
  Object.assign(state,{username:'example',running:true,online:true,label:'另一张画布',pageId:'other'})
  await p.click('#mobile-pair-btn')
  await p.waitForSelector('[data-mobile=stop]')
  await control('cloudStop').waitFor()
  assert.ok(await p.isVisible('[data-mobile=stop]'))
  assert.equal(await control('cloudStart').count(),0)
  assert.ok((await form.innerText()).includes(state.label))
  await capture('running')
  fail('cloudStop')
  await control('cloudStop').click()
  await control('cloudStatus').click()
  await control('cloudStop').waitFor()
  assert.equal(calls.filter(c=>c.op==='cloudStop').length,1)
  await control('cloudLogout').click()
  await control('cloudLogin').waitFor()
  await capture('login')
  assert.ok(await p.isVisible('[data-mobile=stop]'))
  assert.ok(calls.every(c=>c.op!=='stop'))
  assert.deepEqual(errors,[])
})

test('Mac accepts 6–128 Unicode code points including digit sequences and unchanged legacy passwords',opt,async t=>{
  const {p,calls,control,page,expectPassword,exact,errors}=await fixture(t,375)
  await p.click('#mobile-pair-btn')
  const user=p.locator('#phone-account-name'),pass=p.locator('#phone-account-password')
  await user.fill('Demo_6')
  assert.match(await pass.getAttribute('placeholder'),/6–128/)
  for (const [op,value] of [['cloudRegister','12345'],['cloudLogin','🌱'.repeat(5)],['cloudRegister','🌱'.repeat(129)]]) {
    await pass.fill(value)
    await control(op).click()
    assert.match(await p.innerText('#phone-account-notice'),/6–128/)
    assert.ok(!calls.some(c=>c.op===op))
  }
  for (const [op,value] of [['cloudRegister','123456'],['cloudLogin','123456'],
    ['cloudRegister','🌱'.repeat(128)],['cloudLogin',secret]]) {
    await user.fill(value===secret?'Legacy_1':'Demo_6')
    expectPassword(value)
    await pass.fill(value)
    await control(op).click()
    await control('cloudLogout').waitFor()
    assert.equal(calls.at(-1).op,op)
    assert.equal(calls.at(-1).pageId,page.id)
    assert.ok(!calls.some(c=>c.op==='cloudStart'))
    assert.ok(exact())
    await control('cloudLogout').click()
    await pass.waitFor()
  }
  assert.deepEqual(errors,[])
})

test('restored account stays on its original canvas until explicitly paused',opt,async t=>{
  const {p,state,control,calls,form,page,errors}=await fixture(t)
  Object.assign(state,{username:'example',running:true,autoConnect:true,online:true,label:'原画布',pageId:'original'})
  await p.click('#mobile-pair-btn')
  await control('cloudStop').waitFor()
  assert.equal(await form.locator('.phone-account-scope strong').innerText(),'原画布')
  assert.match(await form.innerText(),/自动连接的画布/)
  assert.equal(await form.getByRole('radio').count(),0)
  assert.doesNotMatch(await form.innerText(),/全部画布/)
  await p.keyboard.press('Escape')
  await p.waitForSelector('#modal-backdrop',{state:'hidden'})
  state.running=false
  state.online=false
  state.pageId=state.label=''
  await p.click('#mobile-pair-btn')
  await control('cloudStop').waitFor()
  assert.ok(calls.every(c=>['status','cloudStatus'].includes(c.op)))
  assert.equal(await form.locator('.phone-account-scope strong').innerText(),'正在恢复原画布')
  assert.ok(!(await form.innerText()).includes(page.title))
  await control('cloudStop').click()
  await control('cloudStart').waitFor()
  assert.equal(await form.locator('.phone-account-scope strong').innerText(),page.title)
  assert.ok(!state.autoConnect)
  assert.ok(await form.getByRole('radio',{name:'当前画布'}).isChecked())
  await form.getByRole('radio',{name:'全部画布'}).check()
  assert.match(await form.innerText(),/未来新增/)
  assert.ok(!calls.some(c=>c.op==='cloudStart'))
  await control('cloudStart').click()
  await control('cloudStop').waitFor()
  assert.deepEqual(calls.filter(c=>c.op==='cloudStart'),[{op:'cloudStart',pageId:page.id,remember:true,label:page.title,allPages:true}])
  assert.deepEqual(errors,[])
})

test('overview login never silently selects a canvas',opt,async t=>{
  const {p,control,calls,form,state,errors}=await fixture(t)
  await p.click('[data-overview-tab]')
  await p.click('#mobile-pair-btn')
  await p.fill('#phone-account-name','Demo_6')
  await p.fill('#phone-account-password',secret)
  assert.match(await form.innerText(),/未选择画布/)
  await control('cloudLogin').click()
  await control('cloudLogout').waitFor()
  assert.deepEqual(calls.filter(c=>c.op==='cloudLogin'),[{op:'cloudLogin',username:'Demo_6'}])
  assert.equal(await control('cloudStart').count(),0)
  assert.ok(!state.autoConnect && !state.running)
  assert.deepEqual(errors,[])
})

test('single-canvas login keeps typed credentials and never sends an all-pages grant',opt,async t=>{
  const {p,calls,control,form,page,errors,exact,capture}=await fixture(t,375)
  await p.click('#mobile-pair-btn')
  await p.fill('#phone-account-name','Demo_6')
  await p.fill('#phone-account-password',secret)
  await form.getByRole('radio',{name:'当前画布'}).check()
  assert.doesNotMatch(await form.innerText(),/未来新增/)
  await capture('single')
  await control('cloudLogin').click()
  await control('cloudStop').waitFor()
  assert.ok(exact())
  assert.deepEqual(calls.filter(c=>c.op==='cloudLogin'),[{op:'cloudLogin',username:'Demo_6',pageId:page.id}])
  assert.equal(await form.locator('.phone-account-scope strong').innerText(),page.title)
  assert.deepEqual(errors,[])
})

test('restored all-pages scope survives missing preferred canvas and leaves LAN alone',opt,async t=>{
  const {p,state,calls,control,form,errors}=await fixture(t)
  Object.assign(state,{username:'example',autoConnect:true,allPages:true})
  await p.click('#mobile-pair-btn')
  await control('cloudStop').waitFor()
  assert.equal(await form.locator('.phone-account-scope strong').innerText(),'全部画布')
  assert.match(await form.innerText(),/未来新增/)
  assert.equal(await form.getByRole('radio').count(),0)
  assert.deepEqual(calls,[{op:'status'},{op:'cloudStatus'}])
  assert.deepEqual(errors,[])
})
