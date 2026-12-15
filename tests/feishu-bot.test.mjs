import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {once} from 'node:events'
import {createStandaloneHub} from '../mindflow-hub/server.mjs'
import {callTeamTool,teamTools} from '../context-dock-plugin/src/team-tools.mjs'
import {createBotService,parseWebhook,DEFAULT_BOT_PRESET,cleanConclusionForTeam} from '../mindflow-hub/feishu-bot.mjs'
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
  assert.match(body.card.header.title.content,/连接验证/)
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
    const {server,buildSnapshot}=createStandaloneHub({dataDir:dir,botSettleMs:0,botFetch:async(url,{body})=>{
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
  assert.match(formatTeamRosterBlock(team),/send_feishu_bot_notification.*严禁自行搜索/)
  assert.match(formatTeamRosterBlock(team),/下游飞书机器人: 研发群.*群汇报预制规范\(面向多人协作群/)
  assert.doesNotMatch(formatTeamRosterBlock(team),/飞书文档/)
  const preview=await api('request',{name:'mindflow.previewBotCard',input:{pageId:'p',botId}})
  assert.equal(preview.card.elements[0].text.content,'old')
  assert.equal(sent.length,0)
  await pulse()
  assert.equal(sent.length,0)
  await pulse('working','working')
  await pulse('done','working','完成第一轮')
  assert.equal(sent.length,0)
  await pulse('done','done','完成第一轮')
  await pulse('done','done','完成第一轮')
  assert.equal(sent.length,1)
  assert.ok(sent[0].claimed)
  assert.match(sent[0].body.card.header.title.content,/结论汇报/)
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
  assert.match(sent.at(-1).body.card.header.title.content,/待确认事项/)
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
  timeout=false
  await change('upsertBotTarget',{botId,notifyOnDone:true,presetPrompt:'仅汇报延迟与吞吐。'})
  const other=await change('upsertBotTarget',{name:'另一群',hookToken:'mock_private_other',connectToTaskId:'a'})
  assert.equal(other.botTargets[0].presetPrompt,'仅汇报延迟与吞吐。')
  assert.match(formatTeamRosterBlock(resolveNodeTeam(other,{nodeId:'a'})),/群汇报预制规范\(仅汇报延迟与吞吐。\)/)
  const tool='send_feishu_bot_notification'
  assert.deepEqual(teamTools.find(t=>t.name===tool).inputSchema.required,['conclusion'])
  const invoke=(args,nodeId='a')=>callTeamTool((name,input)=>api('request',{name,input}),tool,
    {conclusion:'老板，皮咔抠图建议限流 5 QPS',...args},{nodeId,pageId:'p'})
  await pulse('working','done','处理中')
  await assert.rejects(invoke({},'b'),/请先在画布连接/)
  await assert.rejects(invoke({}),/研发群、另一群/)
  await assert.rejects(invoke({botId:'unknown'}),/指定唯一/)
  assert.equal(sent.length,4)
  const response=await invoke({botName:'研发群'})
  assert.equal(response.botId,botId)
  assert.equal(sent.length,5)
  assert.equal(sent.at(-1).body.card.elements[0].text.content,'皮咔抠图建议限流 5 QPS')
  await assert.rejects(invoke({botId}),/重复发送/)
  await pulse('done','done','老板，已发送至飞书机器人，发送成功。\n> 建议限流 5 QPS')
  await pulse('done','done','老板，已发送至飞书机器人，发送成功。\n> 建议限流 5 QPS')
  assert.equal(sent.length,5)
  await change('removeBotTarget',{botId:other.botTargets[1].id})
  await pulse('working')
  await pulse('done','done','新一轮实质结论')
  assert.equal(sent.length,6)
  safe([state(),snapshot(),response,sent])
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

const incident='老板，压测完成。 **当前抠图服务建议生产环境限流 5 QPS，极限吞吐约 6 QPS。 **\n\n| 请求速率 | 成功率 |\n|---|---:|\n| 5 QPS | 100% |'

function botFixture(t,settleMs=0) {
  const node={id:'t',title:'老板，抠图压测',liveState:'done',lastAssistantMessage:'历史消息',
    model:'gpt-6.3-astra',host:'macbook-pro',outputs:[]}
  const state={pages:[{id:'p',title:'测试环境',nodes:[node]}],activePageId:'p'}
  const sent=[]
  let clock=0
  const service=createBotService({file:path.join(fixture(t),'private'),read:()=>state,save:fn=>fn(state),
    settleMs,now:()=>clock,fetcher:async(_,init)=>{sent.push(JSON.parse(init.body).card);return ok()}})
  const upsert=fields=>service.mutate(state,'upsertBotTarget',fields,()=> 'r')
  upsert({name:'模拟群',hookToken:token,signSecret,connectToTaskId:'t'})
  const pulse=(time,message,liveState='done')=>{
    clock=time
    Object.assign(node,{lastAssistantMessage:message,liveState})
    return service.evaluateBotNotifications(state)
  }
  return {state,node,sent,service,pulse,upsert,botId:state.botTargets[0].id}
}

test('report preview never delivers, preserves emphasis and excludes private address, tables, code and metadata',async t=>{
  const {node,sent,service,upsert,botId,state}=botFixture(t)
  node.lastAssistantMessage=incident
  const {card,sample}=service.preview({botId})
  assert.equal(sample,false)
  assert.equal(card.config.wide_screen_mode,true)
  assert.equal(card.header.template,'turquoise')
  assert.equal(card.elements[0].text.tag,'lark_md')
  assert.equal(card.elements[0].text.content,'压测完成。 **当前抠图服务建议生产环境限流 5 QPS，极限吞吐约 6 QPS。**')
  assert.equal(card.elements[1].tag,'note')
  assert.doesNotMatch(JSON.stringify(card),/老板|\||gpt-6.3-astra|macbook-pro/)
  assert.equal(service.preview({}).sample,true)
  assert.equal(sent.length,0)
  assert.equal(cleanConclusionForTeam('好的，老板，已发送至飞书机器人，发送成功。'),'')
  assert.equal(cleanConclusionForTeam('明白，老板，建议 5 QPS。\n```sh\n内部脚本\n```'),'建议 5 QPS。')
  assert.equal(cleanConclusionForTeam('第一句。'+'长句'.repeat(150)+' 12345。'),'第一句。…')
  assert.doesNotMatch(cleanConclusionForTeam('路径 /Users/user/file ，password: pass123。'),/Users|pass123/)
  assert.throws(()=>upsert({botId,presetPrompt:signSecret}),/凭据/)
  upsert({botId,presetPrompt:'测'.repeat(450)})
  assert.equal(state.botTargets[0].presetPrompt.length,400)
  upsert({botId,presetPrompt:'   '})
  assert.equal(state.botTargets[0].presetPrompt,DEFAULT_BOT_PRESET)
  await service.sendManual({nodeId:node.id,conclusion:incident,highlights:['老板，生产 5 QPS','上限 6 QPS','继续观测','第四条']})
  assert.equal(sent.length,1)
  assert.equal(sent[0].elements[0].text.content,card.elements[0].text.content+'\n• 生产 5 QPS\n• 上限 6 QPS\n• 继续观测')
})

test('a changing stream resets the durable 3500 ms candidate, confirmation-only turns never send',async t=>{
  const {pulse,sent,state}=botFixture(t,3500)
  await pulse(0,'初始')
  await pulse(10,'处理中','working')
  await pulse(100,'老板，已发送至')
  const full='老板，已发送至飞书机器人，发送成功。\n> 皮咔抠图服务建议生产限流 5 QPS。'
  await pulse(1600,full)
  assert.equal(Object.values(state.botDeliveryLedger)[0].candidateAt,1600)
  await pulse(5099,full)
  assert.equal(sent.length,0)
  await Promise.all([pulse(5100,full),pulse(5100,full)])
  assert.equal(sent.length,1)
  assert.equal(sent[0].elements[0].text.content,'皮咔抠图服务建议生产限流 5 QPS。')
  await pulse(7200,'新轮','working')
  await pulse(7300,'老板，已推送至飞书群，发送成功。')
  await pulse(11000,'老板，已推送至飞书群，发送成功。')
  assert.equal(sent.length,1)
})

test('new archived summaries win over chat, note lists each filename once, old outputs stay in their own turn',async t=>{
  const {node,pulse,sent}=botFixture(t)
  await pulse(0,'历史')
  node.outputs=[{id:'1',title:'旧版',summary:'过期',filePath:'/other/out.csv'},
    {id:'2',title:'吞吐量',summary:'老板，建议限流 5 QPS。',filePath:'/tmp/out.csv'}]
  await pulse(1,'工作中','working')
  await pulse(2,'已发送至飞书群。')
  assert.equal(sent[0].header.title.content,'吞吐量')
  assert.equal(sent[0].elements[0].text.content,'建议限流 5 QPS。')
  assert.equal(sent[0].elements[1].elements[0].content,'测试环境 · 抠图压测 · 产出 out.csv')
  await pulse(3,'第二轮结论。')
  assert.equal(sent[1].elements[0].text.content,'第二轮结论。')
})

test('a stale idle heartbeat cannot consume a manual report before the new turn arrives',async t=>{
  const {pulse,sent,service}=botFixture(t,3500)
  await pulse(0,'历史消息')
  await service.sendManual({nodeId:'t',conclusion:'gpt-6.3-astra · macbook-pro\n已发现瓶颈。'})
  assert.equal(sent[0].elements[0].text.content,'已发现瓶颈。')
  await pulse(100,'历史消息')
  await pulse(4100,'历史消息')
  await pulse(4500,'新一轮','working')
  await pulse(4700,'结论已送达。')
  await pulse(8200,'结论已送达。')
  assert.equal(sent.length,1)
  await pulse(8500,'后续任务','working')
  await pulse(9000,'已发布新版本。')
  await pulse(12600,'已发布新版本。')
  assert.equal(sent.length,2)
})

test('preview prefers the latest reply without historical files and filenames never headline reports',async t=>{
  const {node,pulse,sent,service,botId}=botFixture(t)
  node.title='抠图方案查询'
  await pulse(0,'历史')
  node.outputs=[{title:'safe.json',summary:'过期数据'},{title:'load_test.py',summary:'最新归档。'}]
  const reply='老板，已发送至飞书机器人，发送成功。\n> 皮咔抠图服务建议生产限流 5 QPS。极限吞吐约 6 QPS。'
  node.lastAssistantMessage=reply
  const {card}=service.preview({botId})
  assert.equal(card.header.title.content,'抠图方案查询 · 结论汇报')
  assert.equal(card.elements[0].text.content,'皮咔抠图服务建议生产限流 5 QPS。极限吞吐约 6 QPS。')
  assert.equal(card.elements[1].elements[0].content,'测试环境 · 抠图方案查询')
  node.lastAssistantMessage='老板，发送成功。'
  const fallback=service.preview({botId}).card
  assert.equal(fallback.header.title.content,card.header.title.content)
  assert.equal(fallback.elements[0].text.content,'最新归档。')
  assert.doesNotMatch(JSON.stringify(fallback),/safe\.json/)
  assert.equal(sent.length,0)
  await pulse(1,reply)
  assert.equal(sent[0].header.title.content,card.header.title.content)
  assert.equal(sent[0].elements[0].text.content,'最新归档。')
})

test('stopping suppresses the settled completion despite paused messages, then releases the next turn',async t=>{
  const {service,pulse,node,state,sent}=botFixture(t,3500)
  await pulse(0,'开始','working')
  await pulse(1,'候选结论')
  node.queuePaused=true
  node.messageQueue=[{id:'q'}]
  service.suppressTurn({pageId:'p',nodeId:'t'},state)
  await pulse(4000,'已停止。')
  node.messageQueue=[]
  await pulse(9000,'已停止。')
  assert.equal(sent.length,0)
  await pulse(10000,'再来一轮','working')
  await pulse(11000,'有效新结论')
  await pulse(15000,'有效新结论')
  assert.equal(sent.length,1)
})

test('explicit follow-up after stop may complete between heartbeats',async t=>{
  const {service,pulse,state,sent}=botFixture(t)
  const ids={pageId:'p',nodeId:'t'}
  await pulse(0,'开始','working')
  service.suppressTurn(ids,state)
  await pulse(1,'已停止。')
  service.beginTurn(ids)
  await pulse(2,'新一轮的有效结果')
  assert.equal(sent.length,1)
})

test('failed execution sends one error alert even with a paused queue, never a completion',async t=>{
  const {node,sent,pulse}=botFixture(t)
  await pulse(0,'previous')
  await pulse(1,'partial','working')
  Object.assign(node,{lastError:'请求超时',failureKey:'e:5',messageQueue:[{text:'pending'}],queuePaused:true})
  await pulse(2,'partial','failed')
  await pulse(3,'partial','failed')
  assert.equal(sent.length,1)
  assert.equal(sent[0].header.template,'red')
  assert.match(JSON.stringify(sent[0]),/请求超时/)
  assert.doesNotMatch(JSON.stringify(sent[0]),/结论汇报|partial/)
})
