import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {once} from 'node:events'
import {createStandaloneHub} from '../mindflow-hub/server.mjs'
import {createFeishuInbox} from '../mindflow-hub/feishu-inbox.mjs'

const sid='12345678-abcd-8123-a123-123456789abc'
function setup(t) {
  const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'group-hub-'))
  const node={id:'n',agent:'codex',runtime:'direct',host:'mini',workDir:'/fixture/group',
    orcaSessionId:sid,lastAssistantMessage:'上轮回答',prompt:'旧任务草稿'}
  const state={pages:[{id:'p',nodes:[node]}]}
  const bot={id:'b',appId:'app',appSecret:'fixture-secret',chatId:'room',inboxMode:'mindflow',
    allowedOpenIds:['one','two'],pageId:'p',nodeId:'n'}
  const worker={accessMode:'default',lastSeenAt:Date.now(),heartbeatAt:Date.now(),directEngines:{codex:true},feishuTurnResult:true}
  const runs=[],cards=[],queries=[]
  let receive
  const f={node,worker,bot,state,runs,cards,queries,
    result:()=>({state:'done',text:'本轮回答'}),
    send:(messageId,text='问题',senderId='one')=>receive({messageId,text,senderId,
      botId:'b',appId:'app',chatId:'room',tenantKey:'tenant'},async c=>{
      cards.push({...c,messageId})
      await f.post?.(c)
      return 'card-'+messageId
    })}
  const inbox=createFeishuInbox({dataDir,read:()=>state,bindings:()=>[bot],workers:new Map([['mini',worker]]),
    channelFactory:({onMessage})=>{receive=onMessage;return {sync(){},close(){}}},
    runNode:async(input,confirm)=>{
      const payload={node,accessLimit:'default',requestId:input.requestId,workDir:node.workDir,...f.job}
      inbox.guard('mini','runNode',payload)
      await f.beforeClaim?.()
      const jobs=inbox.checkClaims([{type:'direct:restricted',payload}],'mini')
      if (!jobs.length) throw Error()
      runs.push(input)
      const commit=confirm({workerId:'mini',orcaSessionId:sid,agent:'codex',execWorkDir:node.workDir,
        delivery:'confirmed',mode:node.orcaSessionId?'sent':'launched',...f.receipt})
      f.committed=true
      commit()
    },
    submit:async(host,type,payload,timeout,strict)=>{
      queries.push({host,type,payload,strict})
      inbox.guard(host,type,payload)
      return {...payload,...await f.result()}
    }})
  inbox.start()
  t.after(()=>{inbox.close();fs.rmSync(dataDir,{recursive:true,force:true})})
  return f
}

test('群任务按节点串行，不同人不同话题共用会话，事件去重且重查精确轮次',async t=>{
  const f=setup(t)
  const start=Promise.withResolvers(),finish=Promise.withResolvers()
  f.result=async()=>{start.resolve();await finish.promise;return {state:'done',text:'完成'}}
  const first=f.send('a')
  await start.promise
  const next=f.send('b','追问','two')
  await f.send('a')
  assert.equal(f.runs.length,1)
  finish.resolve()
  await Promise.all([first,next])
  assert.deepEqual(f.runs.map(r=>r.promptOverride),['问题','追问'])
  assert.equal(new Set(f.runs.map(r=>r.requestId)).size,2)
  for (const [i,r] of f.runs.entries()) {
    assert.match(r.requestId,/^feishu:[a-f0-9]{64}$/)
    assert.equal(r.expectedSessionId,sid)
    assert.deepEqual(f.queries[i],{type:'feishuTurnResult',host:'mini',strict:true,
      payload:{requestId:r.requestId,orcaSessionId:sid}})
  }
  assert.deepEqual(f.cards.filter(c=>c.status==='done').map(c=>c.messageId),['a','b'])
})

test('拒绝陌生人、命令、共享 SID、暂停、待答和旧 Worker，不回落到 text',async t=>{
  const f=setup(t)
  await f.send('a','问题','other')
  assert.equal(f.cards.length,0)
  await f.send('b',' \u200b/clear')
  await f.send('c','／reset')
  f.state.pages[0].nodes.push({...f.node,id:'private'})
  await f.send('d')
  f.state.pages[0].nodes.pop()
  f.node.queuePaused=true
  await f.send('e')
  f.node.queuePaused=false
  f.worker.agents=[{orcaSessionId:sid,hasPendingQuestion:true}]
  await f.send('f')
  f.worker.agents=[]
  f.worker.feishuTurnResult=false
  f.worker.feishuInbox=true
  await f.send('g')
  assert.equal(f.runs.length+f.queries.length,0)
  assert.equal(f.cards.filter(c=>c.status==='failed').length,6)
})

