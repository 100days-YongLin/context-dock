import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {createHash,randomUUID} from 'node:crypto'
import {setTimeout as delay} from 'node:timers/promises'
import {createStandaloneHub} from '../mindflow-hub/server.mjs'
import {createFeishuChannel} from '../mindflow-hub/feishu-channel.mjs'

const binding={mode:'app',appId:'cli_group',chatId:'oc_demo',appSecret:'fixture-only-secret',name:'示例群',
  inboxEnabled:true,allowedOpenIds:['ou_one','ou_two'],connectDirection:'upstream',connectToTaskId:'task'}
const enabled={...binding,inboxMode:'mindflow',confirmMindflow:true}
const target={pageId:'p',nodeId:'task'}

async function until(label,probe) {
  const end=Date.now()+12000
  do {
    const value=await probe()
    if (value) return value
    await delay(40)
  } while (Date.now()<end)
  assert.fail('等待超时：'+label)
}

// The CLI runs inside the worker sandbox. Hold the first turn until the test
// observes both the running card and the actual live node in the Hub.
function codex() {
  const fs=require('node:fs'),assert=require('node:assert/strict')
  const home=process.env.HOME
  if (process.argv[2]==='login' && process.argv[3]==='status') return
  assert.equal(process.argv[2],'app-server')
  const output=value=>console.log(JSON.stringify({jsonrpc:'2.0',...value}))
  const record=value=>fs.appendFileSync(home+'/calls',JSON.stringify(value)+'\n')
  const model='gpt-fixture',effort='high',threadId='test-group-thread'
  require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
    const {id,method,params:p}=JSON.parse(line)
    if (id==null) return
    const reply=result=>output({id,result})
    if (method==='initialize') return reply({})
    if (method==='model/list') return reply({data:[{model,id:model,isDefault:true,
      defaultReasoningEffort:'low',supportedReasoningEfforts:[{reasoningEffort:'low'},{reasoningEffort:effort}]}]})
    if (method==='thread/start' || method==='thread/resume') {
      record({method,cwd:p.cwd,model:p.model,effort:p.config.model_reasoning_effort,thread:p.threadId,approval:p.approvalPolicy})
      return reply({thread:{id:threadId},model,reasoningEffort:effort})
    }
    assert.equal(method,'turn/start')
    const text=p.input[0].text
    const first=text.includes('青松一号'),second=text.includes('复述代号')
    const turnId=first?'turn1':second?'turn2':'turn3'
    record({method,turnId,thread:p.threadId,text,model:p.model,effort:p.effort})
    reply({turn:{id:turnId,status:'inProgress'}})
    const message=(turnId,text)=>output({method:'item/completed',params:{threadId,turnId,
      item:{type:'agentMessage',phase:'final_answer',id:'item-'+turnId,text}}})
    const finish=()=>{
      if (first && !fs.existsSync(home+'/release')) return setTimeout(finish,40)
      if (!first) message('turn1','迟到旧轮输出')
      if (first) fs.writeFileSync(home+'/memo','青松一号')
      const answer=first?'已记住青松一号':second?'代号是'+fs.readFileSync(home+'/memo','utf8'):'未完成片段'
      message(turnId,answer)
      output({method:'turn/completed',params:{threadId,turnId,turn:{id:turnId,status:first||second?'completed':'failed'}}})
    }
    setTimeout(finish,40)
  })
}

