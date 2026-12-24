import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {createBotService,inboxBindings,pinInboxSession,publicBots} from '../mindflow-hub/feishu-bot.mjs'
import {mutateResources,taskInputs} from '../mindflow-hub/team.mjs'

const app={name:'Example',mode:'app',appId:'cli_demo',appSecret:'mock_private_key',chatId:'oc_group'}
const grant={...app,inboxEnabled:true,connectDirection:'upstream',connectToTaskId:'a',pageId:'p',
  allowedOpenIds:['ou_first','ou_second','ou_first'],presetPrompt:'Fixture only'}
function fixture(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'mf-inbox-grants-'))
  t.after(()=>fs.rmSync(dir,{force:true,recursive:true}))
  const file=path.join(dir,'secrets')
  const node=id=>({id,agent:'codex',runtime:'direct',host:'mac-mini',inputs:[]})
  const page={id:'p',nodes:[node('a'),node('b')]}
  const state={activePageId:'p',pages:[page,{id:'other',nodes:[node('a')]}],botTargets:[]}
  const service=createBotService({file,read:()=>state,fetcher:()=>assert.fail('unexpected network')})
  let serial=0
  const uid=()=> 'res_'+(++serial)
  const save=data=>service.mutate(state,'upsertBotTarget',data,uid)
  const remove=botId=>service.mutate(state,'removeBotTarget',{botId},uid)
  const live=()=>inboxBindings(state,file)
  const graph=(op,input)=>mutateResources(page,op,input,uid,()=>assert.fail('unexpected selection'),[],state.botTargets)
  return {file,state,page,save,remove,live,graph}
}

test('explicit app grants survive reload without exposing credentials or creating task inputs',t=>{
  const {state,file,page,save,live}=fixture(t)
  save(grant)
  const [{id,inboxEnabled,allowedOpenIds}]=publicBots(state)
  assert.equal(inboxEnabled,true)
  assert.deepEqual(allowedOpenIds,['ou_first','ou_second'])
  assert.equal(fs.statSync(file).mode&0o777,0o600)
  assert.doesNotMatch(JSON.stringify([state,publicBots(state)]),/mock_private|appSecret|inboxGrant/)
  assert.deepEqual(page.nodes[0].upstreamIds,[page.nodes[2].id])
  assert.deepEqual(taskInputs(page,page.nodes[0]),[])
  assert.equal(page.nodes[0].downstreamIds,undefined)
  assert.deepEqual(inboxBindings(structuredClone(state),file),[{id,appId:app.appId,appSecret:app.appSecret,
    inboxMode:'text',chatId:app.chatId,pageId:'p',nodeId:'a',allowedOpenIds,presetPrompt:grant.presetPrompt}])
  allowedOpenIds.push('ou_third')
  live()[0].allowedOpenIds.push('ou_third')
  assert.equal(live()[0].allowedOpenIds.length,2)
  save({botId:id,name:'Edited'})
  assert.equal(live().length,1)
  save({...grant,botId:id,appSecret:'',allowedOpenIds:['ou_second']})
  assert.deepEqual(live()[0].allowedOpenIds,['ou_second'])
  assert.equal(page.nodes.length,3)
})

test('application, single chat, explicit allowlist, upstream edge and direct pinned Codex are mandatory',t=>{
  const {state,file,page,save,live}=fixture(t)
  for (const patch of [{mode:'webhook',hookToken:'fixture'},{chatId:'oc_a,oc_b'},{chatId:'ou_person'},
    {allowedOpenIds:[]},{allowedOpenIds:['*']},{allowedOpenIds:['ou_a',null]},{allowedOpenIds:'ou_a'},
    {allowedOpenIds:['ou_mock_private_key']},{allowedOpenIds:undefined},{inboxEnabled:'true'},
    {inboxEnabled:undefined},{connectDirection:undefined},{connectDirection:'downstream'},{connectToTaskId:''},
    {connectToTaskId:'missing'},{pageId:'missing'}]) assert.throws(()=>save({...grant,...patch}))
  for (const patch of [{host:'auto'},{host:'local'},{host:''},{agent:'antigravity'},{runtime:'orca'},
    {orcaSessionId:'legacy'},{sessionHost:'other'},{launchedHost:'other'},{executionTarget:{}},
    {executionUnconfirmed:true},{readOnly:true},{kind:'resource'},{planId:'plan'}]) {
    const task=page.nodes[0]
    page.nodes[0]={...task,...patch}
    assert.throws(()=>save(grant))
    page.nodes[0]=task
  }
  assert.equal(fs.existsSync(file),false)
  assert.deepEqual(state.botTargets,[])
  assert.deepEqual(live(),[])
})