test('发送前、领取时、回卡前撤权均生效',async t=>{
  for (const stage of ['post','beforeClaim','result']) {
    const f=setup(t)
    f[stage]=c=>{
      if (!c || c.status==='running') f.bot.allowedOpenIds=['two']
      return {state:'done',text:'不能发出'}
    }
    await f.send(stage)
    assert.equal(f.runs.length,stage==='result'?1:0)
    assert.deepEqual(f.cards.map(c=>c.status),['queued','running'])
  }
})

test('不回显不确定结果、旧消息、凭据、路径和私有片段',async t=>{
  const f=setup(t)
  for (const [i,part] of [{requestId:'old'},{orcaSessionId:'other'},{state:'failed'},{state:'waiting'},
    {state:'unknown'},{private:true},{truncated:true},{text:'上轮回答'},{text:'旧任务草稿'},
    {text:'fixture-secret'},{text:'token=fixture'},{text:'/fixture/group/file'},{text:'<think>hidden'}].entries()) {
    f.result=()=>({state:'done',text:'不能发出',...part})
    await f.send(String(i))
    assert.equal(f.cards.at(-1).status,'failed')
    assert.equal(f.queries.length,i+1)
  }
  assert.doesNotMatch(JSON.stringify(f.cards),/不能发出|上轮回答|旧任务草稿|fixture|hidden/)
})

test('工作区、权限、强制换轮或回执不匹配时拒绝继续',async t=>{
  for (const patch of [{workDirHost:'other'},{accessMode:'full'},{accessLimit:'full'},{orcaSessionId:'legacy'}]) {
    const f=setup(t)
    Object.assign(f.node,patch)
    await f.send('blocked')
    assert.equal(f.runs.length,0)
  }
  for (const job of [{modelChanged:true},{forceNewLaunch:true},{workDir:'/other'},{command:'/compact'}]) {
    const f=setup(t)
    f.job=job
    await f.send('changed')
    assert.equal(f.runs.length,0)
  }
  for (const receipt of [{mode:'launched'},{workerId:'other'},{delivery:'unknown'},{execWorkDir:'/other'}]) {
    const f=setup(t)
    f.receipt=receipt
    await f.send('wrong')
    assert.equal(f.runs.length,1)
    assert.equal(f.queries.length,0)
    assert.equal(f.cards.at(-1).status,'failed')
  }
})

test('设备实际权限必须由新鲜心跳确认为 default，派发到回卡全程复核',async t=>{
  for (const mode of ['full',undefined,'unknown']) {
    for (const stage of ['initial','beforeClaim','result']) {
      const f=setup(t)
      f.node.accessLimit='default'
      const change=()=>{
        f.worker.accessMode=mode
        return {state:'done',text:'不可回显'}
      }
      if (stage==='initial') change()
      else f[stage]=change
      await f.send('permission')
      assert.equal(f.runs.length,stage==='result'?1:0)
      assert.equal(f.cards.at(-1).status,'failed')
      assert.doesNotMatch(JSON.stringify(f.cards),/不可回显/)
    }
  }
  const f=setup(t)
  f.job={accessLimit:undefined}
  await f.send('missing-limit')
  assert.equal(f.runs.length,0)
})

test('空会话首发拒绝不完整、矛盾或已被其他节点占用的回执，落盘前中止',async t=>{
  for (const receipt of [{workerId:undefined},{agent:undefined},{agent:'other'},{mode:'sent'},
    {delivery:'unknown'},{execWorkDir:undefined},{remappedWorkDir:true},{notSent:true},
    {orcaSessionId:'legacy'},null]) {
    const f=setup(t)
    f.node.orcaSessionId=''
    if (receipt) f.receipt=receipt
    else f.state.pages.push({id:'private',nodes:[{id:'other',orcaSessionId:sid}]})
    await f.send('launch')
    assert.equal(f.runs.length,1)
    assert.equal(f.committed,undefined)
    assert.equal(f.queries.length,0)
    assert.equal(f.cards.at(-1).status,'failed')
  }
})