function simulatedSdk(){
  const cards=[],sockets=[]
  function write(method,{path,data}) {
    const body=JSON.parse(data.content)
    const id=method==='reply'?'om_card_'+cards.length:path.message_id
    cards.push({id,method,source:path.message_id,title:body.header.title.content,text:body.elements[0].text.content,
      thread:data.reply_in_thread,shared:body.config.update_multi})
    return {code:0,data:{message_id:id}}
  }
  class Client {
    async request(){return {code:0,bot:{open_id:'ou_self'}}}
    im={message:{reply:r=>write('reply',r),patch:r=>write('patch',r)}}
  }
  class EventDispatcher { register(map){return map} }
  class WSClient {
    start({eventDispatcher}){this.emit=eventDispatcher['im.message.receive_v1'];sockets.push(this)}
    close(){this.closed=true}
  }
  const factory=options=>createFeishuChannel({...options,loadSdk:async()=>({Client,EventDispatcher,WSClient})})
  async function emit(id,text,user='ou_one',parent='') {
    const ws=await until('模拟长连接',()=>sockets.find(s=>!s.closed))
    ws.emit({app_id:binding.appId,tenant_key:'demo',sender:{sender_type:'user',sender_id:{open_id:user}},
      message:{message_id:id,chat_id:binding.chatId,chat_type:'group',message_type:'text',parent_id:parent,
        mentions:[{key:'@_user_1',id:{open_id:'ou_self'}}],content:JSON.stringify({text:'@_user_1 '+text})}})
  }
  return {factory,cards,emit}
}

async function setup(t,{wrongResult=false,legacy=false}={}) {
  const home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'mf-inbox-live-')))
  const cwd=path.join(home,'project'),vaultDir=path.join(home,'vault')
  for (const dir of [cwd,vaultDir]) fs.mkdirSync(dir)
  fs.writeFileSync(path.join(home,'codex'),'#!'+process.execPath+'\n('+codex.toString()+')()\n',{mode:0o700})
  fs.writeFileSync(path.join(home,'calls'),'')
  const calls=()=>fs.readFileSync(path.join(home,'calls'),'utf8').split('\n').filter(Boolean).map(JSON.parse)
  const task={id:'task',title:'群专用',kind:'task',runtime:'direct',agent:'codex',model:'gpt-fixture',effort:'high',
    host:'mini',workDir:cwd,workDirHost:'mini',prompt:'原任务草稿',accessLimit:'default',inputs:[],outputs:[],messageQueue:[]}
  const page={id:'p',title:'群工作区',projectHost:'mini',workDir:cwd,nodes:[
    {...task,id:'parent',title:'虚构上级'},
    {...task,parentId:'parent'},
    {...task,id:'child',title:'虚构下级',parentId:'task'}
  ]}
  fs.writeFileSync(path.join(home,'hub-state.json'),JSON.stringify({activePageId:'p',pages:[page]}))
  const token=randomUUID(),sdk=simulatedSdk(),unexpected=[],jobs=[]
  const prior=process.env.MINDFLOW_FEISHU_INBOX
  process.env.MINDFLOW_FEISHU_INBOX='1'
  const {server,buildSnapshot}=createStandaloneHub({dataDir:home,authToken:token,adminToken:'',nativeOnly:true,
    requireNativeWorker:true,defaultWorker:'other',feishuChannelFactory:sdk.factory,
    botFetch:async()=>{unexpected.push('botFetch');throw Error('unexpected outbound notification')}})
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  const hubUrl='http://127.0.0.1:'+server.address().port
  const module=new URL('../mindflow-hub/worker-agent.mjs',import.meta.url)
  const child=spawn(process.execPath,['--input-type=module','-e',`
    import {startMindflowWorkerConnector} from ${JSON.stringify(module.href)}
    process.once('message',config=>{
      const send=globalThis.fetch
      const resultJobs=new Map()
      globalThis.fetch=async(url,init)=>{
        if (new URL(url).origin!==config.hubUrl) {
          process.send({outside:true})
          throw Error('non-loopback fetch')
        }
        if (url.endsWith('/api/worker/heartbeat')) {
          const body=JSON.parse(init.body)
          process.send({type:'heartbeat',capable:body.capabilities.feishuTurnResult})
          if (config.legacy) {
            delete body.capabilities.feishuTurnResult
            init={...init,body:JSON.stringify(body)}
          }
        }
        if (url.endsWith('/api/worker/result')) {
          const body=JSON.parse(init.body)
          const query=resultJobs.get(body.jobId)
          if (query) process.send({type:'receipt',query,result:body.result})
          if (query && config.wrongResult && body.result?.state==='done') {
            body.result.requestId='feishu:'+'0'.repeat(64)
            body.result.text='另一轮的完整回答'
            process.send({type:'injected-wrong-request'})
            init={...init,body:JSON.stringify(body)}
          }
        }
        const res=await send(url,{...init,redirect:'error'})
        if (res.ok && /worker\\/(heartbeat|poll)/.test(url)) {
          const {jobs=[]}=await res.clone().json()
          for (const {jobId,type,payload} of jobs) {
            if (type==='feishuTurnResult') resultJobs.set(jobId,payload)
            process.send({type,nodeId:payload.node?.id,sid:payload.node?.orcaSessionId,requestId:payload.requestId})
          }
        }
        return res
      }
      const worker=startMindflowWorkerConnector(config)
      process.once('disconnect',()=>{worker.stop();process.exit(0)})
      worker.triggerHeartbeat()
    })`],{cwd:home,stdio:['ignore','ignore','ignore','ipc'],env:{
      HOME:home,TMPDIR:path.dirname(home),PATH:home,CODEX_BIN:path.join(home,'codex'),MINDFLOW_NATIVE_ONLY:'1',
      MINDFLOW_TEST_CODEX:'1',MINDFLOW_TEST_DIRECT_CATALOG:'1',NODE_TEST_CONTEXT:'child-v8',
      CONTEXT_DOCK_DISABLE_ORCA_DB:'1',CONTEXT_DOCK_VAULT:vaultDir
    }})
  const exited=once(child,'exit')
  child.on('message',m=>m.outside?unexpected.push('outside'):jobs.push(m))
  t.after(async()=>{
    if (prior===undefined) delete process.env.MINDFLOW_FEISHU_INBOX
    else process.env.MINDFLOW_FEISHU_INBOX=prior
    fs.writeFileSync(path.join(home,'release'),'')
    if (child.connected) child.disconnect()
    const timer=setTimeout(()=>child.kill(),1500)
    try {await exited} finally {clearTimeout(timer)}
    server.closeAllConnections()
    await new Promise(done=>server.close(done))
    fs.rmSync(home,{recursive:true,force:true})
  })
  child.send({workerId:'mini',workerName:'Mini Fixture',hubUrl,token,vaultDir,heartbeatIntervalMs:250,wrongResult,legacy})
  async function request(name,input) {
    const res=await fetch(hubUrl+'/api/request',{method:'POST',redirect:'error',signal:AbortSignal.timeout(8000),
      headers:{'Content-Type':'application/json',Authorization:'Bearer '+token},
      body:JSON.stringify({name:'mindflow.'+name,input})})
    const data=await res.json()
    if (!data.ok) throw Error(data.error)
    return data.output
  }
  const save=fields=>request('mutate',{op:'upsertBotTarget',pageId:'p',...fields})
  const node=()=>buildSnapshot().pages[0].nodes.find(n=>n.id==='task')
  await until('Mini Codex 目录',()=>buildSnapshot().catalog.hosts.find(h=>h.id==='mini')?.directStatus?.codex==='ready')
  assert.ok(jobs.some(j=>j.type==='heartbeat' && j.capable===true))
  return {...sdk,save,node,request,calls,cwd,unexpected,jobs,release:()=>fs.writeFileSync(path.join(home,'release'),'')}
}

