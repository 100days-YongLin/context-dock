import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {once} from 'node:events'
import {createStandaloneHub} from '../mindflow-hub/server.mjs'
import {createBotService,parseWebhook} from '../mindflow-hub/feishu-bot.mjs'
import {resolveNodeTeam,formatTeamRosterBlock,taskInputs} from '../mindflow-hub/team.mjs'

const token='mock_private_hook_ab12',signSecret='mock_private_sign',appSecret='mock_private_app'
const safe=data=>assert.doesNotMatch(JSON.stringify(data),/mock_private|open-apis\/bot\/v2\/hook|signSecret|appSecret|webhookUrl|hookToken/)
const ok=()=>Response.json({code:0})
function fixture(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'mf-bot-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  return dir
}
test('only trusted bot URLs or bare tokens, never redirects or credential-bearing authorities',()=>{
  assert.equal(parseWebhook(token).webhookUrl,'https://open.feishu.cn/open-apis/bot/v2/hook/'+token)
  const lark='https://open.larksuite.com/open-apis/bot/v2/hook/'+token
  assert.deepEqual(parseWebhook(lark),{webhookUrl:lark,maskedToken:'••••ab12'})
  assert.equal(parseWebhook(' Webhook 地址：'+lark+'/  复制成功').webhookUrl,lark)
  assert.equal(parseWebhook('地址：https://open.feishu.cn/open-apis/bot/v2/hook/'+token+'/ ').webhookUrl,parseWebhook(token).webhookUrl)
  for (const invalid of ['','..','a b',lark+'?bad',lark+'/bad',lark.replace('open.','evil@open.'),lark.replace('https','http'),lark.replace('.com/','.com.evil/')]) assert.throws(()=>parseWebhook(invalid))
})

test('webhook signing, business rejection and app token exchange use injected transports only',async t=>{
  const file=path.join(fixture(t),'secrets')
  const calls=[]
  let fail=false
  const service=createBotService({file,read:()=>({}),fetcher:async(url,init)=>{
    calls.push({url,...init,body:JSON.parse(init.body)})
    if (fail) return Response.json({code:19021,msg:signSecret})
    return url.includes('tenant_access_token')?Response.json({code:0,tenant_access_token:'temporary'}):ok()
  }})
  const draft={name:'研发',hookToken:token,signSecret}
  assert.equal((await service.test(draft)).status,'ready')
  const {body,redirect}=calls[0]
  assert.equal(redirect,'error')
  assert.equal(body.sign,crypto.createHmac('sha256',body.timestamp+'\n'+signSecret).update('').digest('base64'))
  assert.match(body.card.header.title.content,/MindFlow 测试/)
  safe(body)
  fail=true
  await assert.rejects(service.test(draft),err=>{safe(err.message);return /签名/.test(err.message)})
  fail=false
  await service.test({mode:'app',name:'应用',appId:'cli_test',chatId:'oc_demo',appSecret})
  assert.equal(calls.at(-2).body.app_secret,appSecret)
  assert.equal(calls.at(-1).headers.Authorization,'Bearer temporary')
  assert.equal(calls.at(-1).body.receive_id,'oc_demo')
  assert.equal(fs.existsSync(file),false)
})

