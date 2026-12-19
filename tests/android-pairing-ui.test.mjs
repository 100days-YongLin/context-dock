import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {launchChromium,sampleSnapshot} from '../scripts/check-mindflow-dialogs.mjs'

const html=readFileSync(new URL('../mindflow-hub/public/index.html',import.meta.url),'utf8')
const fp='abcd0123ef45'+'6'.repeat(52)
const phones=[{id:'a'.repeat(32),name:'Pixel 9'},{id:'b'.repeat(32),name:'Galaxy S24'}]
const addresses=[{address:'192.168.1.2',label:'en0 · 192.168.1.2'},{address:'10.0.0.3',label:'en1'}]
const idle=()=>({running:false,mode:'web',devices:[],nearby:[],invite:'',fp:'',addresses})
const opt={skip:process.env.MINDFLOW_DIALOG_TESTS!=='1'}

test('Mac Android pairing requires explicit start, verified code and scoped device actions',opt,async t=>{
  const browser=await launchChromium()
  t.after(()=>browser.close())
  for (const [width,theme] of [[1280,'dark'],[1280,'light'],[375,'dark'],[375,'light']]) {
    await t.test(width+' '+theme,async t=>{
      const p=await browser.newPage({viewport:{width,height:width===375?710:860},colorScheme:theme,serviceWorkers:'block'})
      t.after(()=>p.close())
      p.setDefaultTimeout(5000)
      const snap=sampleSnapshot(),state=idle(),calls=[],errors=[]
      snap.hubMode='local'
      snap.pages[0].title='StarNote 发布'
      const pageId=snap.pages[0].id
      p.on('pageerror',e=>errors.push(e.message))
      await p.addInitScript(theme=>{
        localStorage.setItem('mindflow_theme',theme)
        Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>{window.testCopy=text}}})
      },theme)
      await p.route('**/*',route=>{
        const req=route.request()
        if (req.resourceType()==='document') return route.fulfill({contentType:'text/html',body:html})
        if (!req.url().endsWith('/api/request')) return route.abort()
        const {name,input}=req.postDataJSON()
        const reply=output=>route.fulfill({json:{ok:true,output}})
        if (name==='mindflow.getSnapshot') return reply(snap)
        if (name!=='mindflow.mobile') return reply({})
        calls.push(input)
        if (input.op==='start') {
          Object.assign(state,idle(),{running:true,pageId,expiresAt:Date.now()+900000})
          if (input.mode==='android') Object.assign(state,{mode:'android',fp,nearby:phones,address:input.address || addresses[0].address})
          else state.url='http://192.168.1.2:41961/#example'
        }
        if (input.op==='invite') state.invite=input.id
        if (input.op==='approve') state.devices.push({id:input.id,label:state.pending.name,expiresAt:Date.now()+900000})
        if (['reject','approve'].includes(input.op)) {state.pending=null;state.invite=''}
        if (input.op==='revoke') state.devices=state.devices.filter(d=>d.id!==input.id)
        if (input.op==='stop') Object.assign(state,idle(),{pending:null,url:'',address:''})
        return reply(state)
      })
      const control=op=>p.locator('[data-mobile="'+op+'"]')
      const click=op=>control(op).first().click()
      const box=p.locator('#mobile-pair')
      const capture=async key=>{
        assert.ok(await p.locator('#modal-panel').evaluate(el=>[el,el.querySelector('.mf-body')].every(b=>b.scrollWidth<=b.clientWidth+1)))
        if (process.env.MF_MOBILE_SHOTS) await p.locator('#modal-backdrop').screenshot({
          path:process.env.MF_MOBILE_SHOTS+'/android-'+key+'-'+width+'-'+theme+'.png',animations:'disabled'})
      }
      await p.goto('http://localhost:31572/')
      await p.click('#mobile-pair-btn')
      await control('start').waitFor()
      assert.deepEqual(calls,[{op:'status'}])
      assert.equal(await control('android').getAttribute('aria-pressed'),'true')
      assert.ok(await p.isHidden('#mobile-address'))
      await capture('initial')
      if (width===375) {
        await box.locator('summary').click()
        await p.selectOption('#mobile-address','10.0.0.3')
      }
      await click('start')
      await control('invite').first().waitFor()
      assert.deepEqual(calls[1],{op:'start',trustedLan:true,pageId,mode:'android',...(width===375?{address:'10.0.0.3'}:{})})
      assert.equal(await box.locator('.pair-fp code').innerText(),'ABCD0123EF45')
      assert.ok(await p.isHidden('#pair-help code'))
      await capture('nearby')
      await p.click('#pair-help summary')
      await capture('help')
      await click('copy-ip')
      assert.equal(await p.evaluate(()=>window.testCopy),state.address)
      await p.click('#pair-help summary')
      await p.keyboard.press('Escape')
      await p.waitForSelector('#modal-backdrop',{state:'hidden'})
      await p.click('#mobile-pair-btn')
      await control('invite').first().waitFor()
      assert.equal(calls.filter(c=>c.op==='start').length,1)
      await click('invite')
      await p.getByText('已邀请',{exact:true}).waitFor()
      assert.equal(state.invite,phones[0].id)
      state.pending={id:'claim',name:phones[0].name,code:'482916'}
      state.devices=[{id:'other',label:'Pixel 8',expiresAt:Date.now()+600000}]
      await click('status')
      await control('approve').waitFor()
      assert.equal(await box.locator('.mobile-check b').innerText(),'482 916')
      assert.equal(await box.locator('.pair-fp code').innerText(),'ABCD0123EF45')
      assert.ok(!calls.some(c=>c.op==='approve'))
      await p.waitForSelector('#toast',{state:'hidden'})
      await capture('confirm')
      await click('approve')
      await control('revoke').last().waitFor()
      await control('revoke').last().click()
      await p.waitForFunction(()=>document.querySelectorAll('[data-mobile=revoke]').length===1)
      assert.deepEqual(calls.filter(c=>c.id).map(c=>[c.op,c.id]),[['invite',phones[0].id],['approve','claim'],['revoke','claim']])
      state.pending={id:'stranger',name:'<img src=x onerror=alert(1)>',code:'123456'}
      state.fp='bad'
      await click('status')
      await box.getByText(/无法核对配对信息/).waitFor()
      assert.equal(await box.locator('img').count(),0)
      assert.ok(await control('approve').isDisabled())
      await click('reject')
      await control('reject').waitFor({state:'hidden'})
      Object.assign(state,{fp,address:'192.168.0.86',pending:{id:'expired',name:'Expired',code:'123456'},expiresAt:Date.now()+900})
      await click('status')
      await control('approve').waitFor()
      await box.getByText(/配对请求已过期/).waitFor()
      assert.equal(await control('approve').count(),0)
      assert.equal(await control('copy-ip').count(),0)
      Object.assign(state,{pending:null,fp,nearby:[],invite:'',discoveryError:'检查局域网权限',devices:[],expiresAt:Date.now()-1})
      await click('status')
      await box.getByText(/发现已到期/).waitFor()
      assert.equal(await control('invite').count(),0)
      await click('stop')
      await click('web')
      await click('start')
      await p.waitForSelector('.mobile-qr svg')
      await click('copy')
      assert.equal(await p.evaluate(()=>window.testCopy),state.url)
      await click('stop')
      await control('android').waitFor()
      await p.keyboard.press('Escape')
      assert.deepEqual(errors,[])
    })
  }
})