test('飞书旧入口保持 text，未经重新确认不能升级成群共享节点',async t=>{
  const f=await setup(t)
  const {botTargets:[bot]}=await f.save(binding)
  assert.equal(bot.inboxMode,'text')
  await assert.rejects(f.save({...binding,botId:bot.id,inboxMode:'mindflow'}),/确认/)
  await assert.rejects(f.save({...enabled,botId:bot.id,confirmMindflow:false}),/确认/)
  assert.equal((await f.request('getSnapshot',{})).botTargets[0].inboxMode,'text')
  await f.emit('om_text','没有独立问答密钥')
  await until('受限问答无能力',()=>f.cards.find(c=>c.title.startsWith('失败')))
  assert.deepEqual(f.calls(),[])
  assert.deepEqual(f.unexpected,[])
})

test('固定机未声明精确轮次能力时拒绝执行，不回退到聊天尾部或独立 API',async t=>{
  const f=await setup(t,{legacy:true})
  await f.save(enabled)
  await f.emit('om_legacy','记住青松一号')
  await until('旧 Worker 明确失败',()=>f.cards.some(c=>c.title.startsWith('失败')))
  assert.deepEqual(f.calls(),[])
  assert.deepEqual(f.jobs.filter(j=>j.type!=='heartbeat'),[])
  assert.deepEqual(f.unexpected,[])
})