test('standalone heartbeat without browser: durable claims, subtree completion, questions, pause and restart',async t=>{
  const dir=fixture(t),stateFile=path.join(dir,'hub-state.json')
  fs.writeFileSync(stateFile,JSON.stringify({activePageId:'p',pages:[{id:'p',title:'工作区',nodes:[
    {id:'a',title:'主任务',orcaSessionId:'s1',host:'mac',inputs:[]},
    {id:'b',title:'子任务',orcaSessionId:'s2',host:'mac',parentId:'a'}
  ]}]}))
  const sent=[]
  let release,timeout=false,api,snapshot
  const state=()=>JSON.parse(fs.readFileSync(stateFile))
  async function start() {
    const {server,buildSnapshot}=createStandaloneHub({dataDir:dir,botFetch:async(url,{body})=>{
      sent.push({body:JSON.parse(body),claimed:Object.values(state().botDeliveryLedger).some(v=>v.status==='sending')})
      if (timeout) throw Error(token)
      if (sent.length===1) await new Promise(r=>{release=r})
      return ok()
    }})
    snapshot=buildSnapshot
    server.listen(0,'127.0.0.1')
    await once(server,'listening')
    const close=()=>{server.close();server.closeAllConnections()}
    t.after(close)
    api=async(route,body)=>{
      const res=await fetch('http://127.0.0.1:'+server.address().port+'/api/'+route,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})
      const data=await res.json()
      if (!data.ok) throw Error(data.error)
      return data.output
    }
    return close
  }
  const stop=await start()
  const change=(op,input)=>api('request',{name:'mindflow.mutate',input:{op,pageId:'p',...input}})
  const pulse=(main='done',child='done',msg='old',q='')=>api('worker/heartbeat',{workerId:'mac',agents:[
    {orcaSessionId:'s1',state:main,lastAssistantMessage:msg,hasPendingQuestion:!!q,pendingQuestionKey:q,pendingQuestionTitle:'请选择路径'},
    {orcaSessionId:'s2',state:child,lastAssistantMessage:'sub'}
  ]})
  await pulse()
  await assert.rejects(change('upsertBotTarget',{name:'群',hookToken:token,connectToTaskId:'missing'}),/任务/)
  assert.equal(fs.existsSync(path.join(dir,'bot-secrets.json')),false)
  assert.deepEqual(snapshot().botTargets,[])
  const saved=await change('upsertBotTarget',{name:'群',hookToken:token,signSecret,connectToTaskId:'a'})
  const [task,,sink]=saved.pages[0].nodes
  assert.equal(sink.botId,saved.botTargets[0].id)
  assert.deepEqual(task.downstreamIds,[sink.id])
  await change('unlinkResource',{taskId:'a',resourceId:sink.id,direction:'downstream'})
  const botId=saved.botTargets[0].id
  const edited=await change('upsertBotTarget',{botId,name:'研发群',hookToken:'',signSecret:'',connectToTaskId:'a'})
  assert.deepEqual(edited.pages[0].nodes[0].downstreamIds,[sink.id])
  await assert.rejects(change('upsertBotTarget',{botId,hookToken:'replacement',pageId:'missing',placeOnCanvas:true}),/工作区/)
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir,'bot-secrets.json')))[botId].webhookUrl,parseWebhook(token).webhookUrl)
  assert.equal(fs.statSync(path.join(dir,'bot-secrets.json')).mode & 0o777,0o600)
  const params={resourceType:'feishu-bot',botId,connectToTaskId:'a',connectDirection:'downstream'}
  await change('addResourceNode',params)
  await change('addResourceNode',params)
  const snap=snapshot(),nodes=snap.pages[0].nodes
  assert.equal(nodes.length,3)
  assert.equal(nodes[2].title,'研发群')
  assert.deepEqual(nodes[0].downstreamIds,[nodes[2].id])
  await assert.rejects(change('linkResource',{resourceId:nodes[2].id,taskId:'a',direction:'upstream'}),/下游/)
  const team=resolveNodeTeam(snap,{nodeId:'a'})
  assert.deepEqual(taskInputs(team.page,team.selfNode),[])
  safe([state(),snap,formatTeamRosterBlock(team)])
  assert.doesNotMatch(formatTeamRosterBlock(team),/研发群|飞书文档/)
  await pulse()
  assert.equal(sent.length,0)
  await pulse('working','working')
  await pulse('done','working','完成第一轮')
  assert.equal(sent.length,0)
  await pulse('done','done','完成第一轮')
  await pulse('done','done','完成第一轮')
  assert.equal(sent.length,1)
  assert.ok(sent[0].claimed)
  assert.match(sent[0].body.card.header.title.content,/任务完成/)
  release()
  await new Promise(r=>setImmediate(r))
  stop()
  await start()
  await pulse('done','done','完成第一轮')
  assert.equal(sent.length,1)
  await pulse('working','done','完成第一轮')
  await pulse('done','done','完成第二轮')
  assert.equal(sent.length,2)
  await pulse('done','done','等确认','s1:10')
  await pulse('done','done','等确认','s1:10')
  assert.equal(sent.length,3)
  assert.match(sent.at(-1).body.card.header.title.content,/待你确认/)
  assert.match(JSON.stringify(sent.at(-1)),/请选择路径/)
  timeout=true
  await pulse('done','done','等确认','s1:12')
  await pulse('done','done','等确认','s1:12')
  assert.equal(sent.length,4)
  assert.match(snapshot().botTargets[0].lastError,/未知/)
  assert.equal(Object.values(state().botDeliveryLedger)[0].status,'unconfirmed')
  await change('upsertBotTarget',{botId,notifyOnDone:false,notifyOnQuestion:false})
  await pulse('done','done','新版本')
  assert.equal(sent.length,4)
  safe([snapshot(),state(),sent])
  await change('removeBotTarget',{botId})
  assert.equal(snapshot().pages[0].nodes.length,2)
  assert.deepEqual(snapshot().pages[0].nodes[0].downstreamIds,[])
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir,'bot-secrets.json'))),{})
})

