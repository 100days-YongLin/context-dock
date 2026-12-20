import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import {readFileSync} from 'node:fs'
import {launchChromium,sampleSnapshot} from '../scripts/check-mindflow-dialogs.mjs'

const read=name=>readFileSync(new URL('../mindflow-ui/'+name+'.js',import.meta.url),'utf8')
const get='mindflow.getAccessMode',set='mindflow.setAccessMode'
function fixture(){
  const node={id:'n',host:'local',runtime:'direct',agent:'antigravity'}
  const page={id:'p',nodes:[node]}
  const snap={hubMode:'local',pages:[page]}
  const ui={snap,inspectorOpen:true,inspectorNodeId:'n'}
  const calls=[],window={}
  window.self=window.top=window
  const c=vm.createContext({window,ui,ICONS:{check:"check"},activePage:()=>page,changingHosts:new Set(),isOrcaFrame:false,
    location:{protocol:'http:',hostname:'127.0.0.1',origin:'http://127.0.0.1:31234'},AbortSignal:{timeout:ms=>ms},
    fetch:async(url,opts)=>{
      const body=JSON.parse(opts.body)
      calls.push({url,opts,body})
      return {ok:true,json:async()=>({ok:true,output:{mode:c.reply || body.input.mode || 'default'}})}
    }})
  const client=read('client'),runtime=read('runtime')
  vm.runInContext(read('navigation').split('  function locateTask')[0]+client.split('  function clientTimeout')[0]+
    client.slice(client.indexOf('  function accessDashboard'))+
    runtime.slice(runtime.indexOf('  async function requestHub'),runtime.indexOf('  /* ================= 全局状态')),c)
  return {c,node,snap,ui,calls}
}

test('access requests use exact local, uncached payloads and verify the result',async()=>{
  const {c,calls}=fixture()
  for(const input of [{mode:'full'}, {mode:'invalid',confirmed:true}, {mode:'default',confirmed:false},
    {mode:'full',confirmed:true,pageId:'p'},null,[]]) await assert.rejects(c.requestHub(set,input),/无效/)
  await assert.rejects(c.requestHub(get,{op:'get'}),/无效/)
  assert.equal(calls.length,0)
  assert.equal((await c.requestHub(get,{})).mode,'default')
  for(const mode of ['full','default']) {
    assert.equal((await c.requestHub(set,{mode,confirmed:true})).mode,mode)
    const {url,opts,body}=calls.at(-1)
    assert.equal(url,'/api/request')
    assert.deepEqual(body,{name:set,input:{mode,confirmed:true}})
    assert.equal(opts.redirect,'error')
    assert.equal(opts.mode,'same-origin')
    assert.equal(opts.cache,'no-store')
    assert.equal(opts.method,'POST')
    assert.equal(opts.headers['Content-Type'],'application/json')
    assert.ok(opts.signal>60000)
  }
  assert.deepEqual(calls[0].body,{name:get,input:{}})
  c.reply='invalid'
  await assert.rejects(c.requestHub(get,{}),/无法确认/)
  c.reply='default'
  await assert.rejects(c.requestHub(set,{mode:'full',confirmed:true}),/无法确认/)
})

test('only the Dashboard success envelope confirms a grant',async()=>{
  const {c}=fixture()
  for(const data of [{mode:'full'},{ok:true,mode:'full'},{ok:'false',output:{mode:'full'}},null]){
    c.fetch=async()=>({ok:true,json:async()=>data})
    await assert.rejects(c.requestHub(set,{mode:'full',confirmed:true}),/无法确认/)
  }
})

test('Orca frames, nonlocal pages, embedded pages and disconnections cannot read or change access',async()=>{
  for(const change of [f=>f.c.isOrcaFrame=true,f=>f.c.window.top={},f=>f.c.location.hostname='remote.invalid',
    f=>f.snap.hubMode='standalone',f=>f.ui.hubDisconnected=true,f=>f.snap.remoteUnavailable=true]){
    const f=fixture()
    change(f)
    assert.equal(f.c.localDirectComposer(),false)
    assert.equal(f.ui.access.settings(),'')
    await assert.rejects(f.c.requestHub(get,{}),/本机/)
    await assert.rejects(f.c.requestHub(set,{mode:'full',confirmed:true}),/本机/)
    assert.equal(f.calls.length,0)
  }
})

