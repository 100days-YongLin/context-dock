import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import {readFileSync} from 'node:fs'
import {addWorkspacePage} from '../mindflow-hub/labels.mjs'

const source=name=>readFileSync(new URL('../mindflow-ui/'+name+'.js',import.meta.url),'utf8')
function fixture() {
  const snap={pages:[],hubMode:'local'}
  const seed=title=>addWorkspacePage(snap,{workDir:''},{uid:kind=>kind+'_'+Date.now()+'_'+snap.pages.length,title,host:'local'})
  seed('默认工作区')
  const ui={snap,activeOverview:false,persistedNav:{pageId:snap.activePageId}}
  const elements={},storage=new Map(),requests=[]
  const byId=id=>elements[id]??={dataset:{},isConnected:true}
  const env=vm.createContext({ui,byId,localStorage:{getItem:k=>storage.get(k),setItem:(k,v)=>storage.set(k,v)},
    setTimeout(){},esc:String,ICONS:{flow:'logo',close:'close'},activePage:()=>snap.pages.at(-1),
    location:{protocol:'http:',hostname:'127.0.0.1'},isOrcaFrame:false,
    callHub:async(name,p)=>{requests.push({name,...p});return env.result},
    renderWorkflowTrees(){},modal:{open:true},openModal(){},formHead:()=>'',askAction:async()=>true})
  vm.runInContext(source('client')+'\n'+source('welcome')+'\nthis.guide=welcomeUI',env)
  return {env,byId,snap,seed,requests,client:ui.client,guide:env.guide}
}

test('seeded local workspace with saved navigation starts welcome, then prompts for links and delegation',()=>{
  const {guide,seed,snap,byId}=fixture()
  const tip=byId('mf-tip')
  guide.sync()
  assert.equal(tip.hidden,false)
  assert.match(tip.innerHTML,/欢迎使用.*MindFlow/s)
  assert.match(tip.innerHTML,/示例画布/)
  seed('设计项目')
  guide.sync()
  assert.equal(tip.dataset.stage,'welcome')
  snap.pages[1].nodes.push({id:'task',title:'新任务'})
  guide.sync()
  assert.equal(tip.dataset.stage,'link')
  snap.pages[1].nodes[1].downstreamIds=['output']
  guide.sync()
  assert.equal(tip.dataset.stage,'derive')
  byId('tip-close').onclick()
  guide.sync()
  assert.equal(tip.hidden,true)
})

test('existing sessions skip onboarding without requests',()=>{
  const {snap,guide,byId,requests}=fixture()
  snap.pages[0].nodes[0].orcaSessionId='existing'
  guide.sync()
  assert.equal(byId('mf-tip').hidden,true)
  assert.equal(requests.length,0)
})

test('client status coalesces reads and restores private bindings without editing shared nodes',async()=>{
  const {env,client,snap,requests}=fixture()
  const page=snap.pages[0],node=page.nodes[0],before=JSON.stringify(snap)
  const binding={pageId:page.id,nodeId:node.id,id:'job',sessionId:'private',state:'working',x:240,y:92}
  env.result={ready:true,canApply:false,canUpdate:false,bindings:[binding]}
  await Promise.all([client.read(),client.read()])
  await client.read()
  assert.deepEqual(requests,[{name:'mindflow.client',op:'status'}])
  assert.equal(client.edges(page)[0].parentId,node.id)
  assert.match(client.cards(page),/240px,92px/)
  assert.match(client.button(page,node),/定制中/)
  assert.doesNotMatch(client.cards(page),/private/)
  assert.equal(client.signature(page)[0].sessionId,'private')
  assert.equal(JSON.stringify(snap),before)
  for(const [state,label] of [['failed','定制失败'],['done','已完成'],['unknown','状态未知']]){
    binding.state=state
    assert.ok(client.cards(page).includes(label))
  }
  for(const [hubMode,hostname] of [['standalone','localhost'],['local','external.invalid']]){
    snap.hubMode=hubMode
    env.location.hostname=hostname
    await client.read(true)
    await client.bind(page,node,{x:1,y:2})
    assert.equal(client.cards(page)+client.button(page,node),'')
    assert.equal(requests.length,1)
  }
  for(const op of ['start','verify','update'])assert.ok(env.clientTimeout(op)>=300000)
  assert.deepEqual(['signed-in','signed-out','unknown'].map(env.clientLogin),['已登录','未登录','登录状态未知'])
})