test('local mode keeps bot secrets separate, shares a sink across tasks and removes all subscriptions',async t=>{
  process.env.CONTEXT_DOCK_DISABLE_ORCA_DB='1'
  process.env.ORCA_CLI_COMMAND='/nonexistent/orca'
  const dir=fixture(t)
  const original=globalThis.fetch
  let calls=0
  globalThis.fetch=async()=>{calls++;return ok()}
  t.after(()=>{globalThis.fetch=original})
  const {mutateMindflowGraph}=await import('../context-dock-plugin/src/mindflow-core.mjs')
  const file=path.join(dir,'mindflow.json')
  const state=()=>JSON.parse(fs.readFileSync(file))
  fs.writeFileSync(file,JSON.stringify({activePageId:'p',pages:[{id:'p',title:'测试',nodes:['a','b'].map(id=>({id,title:id,inputs:[],outputs:[]}))}]}))
  const change=(op,payload)=>mutateMindflowGraph(dir,{op,payload:{pageId:'p',...payload}})
  const first=await change('upsertBotTarget',{name:'通知群',hookToken:token,signSecret,offset:{x:82,y:39}})
  assert.equal(first.pages[0].nodes[2].freePosition,true)
  assert.deepEqual(first.pages[0].nodes[2].offset,{x:82,y:39})
  const botId=first.botTargets[0].id
  const privateFile=path.join(dir,'.mindflow-bot-secrets.json')
  assert.equal(fs.statSync(privateFile).mode&0o777,0o600)
  for (const connectToTaskId of ['b','a']) await change('upsertBotTarget',{botId,connectToTaskId})
  await change('layout',{nodeId:first.pages[0].nodes[2].id,x:111,y:222})
  const snapshot=await change('upsertBotTarget',{botId,name:'进度群',hookToken:'',signSecret:''})
  const [a,b,sink]=snapshot.pages[0].nodes
  assert.equal(snapshot.pages[0].nodes.length,3)
  assert.equal(sink.title,'进度群')
  assert.equal(sink.freePosition,true)
  assert.deepEqual(sink.offset,{x:111,y:222})
  assert.deepEqual(a.downstreamIds,[sink.id])
  assert.deepEqual(b.downstreamIds,[sink.id])
  safe([first,state(),snapshot])
  assert.equal(JSON.parse(fs.readFileSync(privateFile))[botId].signSecret,signSecret)
  const removed=await change('removeBotTarget',{botId})
  assert.deepEqual(removed.pages[0].nodes.map(n=>n.downstreamIds),[[],[]])
  assert.deepEqual(state().botDeliveryLedger,{})
  assert.equal(calls,0)
})

test('outdated Hub only falls back for an explicit draft and never retries ambiguous failures',async t=>{
  const dir=fixture(t)
  fs.writeFileSync(path.join(dir,'remote-hub.json'),JSON.stringify({enabled:true,hubUrl:'http://127.0.0.1:1'}))
  const {callRemoteHubIfEnabled}=await import('../context-dock-plugin/src/action-router.mjs')
  const original=globalThis.fetch
  t.after(()=>{globalThis.fetch=original})
  let sent=0,unsupported=true
  globalThis.fetch=async(url,options)=>{
    if (url.endsWith('/api/request')) {
      const action=JSON.parse(options.body).name
      return Response.json({ok:false,error:unsupported?'Hub action not supported: '+action:'timeout'})
    }
    sent++
    if (url.endsWith('tenant_access_token/internal')) return Response.json({code:0,tenant_access_token:'mock_app'})
    if (url.includes('/im/v1/messages?')) return ok()
    assert.equal(url,parseWebhook(token).webhookUrl)
    return ok()
  }
  const check=data=>callRemoteHubIfEnabled(dir,'mindflow.testBotTarget',{name:'测试',botId:'remote',...data},{clientOnly:true})
  for (const webhookUrl of ['', '••••ab12']) await assert.rejects(check({webhookUrl}),/版本较旧.*mindflow.testBotTarget/)
  assert.equal(sent,0)
  assert.equal((await check({webhookUrl:token})).status,'ready')
  assert.equal((await check({mode:'app',appId:'cli_test',appSecret,chatId:'oc_test'})).status,'ready')
  unsupported=false
  await assert.rejects(check({webhookUrl:token}),/timeout/)
  assert.equal(sent,3)
  assert.equal(fs.existsSync(path.join(dir,'.mindflow-bot-secrets.json')),false)
})
