import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {spawn} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {setTimeout as delay} from 'node:timers/promises'
import {createStandaloneHub} from '../mindflow-hub/server.mjs'
import {createAuth} from '../mindflow-relay/auth.mjs'
import {createServer} from '../mindflow-relay/server.mjs'

const pageId='board',nodeId='task',workerId='mini'
const threadId=randomUUID(),turnId=randomUUID()

// This program runs in a separate process. Only the test can end the open turn.
function appServer(threadId,turnId) {
  if (process.argv[2]==='login' && process.argv[3]==='status') return
  if (process.argv[2]!=='app-server') process.exit(1)
  const fs=require('node:fs'),home=process.env.HOME
  const send=data=>console.log(JSON.stringify({jsonrpc:'2.0',...data}))
  const event=(method,params)=>send({method,params:{threadId,turnId,...params}})
  const model='fixture'
  let running=false
  require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
    const {method,id,params}=JSON.parse(line)
    if (id==null) return
    const reply=result=>send({id,result})
    if (method==='initialize') return reply({})
    if (method==='model/list') return reply({data:[{id:model,model,isDefault:true,
      defaultReasoningEffort:'medium',supportedReasoningEfforts:[{reasoningEffort:'medium'}]}]})
    const text=params.input?.filter(i=>i.type==='text').map(i=>i.text).join('\n')
    const row={method,pid:process.pid,thread:params.threadId,expected:params.expectedTurnId,text}
    fs.appendFileSync(home+'/events',JSON.stringify(row)+'\n')
    if (method==='thread/start') return reply({thread:{id:threadId},model,reasoningEffort:'medium'})
    if (method==='turn/start' && !running && params.threadId===threadId) {
      running=true
      const turn={id:turnId,status:'inProgress'}
      reply({turn})
      event('turn/started',{turn})
      const timer=setInterval(()=>{
        if (!fs.existsSync(home+'/finish')) return
        clearInterval(timer)
        running=false
        event('item/completed',{item:{type:'agentMessage',id:'reply',text:'fixture complete'}})
        event('turn/completed',{turn:{id:turnId,status:'completed'}})
      },25)
      timer.unref()
      return
    }
    if (method==='turn/steer' && running && params.threadId===threadId && params.expectedTurnId===turnId)
      return reply({turnId})
    send({id,error:{code:-32602,message:'unexpected thread, turn or method'}})
  })
}

async function until(label,probe) {
  const deadline=Date.now()+10000
  do {
    const value=await probe()
    if (value) return value
    await delay(80)
  } while (Date.now()<deadline)
  assert.fail('Timed out waiting for '+label)
}

async function listen(t,server) {
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(async()=>{
    const closed=once(server,'close')
    server.close()
    server.closeAllConnections()
    await closed
  })
  return 'http://127.0.0.1:'+server.address().port
}

async function post(url,body,token) {
  const res=await fetch(url,{method:'POST',redirect:'error',signal:AbortSignal.timeout(15000),
    headers:{'Content-Type':'application/json',...(token && {Authorization:'Bearer '+token})},
    body:JSON.stringify(body)})
  return {...await res.json(),status:res.status}
}

async function worker(t,home,config) {
  const exe=path.join(home,'codex')
  fs.writeFileSync(exe,'#!'+process.execPath+'\n('+appServer.toString()+')('+JSON.stringify(threadId)+','+JSON.stringify(turnId)+')\n',{mode:0o700})
  const module=new URL('../mindflow-hub/worker-agent.mjs',import.meta.url)
  const child=spawn(process.execPath,['--input-type=module','-e',`
    import {startMindflowWorkerConnector} from ${JSON.stringify(module.href)}
    process.once('message',async config=>{
      const w=startMindflowWorkerConnector(config)
      process.once('disconnect',()=>{w.stop();process.exit(0)})
      await w.triggerHeartbeat()
      process.send('ready')
    })`],{cwd:home,stdio:['ignore','ignore','ignore','ipc'],env:{
      HOME:home,TMPDIR:path.dirname(home),PATH:home,CODEX_BIN:exe,MINDFLOW_NATIVE_ONLY:'1',
      MINDFLOW_TEST_CODEX:'1',MINDFLOW_TEST_DIRECT_CATALOG:'1',NODE_TEST_CONTEXT:'child-v8',
      CONTEXT_DOCK_DISABLE_ORCA_DB:'1',CONTEXT_DOCK_VAULT:config.vaultDir
    }})
  const exited=once(child,'exit')
  t.after(async()=>{
    if (child.connected) child.disconnect()
    const timer=setTimeout(()=>child.kill(),1500)
    try {await exited} finally {clearTimeout(timer)}
  })
  const ready=once(child,'message',{signal:AbortSignal.timeout(10000)})
  child.send({...config,workerId,nativeCodex:true,heartbeatIntervalMs:250})
  assert.equal((await ready)[0],'ready')
}