for (const wrongResult of [false,true]) test(wrongResult
  ? '同会话错误 requestId 的完成回执不得发群或重试'
  : '已授权既有节点首条群消息从原线程继续，只发布当轮最终回复',async t=>{
  const f=await setup(t,{wrongResult})
  f.release()
  await f.request('runNode',{...target,promptOverride:'记住青松一号',runtime:'direct',requestId:randomUUID()})
  const sid=await until('原节点已有回复',async()=>{
    const sid=f.node().orcaSessionId
    if (!sid) return
    const chat=await f.request('readChat',{...target,expectedSessionId:sid,sessionHost:'mini'})
    if (chat.state==='done' && chat.entries.at(-1)?.text==='已记住青松一号') return sid
  })
  await f.save(enabled)
  await f.emit('om_existing','复述代号')
  const last=await until('原会话终态',()=>f.cards.find(c=>/^(失败|已完成)/.test(c.title)))
  assert.equal(f.jobs.some(j=>j.type==='injected-wrong-request'),wrongResult)
  if (wrongResult) {
    assert.match(last.title,/^失败/)
    assert.doesNotMatch(JSON.stringify(f.cards),/已完成|青松一号/)
  } else {
    assert.match(last.title,/^已完成/)
    assert.equal(last.text,'代号是青松一号')
    assert.equal(last.id,f.cards[0].id)
  }
  assert.equal(f.node().orcaSessionId,sid)
  assert.deepEqual(f.calls().filter(c=>c.method.startsWith('thread/')).map(c=>c.method),['thread/start','thread/resume'])
  assert.equal(f.cards.filter(c=>c.method==='reply').length,1)
  assert.doesNotMatch(JSON.stringify(f.cards),/另一轮的完整回答|迟到旧轮输出|已记住青松一号/)
  assert.deepEqual(f.unexpected,[])
})