test('preview restrictions, post-build diff, confirmation, version and server summary',async()=>{
  const {env,client,snap,byId}=fixture()
  const page=snap.pages[0],node=page.nodes[0]
  const job={pageId:page.id,nodeId:node.id,id:'job'}
  const status={ready:true,canApply:false,canUpdate:false,bindings:[{...job,state:'done'}],agents:[]}
  const ops=[]
  let verified=false
  env.callHub=async(name,p)=>{
    ops.push({...p})
    if(p.op==='status') return status
    if(p.op==='verify'){verified=true;return {passed:true,summary:'通过'}}
    if(p.op==='diff')return {verified,diff:verified?'built':'raw',files:['ui.js']}
    if(p.op==='checkUpdate')return {available:true,version:'next'}
    return {summary:'请重载后台',needsReload:true}
  }
  const body=byId('client-body')
  body.querySelector=()=>({scrollIntoView(){}})
  const run=async clientOp=>{
    body.onclick({target:{closest:()=>({dataset:{clientOp}})}})
    await new Promise(resolve=>setImmediate(resolve))
  }
  await client.read()
  client.open(page.id,node.id)
  await run('diff');await run('verify');await run('checkUpdate')
  assert.match(body.innerHTML,/built/)
  for(const op of ['apply','update']){
    assert.ok(body.innerHTML.includes('data-client-op="'+op+'" disabled'))
    await run(op)
    assert.ok(!ops.some(p=>p.op===op))
  }
  status.canApply=status.canUpdate=true
  env.askAction=async()=>false
  await run('apply')
  assert.ok(!ops.some(p=>p.op==='apply'))
  env.askAction=async()=>true
  await run('apply')
  assert.deepEqual(ops.find(p=>p.op==='apply'),{op:'apply',...job})
  assert.equal(byId('client-feedback').textContent,'请重载后台')
  await run('checkUpdate');await run('update')
  assert.deepEqual(ops.find(p=>p.op==='update'),{op:'update',version:'next'})
})

test('client selects a local direct model and effort even if the remote host and Orca share its ID',async()=>{
  const {env,client,snap,byId,requests}=fixture()
  const page=snap.pages[0],node=page.nodes[0]
  Object.assign(node,{runtime:'direct',agent:'codex',model:'sample'})
  snap.hubMode='remote-bridged'
  snap.catalog={hosts:[{directModels:{codex:[{id:'remote-only'}]}}]}
  env.result={ready:true,bindings:[{nodeId:node.id,pageId:page.id}],
    agents:[{agent:'codex',model:'sample',login:'signed-in'}],
    directEngines:{codex:true},directStatus:{codex:'ready'},
    directModels:{codex:[{id:'sample',label:'Local model',efforts:['high']}]}}
  const body=byId('client-body')
  body.querySelector=()=>({})
  const model=byId('client-model')
  model.value='2'
  await client.read()
  client.open(page.id,node.id)
  assert.match(body.innerHTML,/value="2" selected.*直连.*Local model/)
  assert.doesNotMatch(body.innerHTML,/remote-only/)
  const strength=byId('client-effort')
  assert.equal(strength.hidden,false)
  assert.match(strength.innerHTML,/high/)
  strength.value='high'
  strength.onchange()
  const prompt=byId('client-prompt')
  prompt.value='调整布局'
  prompt.oninput()
  body.onclick({target:{closest:()=>({dataset:{clientOp:'start'}})}})
  await new Promise(resolve=>setImmediate(resolve))
  const sent=requests.find(r=>r.op==='start')
  assert.equal(sent.runtime,'direct')
  assert.equal(sent.model,'sample')
  assert.equal(sent.effort,'high')
})