test('downstream links and imported or tampered public state cannot mint or broaden a grant',t=>{
  const {state,page,file,save,graph,live}=fixture(t)
  save({...app,connectToTaskId:'a'})
  const id=state.botTargets[0].id,resourceId=page.nodes[2].id
  assert.deepEqual(live(),[])
  assert.throws(()=>graph('linkResource',{direction:'upstream',resourceId,taskId:'a',...grant}))
  assert.throws(()=>graph('addResourceNode',{...grant,resourceType:'feishu-bot',botId:id}))
  const fake=structuredClone(state)
  Object.assign(fake.botTargets[0],{inboxEnabled:true,allowedOpenIds:['ou_first']})
  fake.pages[0].nodes[0].upstreamIds=[resourceId]
  assert.deepEqual(inboxBindings(fake,file),[])
  save({...grant,botId:id,appSecret:''})
  assert.equal(page.nodes.length,3)
  assert.deepEqual(page.nodes[0].downstreamIds,[resourceId])
  for (const mutate of [
    (b,n)=>b.allowedOpenIds.push('ou_extra'), b=>b.chatId='oc_other', b=>b.appId='cli_other',
    b=>b.presetPrompt='changed', (b,n)=>n.host='macbook-pro', (b,n)=>n.agent='antigravity',
    (b,n)=>n.executionPending=true, (b,n,p)=>p.nodes[1].upstreamIds=[resourceId],
    (b,n,p)=>{n.upstreamIds=[];p.nodes[1].upstreamIds=[resourceId]},
    (b,n,p)=>p.nodes[2].id='replacement', (b,n,p)=>p.archived=true,
    (b,n,p)=>p.nodes.push({...n}), (b,n,p)=>p.id='another'
  ]) {
    const copy=structuredClone(state)
    mutate(copy.botTargets[0],copy.pages[0].nodes[0],copy.pages[0])
    assert.deepEqual(inboxBindings(copy,file),[])
  }
  assert.throws(()=>save({botId:id,allowedOpenIds:['ou_new']}))
  assert.equal(live().length,1)
  save({botId:id,inboxEnabled:false,allowedOpenIds:[],connectDirection:'upstream'})
  assert.deepEqual(live(),[])
  assert.deepEqual(page.nodes[0].upstreamIds,[])
  assert.deepEqual(page.nodes[0].downstreamIds,[resourceId])
})

test('one route per app and chat, one upstream per bot, removal and unlink revoke immediately',t=>{
  const {state,page,file,save,remove,graph,live}=fixture(t)
  save(grant)
  const botId=state.botTargets[0].id,resourceId=page.nodes[2].id
  const before=fs.readFileSync(file)
  for (const patch of [{connectToTaskId:'b'},{botId,connectToTaskId:'b'},{botId,pageId:'other'},
    {chatId:'oc_different',appSecret:'mock_different_key'}]) assert.throws(()=>save({...grant,...patch}))
  assert.deepEqual(fs.readFileSync(file),before)
  assert.equal(live().length,1)
  save({...grant,chatId:'oc_different',connectToTaskId:'b'})
  assert.equal(live().length,2)
  graph('unlinkResource',{resourceId,taskId:'a',direction:'upstream'})
  assert.equal(publicBots(state)[0].inboxEnabled,false)
  assert.equal(state.botTargets[0].inboxEnabled,false)
  assert.deepEqual(state.botTargets[0].allowedOpenIds,[])
  assert.deepEqual(live().map(b=>b.chatId),['oc_different'])
  assert.throws(()=>graph('linkResource',{resourceId,taskId:'b',direction:'upstream'}))
  save({...grant,botId,connectToTaskId:'b'})
  assert.equal(live().length,2)
  graph('deleteNode',{nodeId:resourceId})
  assert.equal(live().length,1)
  remove(state.botTargets[1].id)
  assert.deepEqual(page.nodes[1].upstreamIds,[])
  assert.deepEqual(live(),[])
  remove(botId)
  assert.deepEqual(JSON.parse(fs.readFileSync(file)),{})
})

test('a missing, linked, exposed or corrupt private grant never yields a route',t=>{
  const {state,file,save,live}=fixture(t)
  save(grant)
  assert.equal(live().length,1)
  assert.deepEqual(inboxBindings(state,file+'.missing'),[])
  fs.symlinkSync(file,file+'.link')
  assert.deepEqual(inboxBindings(state,file+'.link'),[])
  fs.linkSync(file,file+'.hard')
  assert.deepEqual(live(),[])
  fs.unlinkSync(file+'.hard')
  fs.chmodSync(file,0o644)
  assert.deepEqual(live(),[])
  assert.throws(()=>save({name:'Other',hookToken:'fixture_webhook'}),/凭据/)
  assert.equal(fs.statSync(file).mode&0o777,0o644)
  fs.chmodSync(file,0o600)
  fs.writeFileSync(file,'{')
  assert.deepEqual(live(),[])
})

const deep={...grant,inboxMode:'mindflow',confirmMindflow:true}
const sid='12345678-1111-8111-8111-111111111111'
const different='12345678-1111-8111-8111-111111111112'
const workspace={workDir:'/fixture/group',workDirHost:'mac-mini',accessLimit:'default'}

