import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {spawn} from 'node:child_process'
import {createHash,randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {setTimeout as delay} from 'node:timers/promises'
import {createStandaloneHub} from '../mindflow-hub/server.mjs'
import {createServer} from '../mindflow-relay/server.mjs'
import {createAuth} from '../mindflow-relay/auth.mjs'
import {png} from './photo-fixture.mjs'

const host='worker-book',pageId='board',nodeId='task'
const models={codex:'gpt-test',antigravity:'gemini-test'}
const effort={codex:'medium',antigravity:'high'}

// Only the two providers are simulated. Neither protocol accepts a resume.
function provider(){
  const fs=require('node:fs'),crypto=require('node:crypto'),assert=require('node:assert/strict')
  const [cmd,arg]=process.argv.slice(2)
  if(cmd==='models')return console.log('gemini-test-high\tGemini Test (High)')
  if(cmd==='login' && arg==='status')return
  const codex=cmd==='app-server'
  assert.ok(codex || cmd==='acp')
  const agent=codex?'codex':'antigravity',model=codex?'gpt-test':'gemini-test'
  const output=x=>console.log(JSON.stringify({jsonrpc:'2.0',...x}))
  const record=x=>fs.appendFileSync(process.env.HOME+'/events',JSON.stringify(x)+'\n')
  const options=[{id:'model',category:'model',currentValue:model,options:[{value:model}]},
    {id:'thought_level',currentValue:'high',options:[{value:'high'}]}]
  let thread
  require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
    const {id,method,params}=JSON.parse(line)
    if(id==null)return
    const reply=result=>output({id,result})
    if(method==='initialize')return reply({agentCapabilities:{promptCapabilities:{image:true}}})
    if(method==='model/list')return reply({data:[{id:model,model,isDefault:true,
      defaultReasoningEffort:'medium',supportedReasoningEfforts:[{reasoningEffort:'medium'}]}]})
    if(method===(codex?'thread/start':'session/new')){
      thread=crypto.randomUUID()
      record({kind:'start',agent,thread,cwd:params.cwd})
      return reply(codex?{thread:{id:thread},model,reasoningEffort:'medium'}:{sessionId:thread,configOptions:options})
    }
    assert.equal(method,codex?'turn/start':'session/prompt')
    assert.equal(codex?params.threadId:params.sessionId,thread)
    const blocks=codex?params.input:params.prompt
    const text=blocks.filter(b=>b.type==='text').map(b=>b.text).join('\n')
    const hashes=blocks.filter(b=>['image','localImage'].includes(b.type)).map(b=>{
      const bytes=codex?fs.readFileSync(b.path):Buffer.from(b.data,'base64')
      return crypto.createHash('sha256').update(bytes).digest('hex')
    })
    record({kind:'turn',agent,thread,text,hashes})
    const answer=agent+' test reply'
    if(!codex){
      if(text.includes('hold-gemini')){
        const timer=setInterval(()=>{
          if(!fs.existsSync(process.env.HOME+'/release'))return
          clearInterval(timer)
          reply({stopReason:'end_turn'})
        },40)
        timer.unref()
        return
      }
      output({method:'session/update',params:{sessionId:thread,update:{sessionUpdate:'agent_message_chunk',
        content:{type:'text',text:answer}}}})
      return reply({stopReason:'end_turn'})
    }
    const turnId=crypto.randomUUID(),ids={threadId:thread,turnId}
    reply({turn:{id:turnId,status:'inProgress'}})
    output({method:'item/completed',params:{...ids,item:{id:turnId,type:'agentMessage',text:answer}}})
    output({method:'turn/completed',params:{...ids,turn:{id:turnId,status:'completed'}}})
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

async function fixture(t){
  const home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'switch-phone-')))
  const cwd=path.join(home,'project'),vaultDir=path.join(home,'vault')
  const eventsFile=path.join(home,'events'),state=path.join(home,'hub-state.json')
  for(const dir of [cwd,vaultDir])fs.mkdirSync(dir)
  for(const file of ['codex','agy'])
    fs.writeFileSync(path.join(home,file),'#!'+process.execPath+'\n('+provider.toString()+')()\n',{mode:0o700})
  fs.writeFileSync(eventsFile,'')
  const events=()=>fs.readFileSync(eventsFile,'utf8').split('\n').filter(Boolean).map(JSON.parse)
  const node={id:nodeId,title:'Fixture',agent:'codex',runtime:'direct',model:models.codex,host,
    prompt:'saved draft',workDir:cwd,workDirHost:host,accessLimit:'default',orcaSessionId:'',inputs:[],outputs:[],messageQueue:[]}
  const page={id:pageId,title:'Demo',projectHost:host,workDir:cwd,nodes:[node,{...node,id:'child',parentId:nodeId}]}
  fs.writeFileSync(state,JSON.stringify({activePageId:pageId,pages:[page]}))
  const graph=()=>JSON.parse(fs.readFileSync(state,'utf8'))
  const current=()=>graph().pages[0].nodes[0]
  const token=randomUUID()
  const {server,buildSnapshot}=createStandaloneHub({dataDir:home,authToken:token,nativeOnly:true,defaultWorker:host})
  // Observe the relay → Hub boundary. A one-shot hook can change the fixture
  // after gateway validation but before the Hub consumes this exact request.
  const writes=[]
  let beforeRun
  server.prependListener('request',req=>{
    if(req.url!=='/api/request' || req.method!=='POST')return
    const chunks=[]
    req.on('data',chunk=>chunks.push(chunk))
    req.once('end',()=>{
      const {name,input}=JSON.parse(Buffer.concat(chunks))
      if(!['mindflow.runNode','mindflow.queue'].includes(name))return
      writes.push({name,expectedEngine:input.expectedEngine})
      if(name==='mindflow.runNode' && beforeRun){
        const change=beforeRun
        beforeRun=undefined
        const data=graph()
        change(data.pages[0].nodes[0])
        fs.writeFileSync(state,JSON.stringify(data))
      }
    })
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  const url='http://127.0.0.1:'+server.address().port
  const module=new URL('../mindflow-hub/worker-agent.mjs',import.meta.url)
  const child=spawn(process.execPath,['--input-type=module','-e',`
    import {startMindflowWorkerConnector} from ${JSON.stringify(module.href)}
    process.once('message',config=>{
      const worker=startMindflowWorkerConnector(config)
      process.once('disconnect',()=>{worker.stop();process.exit(0)})
      worker.triggerHeartbeat()
    })`],{cwd:home,stdio:['ignore','ignore','ignore','ipc'],env:{
      HOME:home,TMPDIR:path.dirname(home),PATH:home,CODEX_BIN:path.join(home,'codex'),MINDFLOW_NATIVE_ONLY:'1',
      MINDFLOW_TEST_CODEX:'1',MINDFLOW_TEST_DIRECT_CATALOG:'1',NODE_TEST_CONTEXT:'child-v8',
      CONTEXT_DOCK_DISABLE_ORCA_DB:'1',CONTEXT_DOCK_VAULT:vaultDir
    }})
  let relay
  const exited=once(child,'exit')
  t.after(async()=>{
    if(relay?.listening){
      relay.closeAllConnections()
      await new Promise(done=>relay.close(done))
    }
    if(child.connected)child.disconnect()
    const timer=setTimeout(()=>child.kill(),1500)
    try{await exited}finally{clearTimeout(timer)}
    server.closeAllConnections()
    await new Promise(done=>server.close(done))
    fs.rmSync(home,{recursive:true,force:true})
  })
  child.send({workerId:host,hubUrl:url,token,vaultDir,heartbeatIntervalMs:250})
  const mapping=path.join(home,'mapping.json')
  fs.writeFileSync(mapping,JSON.stringify({url,token,accounts:[{username:'owner',pageId}]}),{mode:0o600})
  const dir=path.join(home,'relay'),password=randomUUID()
  await createAuth({dir}).register('owner',password)
  relay=createServer({dir,hubConfig:mapping})
  relay.listen(0,'127.0.0.1')
  await once(relay,'listening')
  const endpoint='http://127.0.0.1:'+relay.address().port
  async function post(route,body,bearer,base=endpoint){
    const r=await fetch(base+route,{method:'POST',redirect:'error',signal:AbortSignal.timeout(10000),
      headers:{'Content-Type':'application/json',...(bearer && {Authorization:'Bearer '+bearer})},
      body:JSON.stringify(body)})
    const data=await r.json()
    if(!r.ok)throw Object.assign(Error(route+' '+r.status+' '+data.error),{status:r.status})
    return data
  }
  const login=await post('/login',{username:'owner',password})
  const guest=await post('/register',{username:'visitor',password:randomUUID()})
  const {devices}=await post('/devices',{},login.token)
  const deviceId=devices[0].id
  const phone=async(op,input={},account=login.token)=>{
    const {output}=await post('/request',{deviceId,body:{name:'mindflow.'+op,input}},account)
    const json=JSON.stringify(output)
    assert.ok(!json.includes(home) && !json.includes(token) && !/"(?:workDir|executionTarget|teamRoster)":/.test(json))
    return output
  }
  const archive=async(target,previous)=>{
    const {output}=await post('/api/request',{name:'mindflow.readChat',input:{...target,cursor:{previous}}},token,url)
    assert.equal(output.readOnly,true)
    return output.entries.map(e=>e.text).join('\n')
  }
  await until('both model catalogs',()=>{
    const w=buildSnapshot().catalog.hosts.find(h=>h.id===host)
    return w?.directStatus?.codex==='ready' && w.directStatus.antigravity==='ready'
  })
  const card=view=>view.pages[0].nodes.find(n=>n.id===nodeId)
  const snapshot=async()=>card(await phone('getSnapshot'))
  const send=(target,promptOverride,extra={})=>phone('runNode',{...target,promptOverride,
    runtime:'direct',requestId:randomUUID(),...extra})
  async function idle(agent){
    return until('idle '+agent,async()=>{
      const n=await snapshot()
      return n.agent===agent && n.liveState==='done' && n.orcaSessionId && !n.executionPending &&
        {pageId,nodeId,expectedSessionId:n.orcaSessionId}
    })
  }
  await send({pageId,nodeId,expectedSessionId:''},'first GPT prompt')
  const initial=await idle('codex')
  const history=async target=>(await phone('readChat',target)).entries.map(e=>e.text).join('\n')
  assert.match(await history(initial),/first GPT prompt/)
  async function config(target,agent){
    const catalog=await phone('executionCatalog',{...target,agent})
    assert.equal(catalog.agent,agent)
    assert.equal(catalog.workers.length,1)
    const [worker]=catalog.workers
    assert.match(worker.workerId,/^[a-f0-9]{64}$/)
    assert.equal(catalog.workerId,worker.workerId)
    assert.ok(worker.ready && worker.models.some(m=>m.model===models[agent] && m.efforts.includes(effort[agent])))
    return {...target,agent,workerId:worker.workerId,model:models[agent],effort:effort[agent],
      includeChildren:false,backgroundBrowser:false}
  }
  const release=()=>fs.writeFileSync(path.join(home,'release'),'')
  return {writes,onNextRun:change=>{beforeRun=change},initial,history,archive,guest,release,phone,config,current,events,idle,send,snapshot,card,cwd,graph,state}
}

async function select(f,choice){
  const reply=await f.phone('configureExecution',choice)
  assert.equal(reply.agent,choice.agent)
  assert.equal(reply.affectedCount,1)
  for(const n of [f.card(reply),await f.snapshot()]){
    assert.equal(n.orcaSessionId,choice.expectedSessionId)
    assert.equal(n.executionPending,true)
    assert.equal(n.workerId,choice.workerId)
    assert.equal(n.executionAgent,choice.agent)
    assert.equal(n.executionModel,choice.model)
    assert.equal(n.executionEffort,choice.effort)
    assert.equal(n.canQueue,false)
  }
}

test('mobile GPT → Gemini → GPT keeps one card and launches only on each explicit first turn',async t=>{
  const f=await fixture(t)
  const first=f.initial
  const gemini=await f.config(first,'antigravity')
  const codex=await f.config(first,'codex')
  assert.equal(gemini.workerId,codex.workerId)
  const original=f.current()
  const unchangedChild=f.graph().pages[0].nodes.find(n=>n.id==='child')
  await select(f,gemini)
  assert.match(await f.history(first),/first GPT prompt/)
  const cancelled=f.card(await f.phone('configureExecution',codex))
  assert.ok(!cancelled.executionPending)
  assert.equal(cancelled.orcaSessionId,first.expectedSessionId)
  assert.equal(f.current().agent,'codex')
  assert.ok(!f.current().executionTarget)
  await select(f,gemini)
  assert.equal(f.current().prompt,original.prompt)
  assert.equal(f.events().length,2)
  let target=first
  for(const [agent,prior,text] of [['antigravity','first GPT prompt','Gemini follow-up'],['codex','Gemini follow-up','GPT return']]){
    const before=f.events().length
    if(agent==='codex'){
      await assert.rejects(f.phone('configureExecution',codex))
      await select(f,await f.config(target,agent))
    }
    for(const patch of [{promptOverride:'/clear'},{steer:true},{answerQuestion:true},{expectedSessionId:'stale'}])
      await assert.rejects(f.send(target,'not a turn',patch))
    assert.equal(f.events().length,before)
    const requestId=randomUUID()
    const expectedEngine={agent,model:models[agent],effort:effort[agent]}
    const sent=f.writes.length
    const receipt=f.card(await f.send(target,text,{images:[png],requestId,expectedEngine}))
    assert.deepEqual(f.writes.slice(sent),[{name:'mindflow.runNode',expectedEngine}])
    assert.ok(!receipt.executionPending && !receipt.executionUnconfirmed)
    assert.equal(receipt.agent,agent)
    const next=await f.idle(agent)
    assert.equal(receipt.orcaSessionId,next.expectedSessionId)
    assert.notEqual(next.expectedSessionId,target.expectedSessionId)
    const history=await f.history(next)
    assert.ok(history.includes(prior))
    assert.ok(history.includes(text))
    assert.ok(history.includes(agent+' test reply'))
    const node=f.current()
    assert.equal(node.executionHistory.at(-1).orcaSessionId,target.expectedSessionId)
    assert.equal(node.accessLimit,'default')
    assert.equal(node.host,host)
    assert.equal(node.workDir,f.cwd)
    assert.equal(node.model,models[agent])
    assert.equal(node.effort,effort[agent])
    const events=f.events().slice(before)
    assert.deepEqual(events.map(e=>e.kind),['start','turn'])
    const [start,turn]=events
    assert.equal(start.cwd,f.cwd)
    assert.equal(turn.agent,agent)
    assert.equal(turn.thread,start.thread)
    assert.ok(turn.text.includes(prior) && turn.text.includes(text))
    assert.deepEqual(turn.hashes,[createHash('sha256').update(Buffer.from(png.dataUrl.split(',')[1],'base64')).digest('hex')])
    await assert.rejects(f.send(target,text,{requestId,images:[png],expectedEngine}))
    await assert.rejects(f.send(target,'stale retry'))
    assert.equal(f.events().length,before+2)
    target=next
  }
  assert.match(await f.archive(target,0),/first GPT prompt/)
  assert.match(await f.archive(target,1),/Gemini follow-up/)
  // Check separate mobile rows, not an old prompt quoted in handoff context.
  const chat=await f.phone('readChat',target)
  assert.equal(chat.orcaSessionId,target.expectedSessionId)
  assert.deepEqual(chat.entries.filter(e=>e.kind==='message').map(e=>[e.role,e.text]),[
    ['user','first GPT prompt'],['assistant','codex test reply'],
    ['user','Gemini follow-up'],['assistant','antigravity test reply'],
    ['user','GPT return'],['assistant','codex test reply']
  ])
  assert.equal(f.events().length,6,'reading both archives must not start another thread or turn')
  assert.equal(new Set(f.events().map(e=>e.thread)).size,3)
  const child=f.graph().pages[0].nodes.find(n=>n.id==='child')
  assert.ok(!child.orcaSessionId && !child.executionTarget)
  assert.deepEqual([child.agent,child.model,child.host],[unchangedChild.agent,unchangedChild.model,unchangedChild.host])
})

test('mobile explicit engine selection refuses invalid scope, permissions, models and queued cards',async t=>{
  const f=await fixture(t)
  const legacy=await f.phone('executionCatalog',f.initial)
  assert.ok(legacy.workers.some(w=>w.models.some(m=>m.model===models.codex)))
  const gemini=await f.config(f.initial,'antigravity')
  await assert.rejects(f.phone('configureExecution',gemini,f.guest.token),e=>[403,404].includes(e.status))
  for(const patch of [{pageId:'other'},{nodeId:'child'},{expectedSessionId:'wrong'},{agent:'unknown'},
    {workerId:host},{workerId:'a'.repeat(64)},{includeChildren:true},{accessLimit:'inherit'},
    {model:'antigravity::gemini-test'},{model:models.codex},{effort:'invalid'},{workDir:'/elsewhere'},
    {backgroundBrowser:true}]){
    await assert.rejects(f.phone('configureExecution',{...gemini,...patch}),e=>[400,403,409].includes(e.status))
    assert.ok(!f.current().executionTarget)
  }
  const graph=f.graph()
  graph.pages[0].nodes[0].messageQueue=[{id:'queued',text:'leave untouched'}]
  fs.writeFileSync(f.state,JSON.stringify(graph))
  await assert.rejects(f.phone('configureExecution',gemini))
  assert.equal(f.current().messageQueue[0].text,'leave untouched')
  assert.equal(f.current().accessLimit,'default')
  assert.equal(f.current().orcaSessionId,f.initial.expectedSessionId)
  assert.equal(f.events().length,2)
})

test('a live Gemini turn blocks selection and cannot fall back to the previous GPT thread',async t=>{
  const f=await fixture(t)
  const config=await f.config(f.initial,'antigravity')
  await select(f,config)
  const receipt=f.card(await f.send(f.initial,'hold-gemini'))
  const bound={pageId,nodeId,expectedSessionId:receipt.orcaSessionId}
  try{
    await until('Gemini working',async()=>f.events().length===4 && (await f.snapshot()).liveState==='working')
    await assert.rejects(f.phone('executionCatalog',{...bound,agent:'codex'}),e=>[403,409].includes(e.status))
    await assert.rejects(f.phone('configureExecution',{...config,...bound,agent:'codex',
      model:models.codex,effort:effort.codex}))
    assert.ok(!f.current().executionTarget)
    assert.equal(f.current().agent,'antigravity')
  }finally{f.release()}
  assert.deepEqual(await f.idle('antigravity'),bound)
  await f.history(bound)
  await f.config(bound,'codex')
  assert.equal(f.events().length,4)
})

test('moving the working directory after selection blocks first send instead of running the old engine',async t=>{
  const f=await fixture(t)
  await select(f,await f.config(f.initial,'antigravity'))
  const graph=f.graph()
  graph.pages[0].nodes[0].workDir=path.join(f.cwd,'changed')
  fs.writeFileSync(f.state,JSON.stringify(graph))
  await assert.rejects(f.send(f.initial,'must not run'))
  assert.equal(f.current().orcaSessionId,f.initial.expectedSessionId)
  assert.equal(f.events().length,2)
})

test('a cancelled or mismatched engine cannot fall through to the original mobile conversation',async t=>{
  const f=await fixture(t)
  const choice=await f.config(f.initial,'antigravity')
  const original=await f.config(f.initial,'codex')
  await select(f,choice)
  const {agent,model,effort}=choice
  const expectedEngine={agent,model,effort}
  const sent=f.writes.length
  const stale=pin=>f.send(f.initial,'cancelled first send',{expectedEngine:pin})
  const pinned=f.current()
  for(const pin of [{agent:'codex',model,effort},{agent,model:'another',effort},
    {agent,model,effort:''},{agent,model},{...expectedEngine,workerId:choice.workerId}]){
    await assert.rejects(stale(pin),e=>[400,403,409].includes(e.status))
    assert.deepEqual(f.current(),pinned)
  }
  await f.phone('configureExecution',original)
  const cancelled=f.current()
  assert.equal(cancelled.orcaSessionId,f.initial.expectedSessionId)
  assert.ok(!cancelled.executionTarget)
  await assert.rejects(stale(expectedEngine),{status:409})
  assert.equal(f.writes.length,sent,'gateway must reject before runNode or queue')
  assert.deepEqual(f.current(),cancelled)
  assert.equal(f.events().length,2)
})

test('Hub rejects a change between gateway validation and first send, with no queue or provider write',async t=>{
  const f=await fixture(t)
  const choice=await f.config(f.initial,'antigravity')
  const {agent,model,effort}=choice
  const expectedEngine={agent,model,effort}
  await select(f,choice)
  const confirmed=f.current().executionTarget
  for(const change of [
    node=>{node.executionTarget.model='another'},
    node=>{node.executionTarget.effort=''},
    node=>{node.executionTarget.agent='codex'},
    node=>{delete node.executionTarget}
  ]){
    const before=f.current()
    const sent=f.writes.length
    f.onNextRun(change)
    await assert.rejects(f.send(f.initial,'raced first send',{expectedEngine}),{status:409})
    assert.deepEqual(f.writes.slice(sent),[{name:'mindflow.runNode',expectedEngine}])
    change(before)
    assert.deepEqual(f.current(),before)
    assert.equal(f.events().length,2)
    // Restore only the simulated concurrent edit. Each case starts from
    // the same confirmed selection, including its original history binding.
    const graph=f.graph()
    graph.pages[0].nodes[0].executionTarget=confirmed
    fs.writeFileSync(f.state,JSON.stringify(graph))
  }
})
