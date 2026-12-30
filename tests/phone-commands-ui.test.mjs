import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {launchChromium,sampleSnapshot} from '../scripts/check-mindflow-dialogs.mjs'

const shell=readFileSync(new URL('../mindflow-hub/public/index.html',import.meta.url),'utf8')
const phone=readFileSync(new URL('../context-dock-plugin/src/mobile.html',import.meta.url),'utf8')
const sid='12345678-1234-8abc-8abc-123456789012'
const shot=async(p,name)=>{
  if (process.env.MF_MOBILE_SHOTS) await p.screenshot({path:process.env.MF_MOBILE_SHOTS+'/'+name+'.png',animations:'disabled'})
}

test('isolated mobile pairing, conversation and native command UI',{skip:process.env.MINDFLOW_DIALOG_TESTS!=='1'},async t=>{
  const browser=await launchChromium()
  t.after(()=>browser.close())
  async function fixture(t,{mobile=false,hub=false,width=mobile?375:1440,agent='codex',running=false,question=null,
    preview=false,localHistory=false,catalog,commands=['goal','compact','unsafe'],claim=false,light=false,ttl=900000,empty=false,stopTurnId}={}) {
    const context=await browser.newContext({serviceWorkers:'block',viewport:{width,height:width===375?730:880},
      colorScheme:light?'light':'dark',hasTouch:mobile,isMobile:mobile})
    t.after(()=>context.close())
    const snap=sampleSnapshot(),page=snap.pages[0],node=page.nodes[0]
    snap.hubMode=hub?'standalone':'local'
    if (preview || localHistory) {
      snap.hubMode='remote-bridged'
      snap.hubConfig={localChatPreview:true,localChatHistory:localHistory,workerId:localHistory?'desk':'local',connected:true}
    }
    snap.pages=[page];page.nodes=[node];page.title='StarNote · 版本发布';snap.tabLabels={}
    Object.assign(snap.catalog.hosts[0],{label:'演示 Mac',directCommandCatalog:{codex:catalog},directEngines:{codex:true,antigravity:true}})
    Object.assign(node,{parentId:null,title:'离线编辑验收',runtime:'direct',agent,model:'default',host:'local',stopTurnId,
      prompt:'',note:'',orcaSessionId:sid,liveState:question?'waiting':running?'working':'done',hasPendingQuestion:!!question})
    if (localHistory) {
      node.host=node.sessionHost='desk'
      snap.catalog.hosts[0].id='desk'
    }
    const chat={state:node.liveState,commands,pendingQuestion:question,orcaSessionId:sid,
      entries:[{ordinal:1,role:'user',text:'检查离线保存'},{ordinal:2,role:'assistant',text:'已通过 8 项检查。还有 1 项待确认。'}]}
    const pairing={running:false,addresses:[{address:'10.0.0.2',label:'en1'},{address:'192.168.8.2',label:'en0 · 192.168.8.2'}],devices:[]}
    if (empty) pairing.addresses=[]
    const calls=[],errors=[]
    const flags={approved:false,revoked:false,offline:false,rejected:false}
    await context.route('**/*',r=>{
      const req=r.request(),path=new URL(req.url()).pathname
      if (path==='/' && req.resourceType()==='document') return r.fulfill({contentType:'text/html',body:mobile?phone:shell})
      if (flags.offline || !['/pair','/api/request'].includes(path)) return r.abort()
      const body=req.postDataJSON()
      if (path==='/pair') {
        calls.push(body)
        return r.fulfill({json:body.op==='claim'?{ok:true,id:'claim',code:'614208'}:flags.rejected?{ok:true,state:'rejected'}:
          {ok:true,state:flags.approved?'approved':'pending',...(flags.approved && {remainingMs:ttl})}})
      }
      if (flags.revoked) return r.fulfill({status:401,json:{ok:false}})
      const {name,input}=body
      const reply=output=>r.fulfill({json:{ok:true,output,...(mobile && {remainingMs:ttl})}})
      if (name==='mindflow.client') return reply({agents:[],bindings:[]})
      if (name==='mindflow.readLocalChat') return flags.disk(input,reply,chat)
      if (name==='mindflow.getSnapshot' && flags.hubDown) return r.abort()
      if (name==='mindflow.getSnapshot' || input.op==='selectNode') return reply(snap)
      if (name==='mindflow.readChat') {
        if (flags.history) return flags.history(input,reply,chat)
        return reply(chat)
      }
      calls.push({name,...input})
      if (name==='mindflow.mobile') {
        if (input.op==='start') Object.assign(pairing,{pageId:input.pageId,running:true,url:'http://192.168.8.2:32100/#demo',expiresAt:Date.now()+120000})
        if (input.op==='reject') pairing.pending=null
        if (input.op==='approve') {pairing.pending=null;pairing.devices=[{id:input.id,label:'手机 · 4208',expiresAt:Date.now()+900000}]}
        if (input.op==='revoke') pairing.devices=[]
        if (input.op==='stop') pairing.running=false
        return reply(pairing)
      }
      if (name==='mindflow.runNode' && flags.dropReceipt) {
        flags.offline=true
        return r.abort()
      }
      if (name==='mindflow.runNode') return reply(snap)
      if (name==='mindflow.stopNode') return reply({snapshot:snap,mode:'requested'})
      return r.abort()
    })
    const p=await context.newPage()
    p.setDefaultTimeout(5000)
    p.on('pageerror',e=>errors.push(e.message))
    t.after(()=>assert.deepEqual(errors,[]))
    await p.goto((mobile?'http://phone.invalid/':hub?'https://hub.invalid/':'http://localhost:31234/')+(claim?'#demo':''))
    async function open() {
      await p.click(mobile?'#list button':'.wf-node .task-row')
      await p.waitForSelector(mobile?'#messages .assistant':'#ins-messages article.assistant')
    }
    return {p,calls,pairing,flags,open,node,chat}
  }

  for (const width of [1440,375]) await t.test('local opt-in and scoped management '+width,async t=>{
    const {p,calls,pairing}=await fixture(t,{width})
    await p.click('#mobile-pair-btn')
    const click=op=>p.click('[data-mobile='+op+']')
    await p.waitForSelector('#mobile-address')
    assert.deepEqual(calls.map(c=>c.op),['status'])
    assert.equal(await p.inputValue('#mobile-address'),'192.168.8.2')
    await shot(p,'start-'+width)
    await click('start')
    await p.waitForSelector('.mobile-qr svg')
    assert.deepEqual(calls[1],{name:'mindflow.mobile',op:'start',address:'192.168.8.2',pageId:'source',trustedLan:true})
    assert.ok(!(await p.innerText('#mobile-pair')).includes('#demo'))
    await shot(p,'qr-'+width)
    pairing.pending={id:'claim',code:'614208'};pairing.url=''
    await p.getByText('614208').waitFor()
    await shot(p,'approve-'+width)
    await click('approve')
    await click('revoke')
    await click('stop')
    await p.waitForSelector('#mobile-address')
    assert.deepEqual(calls.filter(c=>c.id).map(c=>[c.op,c.id]),[['approve','claim'],['revoke','claim']])
    await p.keyboard.press('Escape')
    await p.waitForSelector('#modal-backdrop',{state:'hidden'})
  })

  await t.test('no LAN address keeps pairing off and rejection allows a new ticket',async t=>{
    const {p,calls,pairing}=await fixture(t,{empty:true})
    await p.click('#mobile-pair-btn')
    await p.getByText(/没有可用的局域网地址/).first().waitFor()
    assert.equal(await p.locator('[data-mobile=start]').count(),0)
    pairing.addresses=[{address:'10.0.0.2',label:'en1'}]
    await p.click('[data-mobile=status]')
    await p.click('[data-mobile=start]')
    await p.waitForSelector('.mobile-qr')
    pairing.pending={id:'stranger',code:'215417'};pairing.url=''
    await p.click('[data-mobile=reject]')
    await p.click('[data-mobile=start]')
    await p.waitForSelector('.mobile-qr')
    assert.deepEqual(calls.filter(c=>c.op!=='status').map(c=>c.op),['start','reject','start'])
  })
  await t.test('local desktop fills sparse pages and keeps reading when the Hub drops',async t=>{
    const {p,flags,open}=await fixture(t,{localHistory:true,running:true})
    let remote=0,older=0,missing=false
    flags.history=(_,reply)=>{remote++;return reply({state:'offline',entries:[]})}
    flags.disk=(input,reply,chat)=>{
      assert.equal(input.sessionHost,'desk')
      if (missing) return reply({local:false})
      const base={local:true,agent:'codex',state:'working',epoch:'e',orcaSessionId:sid,updatedAt:Date.now()}
      if (input.cursor) {
        older++
        return reply({...base,entries:chat.entries,cursor:null})
      }
      return reply({...base,cursor:{epoch:'e',before:3},entries:[
        {ordinal:3,role:'assistant',text:flags.hubDown?'断线后新增回复':'本机回复'}]})
    }
    await open()
    await p.getByText('本机回复').first().waitFor()
    assert.equal(remote,0)
    assert.equal(older,1)
    flags.hubDown=true
    await p.getByText('断线后新增回复').first().waitFor({timeout:9000})
    await p.waitForTimeout(2200)
    missing=true
    await p.waitForTimeout(2200)
    assert.match(await p.innerText('#ins-messages'),/已通过 8 项检查/)
    assert.match(await p.innerText('#ins-messages'),/断线后新增回复/)
    assert.equal(remote,0)
    assert.equal(older,1)
  })
  await t.test('local transcript displays while Hub read is blocked and Hub then reconciles',async t=>{
    const {p,open,flags}=await fixture(t,{preview:true})
    let release,remote=false
    const blocked=new Promise(resolve=>{release=resolve})
    flags.history=async(input,reply,chat)=>{
      if (input.localPreview) return reply({...chat,preview:true,updatedAt:Date.now()})
      remote=true
      await blocked
      return reply({...chat,entries:[...chat.entries,{ordinal:3,role:'assistant',text:'服务端已更新'}]})
    }
    try {
      await open()
      assert.ok(remote)
      assert.ok(await p.getByText('已通过 8 项检查。',{exact:false}).first().isVisible())
    } finally { release() }
    await p.getByText('服务端已更新').first().waitFor()
  })
  await t.test('slow Hub keeps streaming local updates across an offline archive until recovery',async t=>{
    const {p,open,flags,calls}=await fixture(t,{preview:true,running:true})
    let release,local=0,online=false
    const gate=new Promise(resolve=>{release=resolve})
    flags.history=async(input,reply,chat)=>{
      if (input.localPreview) {
        local++
        return reply({...chat,epoch:'a',preview:true,updatedAt:local,entries:local===1?chat.entries:
          [...chat.entries,{ordinal:3,role:'assistant',text:'本机新增回复'}]})
      }
      await gate
      if (!online) return reply({...chat,state:'offline',epoch:'a',updatedAt:1,entries:[]})
      return reply({...chat,state:'done',epoch:'a',updatedAt:100,entries:[...chat.entries,
        {ordinal:3,role:'assistant',text:'本机新增回复'},{ordinal:4,role:'assistant',text:'已完成同步'}]})
    }
    try {
      await open()
      await p.getByText('本机新增回复').first().waitFor()
    } finally { release() }
    await p.getByText(/设备离线 · 显示已读取/).first().waitFor()
    assert.equal(await p.getByText('本机新增回复').count(),1)
    online=true
    await p.getByText('已完成同步').first().waitFor()
    assert.equal(await p.getByText(/设备离线 · 显示已读取/).count(),0)
    assert.equal(calls.filter(c=>c.name==='mindflow.runNode').length,0)
  })
  await t.test('missed first echo is rechecked promptly without resending',async t=>{
    const {p,open,flags,calls}=await fixture(t)
    await open()
    let reads=0
    flags.history=(input,reply,chat)=>reply(++reads===1?chat:
      {...chat,entries:[...chat.entries,{ordinal:3,role:'user',text:'测试回显'}]})
    await p.fill('#ins-input','测试回显')
    await p.click('#ins-send-btn')
    await p.waitForSelector('[data-await-echo]',{timeout:1500})
    await p.waitForSelector('[data-await-echo]',{state:'hidden',timeout:1000})
    assert.equal(calls.filter(c=>c.name==='mindflow.runNode').length,1)
    assert.ok(reads>=2)
  })
  await t.test('Codex uses current device commands over stale history and filters invalid entries',async t=>{
    const {p,open,calls}=await fixture(t,{catalog:['mcp','hooks','plugins','mcp',null,'<img>','/status','foo bar','future-command']})
    await open()
    await p.click('#open-commands')
    assert.deepEqual(await p.locator('#command-menu code').allTextContents(),['/mcp','/hooks','/plugins','/future-command'])
    await p.fill('#ins-input','/future-')
    assert.deepEqual(await p.locator('#command-menu code').allTextContents(),['/future-command'])
    await p.fill('#ins-input','/goal')
    await p.click('#ins-send-btn')
    await p.getByText(/未提供该指令/).first().waitFor()
    assert.equal(calls.length,0)
    await p.fill('#ins-input','/mcp')
    const sent=p.waitForRequest(req=>req.postDataJSON()?.name==='mindflow.runNode')
    await p.click('#ins-send-btn')
    assert.equal((await sent).postDataJSON().input.promptOverride,'/mcp')
  })
  await t.test('empty Codex device report overrides older history',async t=>{
    const {p,open}=await fixture(t,{catalog:[]})
    await open()
    await p.click('#open-commands')
    await p.getByText('当前没有可用指令').waitFor()
  })
  for (const mobile of [false,true]) await t.test('older device uses Codex history or help only '+mobile,async t=>{
    const {p,open,chat}=await fixture(t,{mobile,commands:['plugins','mcp','hooks','plugins']})
    await open()
    const field=mobile?'#text':'#ins-input',items=mobile?'#commands code':'#command-menu code'
    await p.fill(field,'/')
    assert.deepEqual(await p.locator(items).allTextContents(),['/plugins','/mcp','/hooks'])
    chat.commandsKnown=false
    await p.reload()
    await open()
    await p.fill(field,'/')
    assert.deepEqual(await p.locator(items).allTextContents(),['/help'])
  })
  await t.test('desktop slash button offers native goal controls and preserves drafts',async t=>{
    const {p,open,calls}=await fixture(t,{hub:true})
    await open()
    const input=p.locator('#ins-input'), menu=p.locator('#command-menu')
    await p.click('#open-commands')
    assert.deepEqual(await menu.locator('code').allTextContents(),['/goal 目标内容','/goal','/goal pause','/goal resume','/goal clear','/compact'])
    await menu.getByText('查看当前目标').click()
    assert.equal(await input.inputValue(),'/goal')
    await input.fill('完成回归测试')
    await p.click('#open-commands')
    await input.press('Escape')
    assert.equal(await input.inputValue(),'完成回归测试')
    await p.click('#open-commands')
    await menu.getByText('将草稿设为目标').click()
    assert.equal(await input.inputValue(),'/goal 完成回归测试')
    assert.equal(calls.length,0)
    const sent=p.waitForRequest(req=>req.postDataJSON()?.name==='mindflow.runNode')
    await input.press('Enter')
    assert.equal((await sent).postDataJSON().input.promptOverride,'/goal 完成回归测试')
  })
  await t.test('running Codex session offers pause only',async t=>{
    const {p,open,calls}=await fixture(t,{hub:true,running:true})
    await open()
    await p.click('#open-commands')
    assert.deepEqual(await p.locator('#command-menu code').allTextContents(),['/goal pause'])
    await p.click('#command-menu button')
    assert.equal(await p.inputValue('#ins-input'),'/goal pause')
    assert.equal(calls.length,0)
  })
  await t.test('Hub commands use the selected session only, prefill without sending, and leave paths alone',async t=>{
    const {p,open,calls}=await fixture(t,{hub:true,commands:['goal','compact','unsafe','mcp']})
    await open()
    assert.ok(await p.isHidden('#mobile-pair-btn'))
    await p.fill('#ins-input','/')
    assert.deepEqual(await p.locator('#command-menu code').allTextContents(),['/goal','/compact'])
    await shot(p,'commands')
    await p.press('#ins-input','Enter')
    assert.equal(await p.inputValue('#ins-input'),'/goal ')
    assert.equal(calls.length,0)
    await p.press('#ins-input','Escape')
    await p.fill('#ins-input','/usage')
    await p.click('#ins-send-btn')
    await p.getByText(/未提供该指令/).first().waitFor()
    assert.equal(calls.length,0)
    await p.fill('#ins-input','/tmp/demo.md')
    assert.ok(await p.isHidden('#command-menu'))
    const posted=p.waitForRequest(req=>req.postDataJSON()?.name==='mindflow.runNode')
    await p.press('#ins-input','Enter')
    assert.equal((await posted).postDataJSON().input.promptOverride,'/tmp/demo.md')
  })
  await t.test('PC Escape never stops; only intentional shortcuts and buttons pin the displayed turn',async t=>{
    const {p,open,node,calls}=await fixture(t,{hub:true,running:true,stopTurnId:'a'.repeat(64)})
    await open()
    const input=p.locator('#ins-input')
    await input.focus()
    await input.dispatchEvent('keydown',{key:'Escape',isComposing:true,bubbles:true})
    assert.equal(await p.locator('#inspector.closed').count(),0)
    await input.press('Escape')
    await p.waitForSelector('#inspector.closed',{state:'attached'})
    assert.deepEqual(calls,[])
    await open()
    await input.focus()
    await input.evaluate(el=>{
      const key={bubbles:true,cancelable:true,code:'Period',key:'>',ctrlKey:true,shiftKey:true}
      for(const extra of [{isComposing:true},{repeat:true},{keyCode:229}]){
        el.dispatchEvent(new KeyboardEvent('keydown',{...key,...extra}))
      }
      const event=new KeyboardEvent('keydown',key)
      event.preventDefault()
      el.dispatchEvent(event)
      const modal=document.createElement('dialog')
      document.body.append(modal)
      modal.show()
      el.focus()
      el.dispatchEvent(new KeyboardEvent('keydown',key))
      modal.remove()
    })
    await input.fill('/')
    await p.waitForSelector('#command-menu')
    await input.press('Control+Shift+Period')
    await input.press('Escape')
    await p.waitForSelector('#command-menu',{state:'hidden'})
    assert.deepEqual(calls,[])
    await input.fill('保留草稿')
    for (const stopSource of ['keyboard','button']) {
      const receipt=p.waitForResponse(r=>r.request().postDataJSON()?.name==='mindflow.stopNode',{timeout:3500})
      if (stopSource==='keyboard') await input.press('Control+Shift+Period')
      else await p.click('#ins-stop-btn')
      await receipt
      await p.waitForFunction(()=>!document.querySelector('#ins-stop-btn').disabled)
      assert.deepEqual(calls.shift(),{name:'mindflow.stopNode',pageId:'source',nodeId:node.id,
        expectedSessionId:sid,expectedStopTurnId:node.stopTurnId,stopSource})
      assert.equal(await input.inputValue(),'保留草稿')
    }
    assert.deepEqual(calls,[])
  })
  await t.test('running Codex goal pause never goes to queue or prompt',async t=>{
    const {p,open,calls}=await fixture(t,{running:true})
    await open()
    await p.fill('#ins-input','/goal pause')
    assert.equal(await p.getAttribute('#ins-send-btn','aria-label'),'暂停目标')
    assert.ok(await p.isHidden('#ins-steer-btn'))
    await p.press('#ins-input','Enter')
    await p.press('#ins-input','Enter')
    await p.waitForFunction(()=>document.querySelector('#ins-input').value==='')
    await p.waitForTimeout(150)
    assert.deepEqual(calls.map(c=>c.name),['mindflow.runNode'])
    assert.equal(calls[0].promptOverride,'/goal pause')
    assert.equal(calls[0].steer,true)
    assert.ok(calls[0].requestId)
  })
  for (const mobile of [true,false]) await t.test('Antigravity offers advertised commands and never accepts pause '+mobile,async t=>{
    const {p,calls,open}=await fixture(t,{mobile,agent:'antigravity',commands:['goal','status','skills','model','usage','private']})
    await open()
    const input=mobile?'#text':'#ins-input',menu=mobile?'#commands':'#command-menu'
    await p.fill(input,'/')
    assert.deepEqual(await p.locator(menu+' code').allTextContents(),['/goal','/status','/skills','/model','/usage'])
    await p.fill(input,'/model demo')
    await p.click(mobile?'#send':'#ins-send-btn')
    await p.getByText(/仅 .*goal 支持参数/).first().waitFor()
    await p.fill(input,'/goal pause')
    await p.click(mobile?'#send':'#ins-send-btn')
    await p.getByText(/需要具体目标/).first().waitFor()
    assert.equal(calls.length,0)
  })
  for (const mobile of [false,true]) await t.test('undiscovered Antigravity exposes no commands '+mobile,async t=>{
    const {p,calls,open}=await fixture(t,{mobile,agent:'antigravity',commands:[]})
    await open()
    const field=mobile?'#text':'#ins-input'
    await p.fill(field,'/')
    assert.deepEqual(await p.locator(mobile?'#commands code':'#command-menu code').allTextContents(),[])
    await p.fill(field,'/compact')
    await p.click(mobile?'#send':'#ins-send-btn')
    await p.getByText(/未提供/).first().waitFor()
    assert.equal(calls.length,0)
  })
  await t.test('direct turn completion does not assert goal success',async t=>{
    const {p,open,chat}=await fixture(t,{hub:true})
    chat.entries[0].text='/goal check'
    chat.entries[1].text='目标状态 · 受阻'
    await open()
    assert.match(await p.innerText('.ins-state-badge'),/本轮结束/)
    assert.match(await p.innerText('#ins-messages'),/目标状态 · 受阻/)
  })
  await t.test('rejected pairing clears the original code',async t=>{
    const {p,calls,flags}=await fixture(t,{mobile:true,claim:true})
    flags.rejected=true
    await p.getByText(/电脑已拒绝/).first().waitFor()
    assert.equal(await p.textContent('#code'),'')
    assert.deepEqual(calls.map(c=>c.op),['claim','poll'])
  })
  await t.test('phone pairing, capability discovery, explicit send and revocation',async t=>{
    const {p,calls,flags,open}=await fixture(t,{mobile:true,claim:true,commands:['goal','compact','status','help']})
    await p.getByText('614208').waitFor()
    assert.equal(new URL(p.url()).hash,'')
    await shot(p,'phone-code')
    flags.approved=true
    await p.waitForSelector('#list button')
    await shot(p,'phone-list')
    await open()
    await p.fill('#text','/')
    await shot(p,'phone-commands')
    await p.setViewportSize({width:375,height:390})
    await p.waitForFunction(()=>document.querySelector('#text').getBoundingClientRect().bottom<=390)
    await shot(p,'phone-short')
    assert.equal(await p.evaluate(()=>document.body.scrollWidth<=innerWidth),true)
    await p.locator('#commands button').first().click()
    await p.fill('#text','/goal 验证离线保存')
    await p.press('#text','Enter')
    assert.equal(calls.filter(c=>c.name).length,0)
    await p.click('#send')
    await p.getByText(/请求已提交/).waitFor()
    const [send]=calls.filter(c=>c.name)
    assert.equal(send.name,'mindflow.runNode')
    assert.equal(send.promptOverride,'/goal 验证离线保存')
    assert.equal(send.expectedSessionId,sid)
    assert.ok(send.requestId)
    flags.revoked=true
    await p.getByText('连接已结束').waitFor()
    assert.doesNotMatch(await p.textContent('main'),/离线编辑验收|检查离线保存|614208/)
  })
  await t.test('mobile approval targets original question and running tasks block normal sends',async t=>{
    const question={id:'one',questions:[{title:'是否允许访问演示目录？',options:[{label:'拒绝'},{label:'允许一次'}]}]}
    const {p,calls,open}=await fixture(t,{mobile:true,question,light:true})
    await open()
    assert.ok(await p.isHidden('#send'))
    await p.getByRole('button',{name:'拒绝'}).click()
    await shot(p,'phone-approval')
    await p.getByRole('button',{name:'提交答复'}).click()
    await p.getByText(/已请求答复/).waitFor()
    assert.deepEqual(calls.map(c=>[c.questionId,c.expectedSessionId,c.answerQuestion]),[['one',sid,true]])
  })
  await t.test('phone stops a running session without queueing a message',async t=>{
    const {p,calls,open}=await fixture(t,{mobile:true,running:true})
    await open()
    await p.fill('#text','草稿')
    assert.ok(await p.isDisabled('#send'))
    p.once('dialog',d=>d.accept())
    await p.click('#stop')
    await p.waitForFunction(()=>!document.querySelector('#stop').disabled)
    assert.deepEqual(calls.map(c=>[c.name,c.expectedSessionId]),[['mindflow.stopNode',sid]])
    assert.equal(await p.inputValue('#text'),'草稿')
  })
  await t.test('closed listener masks the conversation until reads succeed again',async t=>{
    const {p,open,flags}=await fixture(t,{mobile:true})
    await open()
    flags.offline=true
    await p.getByText(/检查 Mac 或重新扫码/).waitFor({timeout:4000})
    assert.ok(await p.isHidden('#messages'))
    assert.ok(await p.isHidden('header'))
    await shot(p,'phone-disconnected')
    flags.offline=false
    await p.click('#retry')
    await p.waitForSelector('#messages .assistant')
    flags.offline=true
    assert.ok(await p.evaluate(()=>{
      window.dispatchEvent(new Event('pagehide'))
      window.dispatchEvent(new PageTransitionEvent('pageshow',{persisted:true}))
      return document.querySelector('#messages').hidden
    }))
    await p.getByText(/检查 Mac 或重新扫码/).waitFor()
  })
  await t.test('missing mobile receipt masks content, keeps the draft and never resends',async t=>{
    const {p,open,flags,calls}=await fixture(t,{mobile:true})
    await open()
    flags.dropReceipt=true
    await p.fill('#text','核对投递')
    await p.click('#send')
    await p.locator('#hint').filter({hasText:/操作未确认.*检查 Mac/}).waitFor()
    assert.ok(await p.isHidden('#messages'))
    flags.offline=false
    await p.click('#retry')
    await p.waitForSelector('#messages .assistant')
    assert.match(await p.innerText('#notice'),/操作未确认/)
    assert.equal(await p.inputValue('#text'),'核对投递')
    assert.equal(calls.filter(c=>c.name==='mindflow.runNode').length,1)
  })
  await t.test('approval replaces running notice',async t=>{
    const {p,open,chat}=await fixture(t,{mobile:true,running:true})
    await open()
    await p.getByText(/任务运行中/).waitFor()
    chat.pendingQuestion={id:'two',questions:[{title:'是否继续？',options:[{label:'拒绝'}]}]}
    await p.click('#refresh')
    await p.waitForSelector('#approval')
    assert.doesNotMatch(await p.innerText('main'),/任务运行中/)
  })
  await t.test('on resume, stale authorization clears before network access',async t=>{
    const {p,open,flags}=await fixture(t,{mobile:true})
    await open()
    flags.offline=true
    await p.getByText(/检查 Mac 或重新扫码/).waitFor()
    assert.ok(await p.isHidden('#send'))
    await p.evaluate(()=>{
      const future=Date.now()+910000
      Date.now=()=>future
      document.dispatchEvent(new Event('visibilitychange'))
    })
    await p.getByText('连接已结束').waitFor()
    assert.equal(await p.textContent('#messages'),'')
  })
  await t.test('phone clears content on local expiry even when disconnected',async t=>{
    const {p,open,flags}=await fixture(t,{mobile:true,ttl:1700})
    await open()
    flags.offline=true
    await p.getByText('连接已结束').waitFor()
    assert.equal(await p.innerText('#messages'),'')
    assert.equal(await p.innerText('#list'),'')
  })
})