test('pre-mode authorizations remain text and every deep save requires explicit consent',t=>{
  const {page,state,file,save,live}=fixture(t)
  Object.assign(page.nodes[0],workspace)
  assert.throws(()=>save({...app,inboxMode:'mindflow'}),/确认/)
  save(grant)
  const botId=state.botTargets[0].id
  delete state.botTargets[0].inboxMode
  assert.equal(publicBots(state)[0].inboxMode,'text')
  assert.equal(live()[0].inboxMode,'text')
  const prior=fs.readFileSync(file)
  for (const patch of [{confirmMindflow:undefined},{confirmMindflow:false},{confirmMindflow:'true'},
    {inboxMode:null},{inboxMode:'other'},{connectDirection:undefined},{allowedOpenIds:[]},
    {inboxEnabled:undefined}]) assert.throws(()=>save({...deep,botId,...patch}))
  assert.deepEqual(fs.readFileSync(file),prior)
  state.botTargets[0].inboxMode='mindflow'
  assert.deepEqual(live(),[])
  delete state.botTargets[0].inboxMode
  save({...deep,botId,appSecret:''})
  assert.equal(publicBots(state)[0].inboxMode,'mindflow')
  assert.equal(live()[0].inboxMode,'mindflow')
  assert.doesNotMatch(JSON.stringify([state,publicBots(state)]),/confirmMindflow|mock_private|inboxGrant/)
  assert.throws(()=>save({botId,name:'implicit edit'}))
  assert.throws(()=>save({...grant,botId}))
  assert.throws(()=>save({...deep,botId,confirmMindflow:false}))
  save({...grant,botId,inboxMode:'text'})
  assert.equal(live()[0].inboxMode,'text')
})

test('deep mode pins the original session, workspace, worker, permissions and explicit members',t=>{
  const {page,state,file,save,live}=fixture(t)
  const task=page.nodes[0]
  for (const patch of [{workDir:''},{workDir:'relative'},{workDir:'/'},{workDir:'/example/../x'},
    {workDirHost:'other'},{accessLimit:'full'},{accessMode:'full'},{host:'auto'},{runtime:'orca'}]) {
    page.nodes[0]={...task,...workspace,...patch}
    assert.throws(()=>save(deep))
  }
  page.nodes[0]={...task,...workspace,orcaSessionId:sid}
  save(deep)
  assert.equal(live().length,1)
  for (const change of [
    (b,n)=>n.host='other',(b,n)=>n.workDir='/fixture/other',(b,n)=>n.workDirHost='other',
    (b,n)=>delete n.accessLimit,(b,n)=>n.accessMode='full',(b,n)=>n.orcaSessionId=different,
    (b,n)=>delete n.orcaSessionId,b=>b.allowedOpenIds.push('ou_untrusted'),
    b=>delete b.inboxMode,b=>b.inboxMode='text',b=>b.inboxMode='other',
    (b,n,p)=>p.nodes[1].orcaSessionId=sid
  ]) {
    const copy=structuredClone(state)
    change(copy.botTargets[0],copy.pages[0].nodes[0],copy.pages[0])
    assert.deepEqual(inboxBindings(copy,file),[])
  }
  save({botId:state.botTargets[0].id,inboxEnabled:false})
  assert.deepEqual(live(),[])
  assert.equal(publicBots(state)[0].inboxMode,'text')
})

test('deep tasks cannot share another entrance, even under a different app, in either order',t=>{
  for (const [first,next] of [[deep,grant],[grant,deep],[deep,deep]]) {
    const {state,page,save,live}=fixture(t)
    Object.assign(page.nodes[0],workspace)
    save(first)
    assert.throws(()=>save({...next,appId:'cli_another',chatId:'oc_another'}),/一个群/)
    assert.equal(state.botTargets.length,1)
    assert.equal(page.nodes.length,3)
    assert.equal(live().length,1)
  }
  const {page,save,live}=fixture(t)
  save(grant)
  save({...grant,chatId:'oc_another'})
  assert.equal(live().length,2)
  assert.equal(page.nodes[0].upstreamIds.length,2)
})

test('cold task requires a confirmed first launch to pin the new SID exactly once',t=>{
  const {state,page,file,save,live}=fixture(t)
  Object.assign(page,{workDir:'/fixture/group',projectHost:'mac-mini'})
  save(deep)
  const [binding]=live()
  assert.equal(pinInboxSession(state,file,binding,sid),false)
  Object.assign(page.nodes[0],{orcaSessionId:sid,workDir:page.workDir,workDirHost:'mac-mini'})
  assert.deepEqual(live(),[])
  assert.equal(pinInboxSession(state,file,structuredClone(binding),sid),false)
  assert.equal(pinInboxSession(state,file,binding,different),false)
  page.nodes[0].workDir='/changed'
  assert.equal(pinInboxSession(state,file,binding,sid),false)
  page.nodes[0].workDir=page.workDir
  assert.equal(pinInboxSession(state,file,binding,sid),true)
  assert.equal(pinInboxSession(state,file,binding,sid),false)
  assert.deepEqual(live(),[binding])
  page.nodes[0].orcaSessionId=different
  assert.deepEqual(live(),[])
})