test('冷启动续签不中断原卡，无节点权限上限仍走受限协议，真实解绑立即失效',async t=>{
  const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'group-cold-'))
  const task={id:'task',title:'群专用',kind:'task',runtime:'direct',agent:'codex',model:'default',
    host:'mini',workDir:'/fixture/group',workDirHost:'mini',inputs:[],outputs:[],messageQueue:[]}
  fs.writeFileSync(path.join(dataDir,'hub-state.json'),JSON.stringify({
    activePageId:'p',pages:[{id:'p',title:'群项目',nodes:[task]}]}))
  const prior=process.env.MINDFLOW_FEISHU_INBOX
  process.env.MINDFLOW_FEISHU_INBOX='1'
  let receive
  const changes=[]
  const {server}=createStandaloneHub({dataDir,authToken:'fixture-token',adminToken:'',nativeOnly:true,
    requireNativeWorker:true,defaultWorker:'mini',botFetch:()=>assert.fail('禁止真实请求'),
    feishuChannelFactory:({onMessage})=>{
      receive=onMessage
      return {sync:bots=>changes.push(bots.map(b=>b.id)),close(){}}
    }})
  t.after(async()=>{
    if (prior===undefined) delete process.env.MINDFLOW_FEISHU_INBOX
    else process.env.MINDFLOW_FEISHU_INBOX=prior
    await new Promise(done=>server.close(done))
    fs.rmSync(dataDir,{recursive:true,force:true})
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  async function api(route,body) {
    const res=await fetch('http://127.0.0.1:'+server.address().port+'/api/'+route,{
      headers:{'Content-Type':'application/json',Authorization:'Bearer fixture-token','X-MindFlow-Native-Worker':'1'},
      method:body?'POST':'GET',body:body && JSON.stringify(body),redirect:'error',signal:AbortSignal.timeout(3000)})
    const out=await res.json()
    assert.ok(out.ok,out.error)
    return out
  }
  const mutate=async input=>(await api('request',{name:'mindflow.mutate',input:{pageId:'p',...input}})).output
  const poll=async()=>(await api('worker/poll?workerId=mini')).jobs[0]
  const reply=(job,result)=>api('worker/result',{jobId:job.jobId,workerId:'mini',ok:true,result})
  await api('worker/heartbeat',{workerId:'mini',agents:[],capabilities:{nativeOnly:true,orcaAvailable:false,accessLimit:true,
    accessMode:'default',directEngines:{codex:true},directStatus:{codex:'ready'},feishuTurnResult:true}})
  const {botTargets:[bot]}=await mutate({op:'upsertBotTarget',mode:'app',appId:'cli_group',chatId:'oc_demo',
    appSecret:'fixture-only-secret',name:'示例群',inboxEnabled:true,allowedOpenIds:['ou_one'],
    connectDirection:'upstream',connectToTaskId:'task',inboxMode:'mindflow',confirmMindflow:true})
  const start=changes.length
  assert.deepEqual(changes.at(-1),[bot.id])
  for (const first of [true,false]) {
    const cards=[]
    const turn=receive({botId:bot.id,appId:'cli_group',chatId:'oc_demo',senderId:'ou_one',tenantKey:'demo',
      messageId:first?'first':'second',text:'测试'},async card=>{cards.push(card.status);return 'fixture-card'})
    const run=await poll()
    assert.equal(run.type,'direct:restricted')
    assert.equal(run.payload.accessLimit,'default')
    assert.equal(run.payload.node.orcaSessionId || '',first?'':sid)
    await reply(run,{workerId:'mini',agent:'codex',mode:first?'launched':'sent',orcaSessionId:sid,
      execWorkDir:task.workDir,delivery:'confirmed'})
    const query=await poll()
    assert.equal(query.type,'feishuTurnResult')
    assert.deepEqual(query.payload,{orcaSessionId:sid,requestId:run.payload.requestId})
    assert.equal(changes.length,start)
    if (!first) await mutate({op:'removeBotTarget',botId:bot.id})
    await reply(query,{...query.payload,state:'done',text:'本轮答案'})
    await turn
    assert.deepEqual(cards,first?['queued','running','done']:['queued','running'])
  }
  assert.deepEqual(changes.slice(start),[[]])
})