test('only an unambiguous local direct target can omit the device qualifier',()=>{
  const {node,c,snap,ui}=fixture()
  assert.equal(c.localDirectComposer(),true)
  node.runtime='orca'
  assert.equal(c.localDirectComposer(),false)
  node.runtime='direct'
  snap.hubMode='remote-bridged'
  snap.hubConfig={workerId:'here',enabled:true}
  assert.equal(c.localDirectComposer(),false)
  node.host='here'
  assert.equal(c.localDirectComposer(),true)
  node.orcaSessionId='s'
  node.sessionHost='there'
  assert.equal(c.localDirectComposer(),false)
  assert.match(ui.access.settings(),/本机所有项目/)
})

test('remote and embedded composers explain local setup without sending access requests',()=>{
  for(const change of [f=>f.c.isOrcaFrame=true,f=>f.c.window.top={},f=>f.c.location.hostname='remote.invalid',
    f=>f.snap.hubMode='standalone',f=>f.ui.hubDisconnected=true]){
    const f=fixture(),chip={dataset:{}}
    change(f)
    const {c,ui,calls}=f
    c.location.hash='#access-settings'
    let html=''
    c.document={getElementById:id=>id==='access-mode'?chip:null}
    c.openModal=value=>{html=value}
    c.formHead=()=>''
    ui.access.sync()
    assert.equal(chip.hidden,false)
    assert.equal(html,'')
    chip.onclick()
    assert.match(html,/输入框旁的「权限」/)
    assert.match(html,/target="_blank" rel="noopener noreferrer"/)
    const port=c.clientLocal(f.snap)?31234:18960
    assert.ok(html.includes('href="http://127.0.0.1:'+port+'/#access-settings"'))
    assert.doesNotMatch(html,/data-access=|setAccessMode/)
    assert.equal(calls.length,0)
  }
})

test('local settings link opens once and never requests a write',async()=>{
  const {c,ui,calls}=fixture()
  const chip={dataset:{}}
  let opens=0
  c.document={getElementById:id=>id==='access-mode'?chip:null}
  c.openModal=()=>opens++
  c.formHead=()=>''
  c.location.hash='#access-settings?mode=full'
  ui.access.sync()
  assert.equal(opens,0)
  c.location.hash='#access-settings'
  ui.access.sync()
  await new Promise(resolve=>setImmediate(resolve))
  ui.access.sync()
  assert.equal(opens,1)
  assert.deepEqual(calls.map(x=>x.body.name),[get])
})

test('an off-device chat labels the setting as local even after a mode was read',async()=>{
  const {c,ui,node,calls}=fixture(),chip={dataset:{}}
  node.host='elsewhere'
  c.document={getElementById:id=>id==='access-mode'?chip:null}
  c.openModal=()=>{}
  c.formHead=()=>''
  ui.access.sync()
  assert.equal(chip.hidden,false)
  chip.onclick()
  await new Promise(resolve=>setImmediate(resolve))
  assert.match(chip.dataset.label,/本机直连.*默认权限/)
  assert.match(chip.title,/其他电脑/)
  assert.deepEqual(calls.map(x=>x.body.name),[get])
})

test('cold and bound direct tasks remain passive across renders until the user opens the selector',async()=>{
  const {c,ui,node,calls}=fixture()
  const chip={dataset:{}}
  c.document={getElementById:id=>id==='access-mode'?chip:null}
  c.openModal=()=>{}
  c.formHead=()=>''
  for(const sid of ['', 'bound', 'another']){
    node.orcaSessionId=sid
    ui.access.sync()
    ui.access.sync()
    assert.equal(chip.dataset.label,'直连权限')
    assert.equal(chip.ariaLabel,'本机直连权限')
    assert.equal(calls.length,0)
  }
  chip.onclick()
  await new Promise(resolve=>setImmediate(resolve))
  ui.access.sync()
  assert.deepEqual(calls.map(call=>call.body.name),[get])
  assert.equal(chip.dataset.label,'默认权限')
})

