import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {launchChromium,sampleSnapshot} from '../scripts/check-mindflow-dialogs.mjs'

const html=readFileSync(new URL('../mindflow-hub/public/index.html',import.meta.url),'utf8')
const sid='12345678-1234-8abc-8abc-123456789012'
const selected='codex::demo/v2'
test('device-specific direct model controls',{skip:process.env.MINDFLOW_DIALOG_TESTS!=='1'},async t=>{
  const browser=await launchChromium()
  t.after(()=>browser.close())
  async function fixture(t,{width=1440,bound=false,compat,cold=false,large=false,status,notice=false,agy=false}={}) {
    const context=await browser.newContext({serviceWorkers:'block',viewport:{width,height:width===375?740:920},colorScheme:width===375?'light':'dark'})
    t.after(()=>context.close())
    const snap=sampleSnapshot(),page=snap.pages[0],node=page.nodes[0]
    snap.hubMode='local'
    snap.pages=[page];page.nodes=[node];page.projectHost='local';page.workDir='/demo';page.title='发布准备'
    Object.assign(node,{agent:'codex',runtime:'direct',model:'default',title:'验收离线编辑',host:'local',
      orcaSessionId:bound?sid:'',sessionHost:bound?'local':'',liveState:bound?'working':'idle',parentId:null})
    const host={id:'local',label:'开发机',online:true,directEngines:{codex:true,antigravity:true},
      directStatus:{codex:'ready',antigravity:'signed-out'},modelKeys:[selected],
      directModels:{codex:[{id:'demo/v1',label:'Demo V1',efforts:[],isDefault:true},
        {id:'demo/v2',label:'Demo V2',efforts:['medium','high','ultra'],defaultEffort:'medium'}],antigravity:[]}}
    if(large){
      host.directStatus.antigravity='ready'
      host.orcaAvailable=false
      for(const agent of ['codex','antigravity'])host.directModels[agent]=Array.from({length:120},(_,i)=>({
        id:agent+'-'+(i+1),label:'Demo-'+(i+1)+' · '+(agent==='codex'?'Codex':'Antigravity'),efforts:['low','high']
      }))
    }
    snap.catalog.hosts=[host,{...host,id:'remote',label:'第二台设备',directModels:{codex:[],antigravity:[]}}]
    snap.catalog.models=[{agent:'codex',value:selected,model:'demo/v2',label:'Orca Demo V2'}]
    if(compat){
      const key=compat+'::demo'
      Object.assign(node,{runtime:'orca',orcaSessionId:'compat-demo',agent:compat,model:'demo',effort:'high',liveState:'done'})
      host.modelKeys=[key]
      snap.catalog.models=[{value:key,agent:compat,model:'demo',label:'Demo',defaultEffort:'high',
        efforts:['high',{value:'ultra'},'persistent','invalid level','X',null],
        supportedReasoningEfforts:[{reasoningEffort:'persistent'},{reasoningEffort:'future_2'}]}]
    }
    const calls=[],errors=[],refreshes=[]
    if(status) {
      host.directStatus.codex=status
      Object.assign(node,{model:'demo/v2',effort:'high',liveState:'done'})
    }
    const gate={}
    if(agy){
      snap.nativeOnly=true
      Object.assign(node,{agent:'antigravity',model:'demo-agy',effort:'low',liveState:'done'})
    }
    if(notice || agy){
      await context.addInitScript(()=>{
        window.copies=[]
        Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>window.copies.push(text)}})
      })
    }
    if(notice){
      snap.nativeOnly=true
      page.nodes.push({...node,id:'alternate',title:'第二项验收',parentId:node.id,
        orcaSessionId:'22222222-2222-8222-8222-222222222222'})
    }
    if(cold){
      host.directStatus.codex='unknown'
      host.directModels.codex=[]
    }
    await context.route('**/*',async r=>{
      const req=r.request()
      if(req.url()==='http://localhost:31234/')return r.fulfill({contentType:'text/html',body:html})
      if(req.url()!=='http://localhost:31234/api/request')return r.abort()
      const {name,input}=req.postDataJSON()
      const reply=output=>r.fulfill({json:{ok:true,output}})
      if(name==='mindflow.client')return reply({agents:[],bindings:[]})
      if(name==='mindflow.getSnapshot'){
        if(input.forceCatalog) {
          refreshes.push(input.host)
          if(input.host==='local'){
            host.directStatus.antigravity='ready'
            host.directModels.antigravity=[{id:'demo-agy',label:'Demo A',efforts:['low','max']}]
          }
        }
        return reply(snap)
      }
      if(name==='mindflow.readChat'){
        const current=page.nodes.find(n=>n.id===input.nodeId) || node
        return reply({orcaSessionId:current.orcaSessionId || sid,actualModel:agy?'demo-agy':'demo/v1',
          state:current.liveState,entries:[{ordinal:1,role:'assistant',text:'已开始验收'}]})
      }
      if(name==='mindflow.plan' && input.op==='list')return reply({plans:[],templates:[]})
      if(input.op==='selectNode')return reply(snap)
      if((notice || agy) && name==='mindflow.getAccessMode')return reply({mode:'default'})
      calls.push({name,...input})
      if(agy && name==='mindflow.loginDirect')return reply({opened:agy==='opened'})
      if(input.op==='updateNode' && gate.wait)await gate.wait
      if(input.op==='save' || input.op==='generate')return reply({...input.plan,id:'draft',rev:1})
      if(input.op==='updateNode')Object.assign(node,input)
      if(input.op==='addNode'||name==='mindflow.spawnSubagent')page.nodes.push({...input,id:input.nodeId || input.childNodeId,inputs:[],outputs:[],liveState:'idle'})
      return reply(name==='mindflow.spawnSubagent'?{snapshot:snap}:snap)
    })
    const p=await context.newPage()
    p.setDefaultTimeout(4500)
    p.on('pageerror',e=>errors.push(e.message))
    t.after(()=>assert.deepEqual(errors,[]))
    await p.goto('http://localhost:31234/')
    await p.waitForSelector('.wf-node .task-row')
    const shot=async name=>{
      if(process.env.MF_DIRECT_SHOTS)await p.screenshot({path:process.env.MF_DIRECT_SHOTS+'/'+name+'.png',animations:'disabled'})
    }
    return {p,calls,shot,refreshes,host,gate}
  }
  for(const compat of ['codex','antigravity'])await t.test('compatibility catalog levels for '+compat,async t=>{
    const {p,calls}=await fixture(t,{compat,bound:true})
    const codex=compat==='codex'
    const expected=codex?['high','ultra','persistent','future_2']:['high']
    await p.click('#wf-node-source0 .task-row')
    await p.click('#ins-meta .effort-pill')
    assert.deepEqual(await p.locator('#pop-menu [data-effort]').evaluateAll(items=>items.map(el=>el.dataset.effort)),expected)
    if(codex){
      assert.match(await p.innerText('#pop-menu'),/Ultra[\s\S]*Persistent/)
      const ack=p.waitForResponse(r=>r.request().postDataJSON()?.input?.op==='updateNode')
      await p.click('#pop-menu [data-effort=persistent]')
      await (await ack).finished()
      await p.locator('#ins-meta .effort-pill').filter({hasText:'Persistent'}).waitFor()
      assert.equal(calls[0].effort,'persistent')
    }else await p.keyboard.press('Escape')
    await p.click('.zoom-btn[data-action=add-root-task]')
    await p.check('#task-engines [value=orca]')
    assert.deepEqual(await p.locator('#task-effort input').evaluateAll(items=>items.map(el=>el.value)),expected)
    if(codex){
      await p.click('#task-effort label:has([value=ultra])')
      const ack=p.waitForResponse(r=>r.request().postDataJSON()?.input?.op==='addNode')
      await p.click('#save-task')
      await (await ack).finished()
      assert.equal(calls.at(-1).effort,'ultra')
    }else assert.deepEqual(calls,[])
  })
  const astra={id:'gpt-6.3-astra',label:'GPT-6.3-Astra',efforts:['low','medium','high','xhigh','max','ultra','persistent'],defaultEffort:'medium'}
  await t.test('new task keeps persistent across CLI alias, explicit model and refresh',async t=>{
    const {p,host,calls}=await fixture(t,{width:375})
    await p.click('.zoom-btn[data-action=add-root-task]')
    await p.fill('#task-text','离线测试')
    await p.check('#task-engines [value=codex]')
    host.directModels.codex=[{...astra,isDefault:true}]
    await p.click('#refresh-models')
    const option=p.locator('#task-effort label:has([value=persistent])')
    await option.click()
    assert.equal(await p.inputValue('#task-model'),'codex::default')
    await p.selectOption('#task-model','codex::'+astra.id)
    assert.equal(await p.inputValue('#task-effort :checked'),'persistent')
    await p.selectOption('#task-model','codex::default')
    assert.equal(await p.inputValue('#task-effort :checked'),'persistent')
    assert.match(await option.innerText(),/Persistent/)
    await p.click('#save-task')
    await p.waitForSelector('#ins-input')
    const saved=calls.find(c=>c.op==='addNode')
    assert.deepEqual([saved.agent,saved.model,saved.effort],['codex','default','persistent'])
  })
  await t.test('bound chat updates open effort picker and saves only advertised persistent',async t=>{
    const {p,host,calls}=await fixture(t,{bound:true,status:'ready'})
    await p.click('#wf-node-source0 .task-row')
    await p.fill('#ins-input','待写草稿')
    await p.click('#ins-meta .effort-pill')
    const option=p.locator('#pop-menu [data-effort=persistent]')
    assert.equal(await option.count(),0)
    host.directModels.codex[1].efforts.push('persistent')
    await p.evaluate(()=>window.dispatchEvent(new Event('online')))
    await option.waitFor()
    assert.match(await option.innerText(),/Persistent/)
    const saved=p.waitForResponse(r=>r.request().postDataJSON()?.input?.op==='updateNode')
    await option.click()
    await (await saved).finished()
    assert.deepEqual(calls.map(c=>[c.model,c.effort]),[['demo/v2','persistent']])
    await p.locator('#ins-meta .effort-pill').filter({hasText:'Persistent'}).waitFor()
    assert.equal(await p.inputValue('#ins-input'),'待写草稿')
    // A stale snapshot must not silently downgrade a saved choice on reselect.
    host.directModels.codex[1].efforts=['medium','high']
    await p.click('#ins-meta .effort-pill')
    await p.click('#pop-menu [data-action=refresh-models]')
    await p.locator('#pop-menu [data-effort=persistent]').waitFor({state:'detached'})
    await p.keyboard.press('Escape')
    await p.click('#ins-meta [data-action=open-model-popover]')
    await p.click('#pop-menu [data-model="demo/v2"]')
    await p.locator('#ins-meta .effort-pill').filter({hasText:'Persistent'}).waitFor()
    assert.equal(calls.length,1)
    host.directModels.codex[1].efforts.push('persistent')
    await p.click('#ins-meta .effort-pill')
    await p.click('#pop-menu [data-action=refresh-models]')
    await p.locator('#pop-menu [data-effort=persistent].active').waitFor()
    assert.equal(calls.length,1)
  })
  await t.test('CLI default does not borrow another model’s persistent capability',async t=>{
    const {p,host,calls}=await fixture(t,{bound:true})
    host.directModels.codex.push(astra)
    await p.click('#wf-node-source0 .task-row')
    await p.click('#ins-meta [data-action=open-model-popover]')
    await p.click('#pop-menu [data-action=refresh-models]')
    await p.locator('#pop-menu [data-model="'+astra.id+'"]').waitFor()
    await p.keyboard.press('Escape')
    await p.click('#ins-meta .effort-pill')
    assert.match(await p.innerText('#pop-menu'),/Persistent.*GPT-6.3-Astra/)
    assert.equal(await p.locator('#pop-menu [data-effort=persistent]').count(),0)
    assert.deepEqual(calls,[])
  })
  for(const width of [1440,375])await t.test('create, refresh and preserve on device change '+width,async t=>{
    const {p,calls,shot}=await fixture(t,{width})
    await p.click('.zoom-btn[data-action=add-root-task]')
    await p.fill('#task-text','只读检查')
    await p.check('#task-engines [value=antigravity]')
    assert.ok(await p.isDisabled('#run-task'))
    assert.match(await p.innerText('#task-login'),/未登录.*agy/)
    await p.check('#task-engines [value=codex]')
    await p.selectOption('#task-model',selected)
    await p.click('#task-effort label:has([value=ultra])')
    await p.locator('#task-effort').scrollIntoViewIfNeeded()
    assert.ok(await p.locator('#modal-panel').evaluate(el=>el.scrollWidth<=el.clientWidth))
    await shot('direct-form-'+width)
    await p.click('#refresh-models')
    await p.locator('#task-engines label').filter({hasText:/Antigravity.*就绪/}).waitFor()
    await p.selectOption('#task-host','remote')
    assert.equal(await p.inputValue('#task-model'),selected)
    assert.ok(await p.isDisabled('#save-task'))
    await p.selectOption('#task-host','local')
    assert.equal(await p.inputValue('#task-effort :checked'),'ultra')
    await p.click('#save-task')
    await p.waitForSelector('#ins-input')
    const saved=calls.find(c=>c.op==='addNode')
    assert.deepEqual([saved.runtime,saved.agent,saved.model,saved.effort],['direct','codex','demo/v2','ultra'])
  })
  for(const width of [1440,375])await t.test('device before engine, model and effort with two large catalogs '+width,async t=>{
    const {p,shot,calls}=await fixture(t,{width,large:true})
    await p.click('.zoom-btn[data-action=add-root-task]')
    for(const agent of ['codex','antigravity']){
      await p.check('#task-engines [value='+agent+']')
      await p.locator('#task-model').pressSequentially('Demo-120')
      assert.equal(await p.inputValue('#task-model'),agent+'::'+agent+'-120')
    }
    assert.ok(await p.evaluate(()=>{
      const controls=['task-host','task-engines','task-model','task-effort'].map(id=>document.getElementById(id))
      return controls.every((el,i)=>!i || (controls[i-1].compareDocumentPosition(el)&Node.DOCUMENT_POSITION_FOLLOWING) &&
        controls[i-1].getBoundingClientRect().bottom<=el.getBoundingClientRect().top)
    }))
    await p.locator('#task-effort').scrollIntoViewIfNeeded()
    await shot('order-'+width)
    await p.keyboard.press('Escape')
    await p.click('.wf-node .task-row')
    await p.click('#ins-meta [data-action=open-model-popover]')
    const menu=p.locator('#pop-menu')
    assert.equal(await menu.locator('.direct-choice').count(),242)
    await menu.hover()
    await p.mouse.wheel(0,40000)
    await p.waitForFunction(()=>{
      const el=document.querySelector('#pop-menu')
      return el.scrollTop>0 && el.scrollTop+el.clientHeight>=el.scrollHeight-1
    })
    const last=menu.locator('[data-model=antigravity-120]')
    assert.ok(await last.evaluate(b=>{
      const r=b.getBoundingClientRect()
      return r.bottom<=innerHeight && r.top>=0 && b.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))
    }))
    await last.hover()
    await shot('end-'+width)
    const ack=p.waitForResponse(r=>r.request().postDataJSON()?.input?.op==='updateNode')
    await last.click()
    await ack
    assert.equal(calls.find(c=>c.op==='updateNode').model,'antigravity-120')
  })
  await t.test('a cold catalog fills the open menu and manual refresh targets its host',async t=>{
    const {p,host,refreshes,calls}=await fixture(t,{cold:true})
    await p.click('.wf-node .task-row')
    await p.click('#ins-meta [data-action=open-model-popover]')
    const option=p.locator('#pop-menu [data-runtime=direct][data-model="demo/v2"]')
    assert.equal(await option.count(),0)
    host.directModels.codex=[{id:'demo/v2',label:'Demo V2',efforts:['medium','high']}]
    await option.waitFor()
    await p.click('#pop-menu [data-action=refresh-models]')
    await p.locator('#pop-menu .pop-group-label').filter({hasText:/Antigravity.*就绪/}).waitFor()
    await p.locator('#pop-menu [data-model=demo-agy]').waitFor()
    assert.deepEqual(refreshes,['local'])
    assert.deepEqual(calls,[])
  })
  for(const status of ['unknown','signed-out'])await t.test('bound concrete model and effort with a reported catalog, login '+status,async t=>{
    const {p,calls}=await fixture(t,{bound:true,status})
    await p.click('.wf-node .task-row')
    await p.waitForSelector('#ins-messages article.assistant')
    await p.fill('#ins-input','保留在草稿')
    assert.equal(await p.isEnabled('#ins-send-btn'),status==='unknown')
    assert.match(await p.innerText('#relay-note'),status==='unknown'?/登录未确认/:/未登录.*codex login/)
    await p.click('#ins-meta [data-action=open-model-popover]')
    const menu=p.locator('#pop-menu')
    assert.match(await menu.innerText(),status==='unknown'?/登录未确认/:/未登录/)
    if(status==='unknown')assert.ok(await menu.locator('[data-model="demo/v2"]').isEnabled())
    else assert.equal(await menu.locator('[data-runtime=direct]:enabled').count(),0)
    assert.deepEqual(calls,[])
  })
  await t.test('bound model notice requires a confirmed change and stays with its draft',async t=>{
    const {p,calls,shot,gate,host}=await fixture(t,{bound:true,notice:true})
    const draft='只保留在第一个任务的草稿',note=p.locator('#relay-note')
    const model=p.locator('#ins-meta [data-action=open-model-popover]')
    const quiet=async()=>{
      assert.ok(await note.isHidden(),await note.textContent())
      assert.equal(await p.inputValue('#ins-input'),draft)
    }
    const painted=()=>p.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done(true)))))
    const refresh=async()=>{
      const response=p.waitForResponse(r=>r.request().postDataJSON()?.name==='mindflow.getSnapshot')
      await p.evaluate(()=>window.dispatchEvent(new Event('online')))
      await (await response).finished()
      await painted()
    }
    const pick=async(id,effort=false)=>{
      const ack=p.waitForResponse(r=>r.request().postDataJSON()?.input?.op==='updateNode')
      await (effort?p.locator('#ins-meta .effort-pill'):model).click()
      await p.locator('#pop-menu [data-'+(effort?'effort':'model')+'="'+id+'"]').first().click()
      await (await ack).finished()
      await painted()
    }
    await p.click('#wf-node-source0 .task-row')
    await p.waitForSelector('#ins-messages article.assistant')
    await p.fill('#ins-input',draft)
    await quiet()
    await shot('model-initial')
    await refresh()
    await quiet()
    // CLI default is an alias for the same provider model.
    await pick('demo/v1')
    await quiet()
    await pick('demo/v1')
    await quiet()
    let release
    gate.wait=new Promise(resolve=>{release=resolve})
    const request=p.waitForRequest(r=>r.postDataJSON()?.input?.op==='updateNode')
    const changed=pick('demo/v2')
    try{
      await request
      await quiet()
    }finally{release()}
    await changed
    await note.waitFor({state:'visible'})
    assert.match(await note.innerText(),/下条消息使用.*Demo V2/)
    assert.equal(await p.inputValue('#ins-input'),draft)
    await shot('model-changed')
    // The timer must dismiss the notice even without another user action.
    await note.waitFor({state:'hidden',timeout:4500})
    await refresh()
    await quiet()
    await shot('model-expired')
    await pick('high',true)
    assert.equal(calls.at(-1).effort,'high')
    await quiet()
    await pick('demo/v1')
    await note.waitFor({state:'visible'})
    await p.click('#wf-node-alternate .task-row')
    await p.waitForSelector('#ins-meta [data-node-id=alternate]')
    assert.ok(await note.isHidden())
    assert.notEqual(await p.inputValue('#ins-input'),draft)
    await p.click('#wf-node-source0 .task-row')
    await p.waitForSelector('#ins-meta [data-node-id=source0]')
    await quiet()
    host.directModels.codex=host.directModels.codex.filter(m=>m.id!=='demo/v1')
    await refresh()
    await note.waitFor({state:'visible'})
    assert.match(await note.innerText(),/未列出模型.*demo\/v1/)
    assert.ok(await p.isDisabled('#ins-send-btn'))
    assert.equal(await p.inputValue('#ins-input'),draft)
    const copy=note.locator('[data-action=login-direct]')
    assert.equal(await copy.innerText(),'复制登录命令')
    assert.ok(await note.locator('[data-action=refresh-models]').isEnabled())
    await shot('model-missing')
    await copy.click()
    assert.deepEqual(await p.evaluate(()=>window.copies),['codex login'])
    host.directModels.codex.push({id:'demo/v1',label:'Demo V1',efforts:[],isDefault:true})
    await note.locator('[data-action=refresh-models]').click()
    await note.waitFor({state:'hidden'})
    await quiet()
    assert.ok(await p.isEnabled('#ins-send-btn'))
    assert.ok(calls.every(c=>c.name==='mindflow.mutate' && c.op==='updateNode' && c.nodeId==='source0'))
  })
  for(const agy of ['opened','fallback'])await t.test('bound Antigravity login and recheck preserve draft · '+agy,async t=>{
    const {p,calls,refreshes,shot}=await fixture(t,{bound:true,agy})
    const draft='尚未发送的登录恢复草稿',note=p.locator('#relay-note')
    await p.click('#wf-node-source0 .task-row')
    await p.waitForSelector('#ins-messages article.assistant')
    await p.fill('#ins-input',draft)
    assert.match(await note.innerText(),/未登录/)
    assert.ok(await p.isDisabled('#ins-send-btn'))
    assert.deepEqual(calls,[])
    await shot('model-login')
    await note.getByRole('button',{name:'登录 Antigravity'}).click()
    if(agy==='opened')await note.getByText('已打开终端',{exact:true}).waitFor()
    else{
      const copy=note.getByRole('button',{name:'复制登录命令'})
      await copy.waitFor()
      assert.match(await note.innerText(),/未确认终端已打开.*agy login/)
      await shot('model-login-fallback')
      await copy.click()
      assert.deepEqual(await p.evaluate(()=>window.copies),['agy login'])
    }
    assert.deepEqual(refreshes,[])
    await note.getByRole('button',{name:'刷新模型'}).click()
    await note.waitFor({state:'hidden'})
    assert.deepEqual(refreshes,['local'])
    assert.deepEqual(calls,[{name:'mindflow.loginDirect',agent:'antigravity',host:'local'}])
    assert.ok(await p.isEnabled('#ins-send-btn'))
    assert.equal(await p.inputValue('#ins-input'),draft)
    assert.match(await p.innerText('#ins-meta [data-action=open-model-popover]'),/Demo A/)
  })
  await t.test('edit a bound task without changing device or starting another turn',async t=>{
    const {p,calls}=await fixture(t,{bound:true})
    await p.hover('.wf-node')
    await p.click('.wf-node [data-action=edit-task]')
    assert.ok(await p.isDisabled('#task-host'))
    await p.selectOption('#task-model',selected)
    const ack=p.waitForResponse(r=>r.request().postDataJSON()?.input?.op==='updateNode')
    await p.click('#save-task')
    await ack
    assert.deepEqual(calls.map(c=>[c.op,c.runtime,c.agent,c.model]),[['updateNode','direct','codex','demo/v2']])
  })
  await t.test('busy session keeps its engine and actual model, changing next turn never dispatches',async t=>{
    const {p,calls,shot}=await fixture(t,{bound:true})
    await p.click('.wf-node .task-row')
    await p.waitForSelector('#ins-messages article.assistant')
    await p.getByText('实际模型 · demo/v1',{exact:true}).waitFor()
    await p.fill('#ins-input','保留草稿')
    await p.click('#ins-meta [data-action=open-model-popover]')
    assert.equal(await p.locator('#pop-menu [data-agent=antigravity]').count(),0)
    await shot('direct-picker')
    await p.click('#pop-menu [data-model="demo/v2"]')
    await p.click('#ins-meta .effort-pill')
    await p.click('#pop-menu [data-effort=high]')
    await p.getByText('实际模型 · demo/v1',{exact:true}).waitFor()
    assert.equal(await p.inputValue('#ins-input'),'保留草稿')
    assert.deepEqual(calls.map(c=>[c.op,c.model,c.effort]),[['updateNode','demo/v2','medium'],['updateNode','demo/v2','high']])
    await p.click('#task-details [data-action=new-handoff]')
    assert.equal(await p.inputValue('#task-text'),'')
    assert.ok(await p.isEnabled('#task-host'))
  })
  await t.test('spawn uses the selected CLI id, not the matching Orca id',async t=>{
    const {p,calls}=await fixture(t,{bound:true})
    await p.click('.wf-node .task-row')
    await p.click('[data-action=open-spawn-subagent]')
    await p.selectOption('#task-model',selected)
    await p.click('#run-task')
    await p.waitForSelector('#run-task',{state:'hidden'})
    const spawn=calls.find(c=>c.name==='mindflow.spawnSubagent')
    assert.deepEqual([spawn.runtime,spawn.modelQuery,spawn.effort],['direct',selected,'medium'])
  })
  await t.test('plan generation retains the planner and implementation effort',async t=>{
    const {p,calls}=await fixture(t)
    await p.click('.wf-node .task-row')
    await p.click('[data-action=edit-plan]')
    await p.fill('[data-field="p.goal"]','验证分步计划')
    await p.click('[data-p=graph]')
    await p.click('[data-p=quick-generate]')
    await p.selectOption('aside [data-field=model]',selected)
    await p.selectOption('aside [data-field=effort]','high')
    await p.click('[data-p=generate]')
    const response=p.waitForResponse(r=>r.request().postDataJSON()?.input?.op==='generate')
    await p.click('#action-confirm [value=accept]')
    await response
    const generated=calls.find(c=>c.op==='generate')
    assert.equal(generated.plan.steps[0].effort,'high')
    assert.equal(generated.implementEffort,'high')
    assert.equal(generated.implementRuntime,'direct')
  })
  await t.test('quick plan persists effort, graph never replaces unavailable selection',async t=>{
    const {p,calls,shot}=await fixture(t)
    await p.click('.wf-node .task-row')
    await p.click('[data-action=edit-plan]')
    await p.fill('.dispatch-node textarea','只读验收')
    await p.selectOption('.dispatch-node [data-field=model]',selected)
    await p.selectOption('.dispatch-node [data-field=effort]','high')
    await shot('direct-plan')
    await p.click('[data-p=save]')
    await p.getByText('已保存草稿',{exact:true}).waitFor()
    const step=calls.find(c=>c.op==='save').plan.steps[0]
    assert.deepEqual([step.runtime,step.model,step.effort],['direct',selected,'high'])
    await p.click('[data-p=graph]')
    await p.selectOption('aside [data-field=host]','remote')
    assert.equal(await p.inputValue('aside [data-field=model]'),selected)
    assert.match(await p.innerText('aside [data-field=model] option:checked'),/暂不可用/)
  })
})