// Observe the real HTTP boundary. Drop one successful Hub response only after
// the write has completed, leaving the relay unable to tell whether it ran.
function observe(server) {
  const trace={beats:[],writes:[],drop:null,lost:0}
  server.on('request',(req,res)=>{
    if (!['/api/worker/heartbeat','/api/request'].includes(req.url)) return
    const chunks=[]
    req.on('data',c=>chunks.push(c))
    req.once('end',()=>{
      const {agents,name,input}=JSON.parse(Buffer.concat(chunks).toString())
      if (agents) trace.beats.push(...agents)
      if (!['mindflow.runNode','mindflow.queue'].includes(name)) return
      trace.writes.push({name,input})
      if (trace.drop?.(input)) {
        trace.drop=null
        const end=res.end
        res.end=function(...args) {
          if (res.statusCode!==200) return end.apply(this,args)
          trace.lost++
          res.destroy()
          return res
        }
      }
    })
  })
  return trace
}

async function fixture(t,root) {
  function dir(name) {
    const p=path.join(root,name)
    fs.mkdirSync(p,{mode:0o700})
    return p
  }
  const dataDir=dir('hub'),home=dir('worker'),workDir=dir('project'),token=randomUUID()
  const node={id:nodeId,title:'Task',agent:'codex',runtime:'direct',model:'default',host:workerId,
    workDir,workDirHost:workerId,orcaSessionId:'',inputs:[],outputs:[],messageQueue:[]}
  const page={id:pageId,title:'Board',projectId:'demo',projectHost:workerId,workDir,nodes:[node]}
  fs.writeFileSync(path.join(dataDir,'hub-state.json'),JSON.stringify({activePageId:pageId,pages:[page]}))
  fs.writeFileSync(path.join(home,'events'),'')
  const {server}=createStandaloneHub({dataDir,authToken:token,adminToken:''})
  const trace=observe(server)
  const url=await listen(t,server)
  await worker(t,home,{hubUrl:url,token,projectDirs:{demo:workDir},vaultDir:dir('vault')})
  const relayDir=path.join(root,'relay'),username='tester',password=randomUUID()
  await createAuth({dir:relayDir}).register(username,password)
  const hubConfig=path.join(root,'mapping.json')
  fs.writeFileSync(hubConfig,JSON.stringify({url,token,accounts:[{username,pageId}]}),{mode:0o600})
  const relay=await listen(t,createServer({dir:relayDir,hubConfig}))
  const login=await post(relay+'/login',{username,password})
  assert.ok(login.token)
  const {devices}=await post(relay+'/devices',{},login.token)
  const deviceId=devices[0].id
  async function phone(op,input={}) {
    const result=await post(relay+'/request',{deviceId,body:{name:'mindflow.'+op,input}},login.token)
    const json=JSON.stringify(result)
    for (const key of [threadId,turnId,'steerTurnId','expectedTurnId',root,token,trace.handle].filter(Boolean))
      assert.ok(!json.includes(key),'private Hub data in phone response')
    return result
  }
  const card=async()=>{
    const res=await phone('getSnapshot')
    assert.equal(res.status,200)
    return res.output.pages[0].nodes[0]
  }
  const events=()=>fs.readFileSync(path.join(home,'events'),'utf8').split('\n').filter(Boolean).map(JSON.parse)
  const message=(promptOverride,expectedSessionId='')=>({pageId,nodeId,expectedSessionId,
    promptOverride,runtime:'direct',requestId:randomUUID()})
  const opened=await phone('runNode',message('hold-open'))
  assert.equal(opened.status,200,'launch native turn')
  assert.equal(opened.output.dispatchQueued,false)
  const agent=await until('Worker heartbeat with steerTurnId',()=>trace.beats.find(a=>a.steerTurnId))
  trace.handle=agent.steerTurnId
  assert.match(trace.handle,/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  assert.notEqual(trace.handle,turnId)
  const hub=await until('Hub node with steerTurnId',async()=>{
    const snap=await post(url+'/api/request',{name:'mindflow.getSnapshot',input:{}},token)
    const row=snap.output.pages[0].nodes[0]
    return row.steerTurnId && row
  })
  assert.equal(hub.steerTurnId,agent.steerTurnId)
  assert.ok(agent.orcaSessionId)
  assert.equal(hub.orcaSessionId,agent.orcaSessionId)
  const active=await card()
  assert.equal(active.orcaSessionId,agent.orcaSessionId)
  assert.equal(active.canSteer,true)
  assert.match(active.steerToken,/^[a-f0-9]{64}$/)
  const target={pageId,nodeId,expectedSessionId:agent.orcaSessionId}
  const send=text=>message(text,agent.orcaSessionId)
  const finish=async()=>{
    fs.writeFileSync(path.join(home,'finish'),'')
    const done=await until('idle after original turn',async()=>{
      const n=await card()
      return n.liveState==='done' && n
    })
    assert.equal(done.orcaSessionId,target.expectedSessionId)
    assert.ok(!done.canSteer && !done.steerToken && !done.queueCount)
  }
  return {trace,phone,active,send,target,card,events,finish}
}

for (const queued of [false,true]) {
  const route=queued?'queue sendNow':'composer'
  test('mobile '+route+' steers the live native turn once even when the Hub receipt is lost',{timeout:45000},async t=>{
    const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'mobile-steer-')))
    try {
      const {phone,active,send,target,card,trace,events,finish}=await fixture(t,root)
      const op=queued?'queue':'runNode'
      const isSteer=input=>queued?input.op==='sendNow':input.steer===true
      const writes=()=>trace.writes.filter(w=>isSteer(w.input))
      // A heartbeat during turn/steer hides the handle until the next heartbeat
      // after the receipt. Poll only snapshots, never retry the write here.
      const sameTurn=()=>until('original steer token to return',async()=>{
        const n=await card()
        assert.equal(n.orcaSessionId,target.expectedSessionId)
        assert.equal(n.liveState,'working')
        if (!n.canSteer && n.steerToken===undefined) return
        assert.equal(n.canSteer,true)
        assert.equal(n.steerToken,active.steerToken)
        return n
      })
      async function prepare(text) {
        const n=await sameTurn()
        if (!queued) return {...send(text),steer:true,steerToken:n.steerToken}
        const enqueued=await phone('runNode',send(text))
        assert.equal(enqueued.status,200)
        assert.equal(enqueued.output.dispatchQueued,true)
        const next=await sameTurn()
        assert.equal(next.queueCount,1)
        const [item]=next.queueItems
        assert.equal(item.text,text)
        assert.equal(item.canSteer,true)
        assert.equal(item.canSendNow,true)
        assert.match(item.itemId,/^[a-f0-9]{64}$/)
        return {...target,op:'sendNow',expectedQueueRevision:next.queueRevision,itemId:item.itemId}
      }
      const first=await prepare('fixture-insert-one')
      const forged=queued?{...first,expectedQueueRevision:first.expectedQueueRevision+1}:
        {...first,steerToken:'0'.repeat(64)}
      for (const invalid of [forged,{...first,expectedTurnId:trace.handle}])
        assert.ok([400,403,409].includes((await phone(op,invalid)).status))
      assert.equal(writes().length,0)
      const result=await phone(op,first)
      assert.equal(result.status,200,'steer confirmed')
      if (queued) assert.ok(!result.output.snapshot.pages[0].nodes[0].queueCount)
      else assert.equal(result.output.dispatchQueued,false)
      assert.equal(writes().length,1)
      assert.equal(events().filter(e=>e.method==='turn/steer').length,1)
      const second=await prepare('fixture-insert-two')
      trace.drop=isSteer
      const lost=await phone(op,second)
      assert.equal(trace.lost,1)
      assert.equal(lost.status,504)
      // Prove replay is rejected even after steering is available again.
      await sameTurn()
      assert.equal((await phone(op,second)).status,409,'replay denied')
      const current=await card()
      assert.equal(current.orcaSessionId,target.expectedSessionId)
      assert.equal(current.liveState,'working')
      assert.ok(!current.queueCount)
      assert.equal(writes().length,2)
      for (const [i,{name,input}] of writes().entries()) {
        const request=[first,second][i]
        assert.equal(name,'mindflow.'+op)
        assert.equal(input.expectedTurnId,trace.handle)
        assert.equal(input.expectedSessionId,target.expectedSessionId)
        assert.ok(!Object.hasOwn(input,'steerToken'))
        if (queued) {
          assert.equal(input.expectedQueueRevision,request.expectedQueueRevision)
          assert.notEqual(input.itemId,request.itemId)
        } else assert.ok(input.requestId.endsWith(':'+request.requestId))
      }
      await finish()
      if (!queued) {
        const stale={...send('expired-turn'),steer:true,steerToken:active.steerToken}
        assert.equal((await phone('runNode',stale)).status,409)
        assert.equal(writes().length,2)
      }
      const chat=await phone('readChat',target)
      assert.equal(chat.status,200)
      const texts=chat.output.entries.map(entry=>entry.text)
      for (const label of ['fixture-insert-one','fixture-insert-two','fixture complete'])
        assert.equal(texts.filter(text=>text===label).length,1,'one history entry for '+label)
      const calls=events()
      assert.deepEqual(calls.map(c=>c.method),['thread/start','turn/start','turn/steer','turn/steer'])
      assert.equal(new Set(calls.map(c=>c.pid)).size,1)
      assert.deepEqual(calls.slice(2).map(c=>[c.thread,c.expected,c.text]),[
        [threadId,turnId,'fixture-insert-one'],[threadId,turnId,'fixture-insert-two']])
    } finally {
      t.after(()=>fs.rmSync(root,{recursive:true,force:true}))
    }
  })
}