test('sync and collapsed settings stay passive even after a cancellation or switch',async()=>{
  const {c,ui}=fixture()
  const chip={dataset:{}},retry={},status={},summary={}
  const full={dataset:{access:'full'},isConnected:true,classList:{toggle(){}},setAttribute(){}}
  const disclosure={isConnected:true,open:false,querySelector:()=>summary}
  const panel={querySelectorAll:()=>[full],querySelector:s=>s==='.mini-tool'?retry:status}
  const nodes={'access-mode':chip,'access-disclosure':disclosure,'access-settings':panel}
  c.document={getElementById:id=>nodes[id]}
  const requests=[]
  let deny=true,now=100000
  c.Date={now:()=>now}
  c.requestHub=async name=>{
    requests.push(name)
    if (name===set && deny) throw Error('已取消')
    return {mode:name===set?'full':'default'}
  }
  const tick=async()=>{
    now+=60000
    ui.access.sync()
    await new Promise(resolve=>setImmediate(resolve))
  }
  ui.access.bind()
  await tick()
  assert.equal(chip.dataset.label,'直连权限')
  assert.deepEqual(requests,[])
  disclosure.open=true
  disclosure.ontoggle()
  await tick()
  assert.equal(chip.dataset.label,'默认权限')
  full.onclick()
  await tick()
  await tick()
  assert.equal(chip.dataset.label,'直连权限')
  assert.deepEqual(requests,[get,set])
  deny=false
  await retry.onclick()
  full.onclick()
  await tick()
  disclosure.open=false
  disclosure.ontoggle()
  await tick()
  assert.equal(chip.dataset.label,'完全访问权限')
  assert.deepEqual(requests,[get,set,get,set])
})

test('one click starts the native request directly, timeout and refresh never repeat it',async()=>{
  const {c,ui,calls}=fixture()
  const chip={dataset:{}},retry={},status={}
  const full={dataset:{access:'full'},isConnected:true,classList:{toggle(){}},setAttribute(){}}
  const panel={querySelectorAll:()=>[full],querySelector:s=>s==='.mini-tool'?retry:status}
  c.document={getElementById:id=>({'access-mode':chip,'access-settings':panel})[id]}
  c.askAction=()=>assert.fail('unexpected second confirmation')
  ui.access.bind()
  await retry.onclick()
  let timeout
  const fetch=c.fetch
  c.fetch=(url,opts)=>{
    if (JSON.parse(opts.body).name===get) return fetch(url,opts)
    calls.push({url,opts,body:JSON.parse(opts.body)})
    return new Promise((_,reject)=>{timeout=()=>reject(Object.assign(Error('timeout'),{name:'TimeoutError'}))})
  }
  full.onclick()
  assert.equal(full.disabled,true)
  assert.match(status.textContent,/系统弹窗/)
  full.onclick()
  ui.access.sync()
  timeout()
  await new Promise(resolve=>setImmediate(resolve))
  assert.match(status.textContent,/超时.*重新读取/)
  assert.equal(chip.dataset.label,'直连权限')
  ui.access.sync()
  assert.deepEqual(calls.map(x=>x.body.name),[get,set])
  await retry.onclick()
  assert.deepEqual(calls.map(x=>x.body.name),[get,set,get])
  assert.equal(chip.dataset.label,'默认权限')
})