test('飞书群共享固定 Mini 原生节点，第二位成员续聊，拒绝错轮和失败片段',async t=>{
  const f=await setup(t)
  const {botTargets:[bot]}=await f.save(enabled)
  assert.equal(bot.inboxMode,'mindflow')
  await assert.rejects(f.save({...enabled,appId:'cli_second',chatId:'oc_other',name:'另一群'}),/一个群入口/)
  const saved=(await f.request('getSnapshot',{})).botTargets
  assert.deepEqual(saved.map(b=>[b.id,b.inboxMode]),[[bot.id,'mindflow']])
  const writes=id=>{
    const root=f.cards.find(c=>c.method==='reply' && c.source===id)
    return root?f.cards.filter(c=>c.id===root.id):[]
  }
  async function terminal(id,expected) {
    const last=await until(id+' 终态',()=>writes(id).find(c=>/^(已完成|失败)/.test(c.title)))
    const rows=writes(id)
    assert.ok(last.title.startsWith(expected),last.title)
    assert.equal(rows[0].thread,true)
    assert.ok(rows[0].title.startsWith('排队中'))
    assert.ok(rows.some(c=>c.title.startsWith('执行中')))
    assert.ok(rows.every(c=>c.shared))
    assert.ok(rows.slice(1).every(c=>c.method==='patch' && c.source===rows[0].id))
    return last
  }
  await f.emit('om_denied','不应派发','ou_denied')
  await f.emit('om_first','记住青松一号')
  await f.emit('om_first','记住青松一号')
  const sid=await until('原节点进入执行中',()=>{
    const node=f.node()
    if (writes('om_first').some(c=>c.title.startsWith('失败'))) assert.fail('首轮未确认，任务类型 '+f.jobs.map(j=>j.type))
    if (node.liveState==='working' && f.calls().some(c=>c.turnId==='turn1')) return node.orcaSessionId
  })
  assert.ok(writes('om_first').some(c=>c.title.startsWith('执行中')))
  assert.equal(writes('om_first').some(c=>c.title.startsWith('已完成')),false)
  const history=()=>f.request('readChat',{...target,expectedSessionId:sid,sessionHost:'mini'})
  const active=await history()
  assert.equal(active.orcaSessionId,sid)
  assert.ok(active.entries.some(e=>e.role==='user' && e.text.includes('记住青松一号')))
  await until('只读查询看到执行中',()=>f.jobs.some(j=>j.type==='receipt' && j.result?.state==='working'))
  f.release()
  const first=await terminal('om_first','已完成')
  assert.equal(first.text,'已记住青松一号')
  await f.emit('om_second','复述代号','ou_two',first.id)
  assert.equal((await terminal('om_second','已完成')).text,'代号是青松一号')
  const chat=await history()
  assert.equal(chat.orcaSessionId,sid)
  assert.deepEqual(chat.entries.filter(e=>e.role==='assistant').map(e=>e.text),['已记住青松一号','代号是青松一号'])
  assert.equal(f.node().orcaSessionId,sid)
  assert.equal(f.node().host,'mini')
  assert.equal(f.cards.some(c=>c.source==='om_denied'),false)
  const threads=f.calls().filter(c=>c.method.startsWith('thread/'))
  assert.deepEqual(threads.map(c=>[c.method,c.thread]),[['thread/start',undefined],['thread/resume','test-group-thread']])
  for (const c of threads) {
    assert.equal(c.cwd,f.cwd)
    assert.equal(c.approval,'on-request')
    assert.equal(c.model,'gpt-fixture')
    assert.equal(c.effort,'high')
  }
  const turns=f.calls().filter(c=>c.method==='turn/start')
  assert.deepEqual(turns.map(c=>c.turnId),['turn1','turn2'])
  assert.ok(turns.every(c=>c.thread==='test-group-thread' && c.model==='gpt-fixture' && c.effort==='high'))
  for (const turn of turns) {
    assert.match(turn.text,/虚构上级/)
    assert.match(turn.text,/虚构下级/)
    assert.ok(!turn.text.includes(binding.appSecret))
  }
  assert.doesNotMatch(turns[1].text,/青松一号|不应派发/)
  await f.emit('om_fail','模拟失败')
  await terminal('om_fail','失败')
  assert.doesNotMatch(JSON.stringify(writes('om_fail')),/未完成片段|迟到旧轮输出|青松一号/)
  assert.equal(f.calls().filter(c=>c.method==='turn/start').length,3)
  const runs=f.jobs.filter(j=>j.type==='direct:restricted' || j.type==='direct:runNode')
  assert.deepEqual(runs.map(j=>[j.nodeId,j.sid || '']),[['task',''],['task',sid],['task',sid]])
  const ids=runs.map(j=>j.requestId)
  assert.equal(new Set(ids).size,3)
  const messages=['om_first','om_second','om_fail']
  assert.deepEqual(ids,messages.map(id=>'feishu:'+createHash('sha256')
    .update(JSON.stringify([binding.appId,'demo',binding.chatId,id])).digest('hex')))
  const receipts=f.jobs.filter(j=>j.type==='receipt')
  const answers=['已记住青松一号','代号是青松一号']
  for (const {query,result} of receipts) {
    const index=ids.indexOf(query.requestId)
    assert.ok(index>=0)
    assert.deepEqual(query,{orcaSessionId:sid,requestId:ids[index]})
    const state=result.state
    assert.ok(state==='working' || state===(index===2?'failed':'done'))
    assert.deepEqual(result,{...query,state,...(state==='done' && {text:answers[index]})})
  }
  assert.deepEqual(receipts.filter(r=>r.result.state!=='working').map(r=>r.result.requestId),ids)
  for (const id of ids) {
    assert.match(id,/^feishu:[a-f0-9]{64}$/)
    assert.ok(f.jobs.some(j=>j.type==='feishuTurnResult' && j.requestId===id))
  }
  assert.equal(f.jobs.some(j=>j.type==='feishuInbox'),false)
  assert.doesNotMatch(JSON.stringify(f.cards),/虚构上级|虚构下级|原任务草稿|fixture-only-secret/)
  assert.deepEqual(f.unexpected,[])
})