test('Dashboard changes access without submitting an approval or editing a draft',
  {skip:process.env.MINDFLOW_DIALOG_TESTS!=='1'},async t=>{
  const html=readFileSync(new URL('../mindflow-hub/public/index.html',import.meta.url),'utf8')
  const browser=await launchChromium()
  t.after(()=>browser.close())
  for(const runtime of ['direct','orca']) for(const width of [1440,375]){
    const p=await browser.newPage({serviceWorkers:'block',viewport:{width,height:width===375?667:900}})
    t.after(()=>p.close())
    p.setDefaultTimeout(4500)
    const snap=sampleSnapshot(),page=snap.pages[0],node=page.nodes[0]
    snap.pages=[page];page.nodes=[node];snap.hubMode='local'
    Object.assign(snap.catalog.hosts[0],{directEngines:{antigravity:true},directStatus:{antigravity:'ready'}})
    const question={id:'sample',ordinal:7,questions:[{title:'允许执行？',options:[{label:'允许'}]}]}
    Object.assign(node,{title:'示例',runtime,sessionHost:'local',orcaSessionId:'sample',liveState:'waiting',
      hasPendingQuestion:true,pendingQuestionKey:'sample:7',pendingQuestion:question})
    let mode='default',deny=true,reads=0
    const writes=[],errors=[]
    p.on('pageerror',e=>errors.push(e.message))
    p.on('dialog',async d=>{errors.push('unexpected '+d.type());await d.dismiss()})
    p.on('console',msg=>{if (/content.security.policy/i.test(msg.text())) errors.push(msg.text())})
    await p.route('**/*',r=>{
      const req=r.request()
      if(req.url()==='http://localhost:31234/') return r.fulfill({contentType:'text/html',body:html,
        headers:{'Content-Security-Policy':"default-src 'none'; script-src 'unsafe-inline'; script-src-attr 'none'; style-src 'unsafe-inline'; connect-src 'self'; font-src data:; img-src data: blob:"}})
      if(!req.url().endsWith('/api/request')) return r.abort()
      const {name,input}=req.postDataJSON()
      const reply=output=>r.fulfill({json:{ok:true,output}})
      if(name==='mindflow.getSnapshot'||(name==='mindflow.mutate'&&input.op==='selectNode')) return reply(snap)
      if(name==='mindflow.getHubConfig') return reply({})
      if(name==='mindflow.client') return reply({agents:[],bindings:[]})
      if(name==='mindflow.readChat') return reply({state:'waiting',entries:[],pendingQuestion:question,orcaSessionId:'sample'})
      if(name===get) {reads++;return reply({mode})}
      if(name===set){
        writes.push(input)
        if(deny){deny=false;return r.fulfill({status:403,json:{ok:false,error:'本机用户已取消'}})}
        mode=input.mode
        return reply({mode})
      }
      errors.push(name)
      return r.abort()
    })
    await p.goto('http://localhost:31234/')
    await p.click('#wf-node-source0 .task-row')
    const chip=p.locator('#access-mode')
    await chip.filter({hasText:'直连权限'}).waitFor()
    assert.equal(reads,0)
    await p.fill('#ins-input','保留草稿')
    await p.click('#pending-question-card .question-option')
    await chip.click()
    const panel=p.locator('#access-settings')
    await panel.locator('[data-access=default][aria-pressed=true]').waitFor()
    assert.equal(reads,1)
    assert.match(await panel.innerText(),/本机所有项目.*其他设备.*子任务.*下轮生效/)
    assert.match(await panel.innerText(),/工作区外/)
    assert.match(await panel.innerText(),/Orca 父节点.*所有层级子任务/)
    assert.match(await panel.innerText(),/Orca 会话.*单独管理.*其他电脑/)
    assert.ok(await panel.evaluate(el=>el.scrollWidth<=el.clientWidth+1))
    assert.equal(writes.length,0)
    await panel.locator('[data-access=full]').click()
    await panel.getByText('本机用户已取消').waitFor()
    assert.equal(mode,'default')
    assert.equal(await p.locator('#action-confirm').count(),0)
    assert.equal(reads,1)
    await panel.getByText('重新读取').click()
    await panel.locator('[data-access=full]').click()
    await panel.locator('[data-access=full][aria-pressed=true]').waitFor()
    await p.keyboard.press('Escape')
    await chip.filter({hasText:'完全访问权限'}).waitFor()
    if(runtime==='orca') assert.match(await chip.innerText(),/本机直连/)
    assert.ok(await chip.evaluate(el=>el.querySelector('span').scrollWidth<=el.querySelector('span').clientWidth+1))
    const send=await p.locator('#ins-send-btn').boundingBox()
    assert.ok(Math.abs((await chip.boundingBox()).y-send.y)<8,'permission chip must leave room for send')
    await p.click('#hub-status-btn')
    await p.locator('#access-disclosure summary').waitFor()
    assert.equal(reads,2)
    const read=p.waitForRequest(req=>req.url().endsWith('/api/request') && req.postDataJSON()?.name===get)
    await p.click('#access-disclosure summary')
    await read
    await panel.locator('[data-access=default]').click()
    await panel.locator('[data-access=default][aria-pressed=true]').waitFor()
    await p.keyboard.press('Escape')
    await chip.filter({hasText:'默认权限'}).waitFor()
    assert.equal(await p.inputValue('#ins-input'),'保留草稿')
    assert.equal(await p.getAttribute('#pending-question-card .question-option','aria-pressed'),'true')
    assert.deepEqual(writes,['full','full','default'].map(mode=>({mode,confirmed:true})))
    assert.equal(reads,3)
    if(runtime==='orca' && width===375){
      await p.goto('http://localhost:31234/#access-settings')
      await p.reload()
      await panel.locator('[data-access=default][aria-pressed=true]').waitFor()
      assert.equal(reads,4)
      assert.equal(writes.length,3)
    }
    assert.deepEqual(errors,[])
    await p.close()
  }
})
