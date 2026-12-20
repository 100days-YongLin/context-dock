import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {createHash,randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {createStandaloneHub} from '../mindflow-hub/server.mjs'
import {createServer} from '../mindflow-relay/server.mjs'
import {createAuth} from '../mindflow-relay/auth.mjs'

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

async function http(url,token,body) {
  const res=await fetch(url,{method:body?'POST':'GET',signal:AbortSignal.timeout(5000),redirect:'error',
    headers:{'Content-Type':'application/json',...(token && {Authorization:'Bearer '+token})},
    body:JSON.stringify(body)})
  return {...await res.json(),status:res.status}
}

async function probe(url,token,w,requestId,seen=false) {
  const {jobs}=await http(url+'/api/worker/poll?workerId='+w.id,token)
  assert.equal(jobs.length,1)
  const [{jobId,type,payload}]=jobs
  assert.equal(type,'direct:verifyDelivery')
  assert.equal(payload.mobileProbe,true)
  assert.equal(payload.orcaSessionId,w.sid)
  const digest=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex')
  const directKey=digest(['direct',requestId])
  const proofId=digest([w.sid,directKey])
  assert.deepEqual(payload.proof,{directKey,id:proofId})
  const reply=await http(url+'/api/worker/result',token,{workerId:w.id,jobId,ok:true,
    result:{workerId:w.id,orcaSessionId:w.sid,proofId,mobileSeen:seen}})
  assert.equal(reply.matched,true)
}

function worker(id,agent,state) {
  const sid=randomUUID().replace(/^(.{14})./,'$18')
  const target={pageId:'board',nodeId:id,expectedSessionId:sid}
  const node={id,agent,host:id,launchedHost:id,orcaSessionId:sid,runtime:'direct',title:id,
    model:'default',workDir:'/fixture-private/'+id,inputs:[],outputs:[],messageQueue:[]}
  const row={agent,runtime:'direct',orcaSessionId:sid,state,updatedAt:Date.now(),lastActivityAt:Date.now()}
  return {id,sid,target,node,row,label:'Machine '+id}
}

test('phone and PC share live Hub progress, owner routing and a single confirmed queue delivery',{timeout:30000},async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'mobile-hub-live-'))
  for (const [key,value] of Object.entries({HOME:root,TMPDIR:root,PATH:'',MINDFLOW_DISABLE_QUEUE_DRAIN:'0'})) {
    const old=process.env[key]
    process.env[key]=value
    t.after(()=>{if (old===undefined) delete process.env[key];else process.env[key]=old})
  }
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}))
  assert.equal(os.homedir(),root)
  const a=worker('alpha','codex','working'),b=worker('beta','antigravity','done')
  const dataDir=path.join(root,'hub'),dir=path.join(root,'relay')
  fs.mkdirSync(dataDir)
  const file=path.join(dataDir,'hub-state.json')
  fs.writeFileSync(file,JSON.stringify({activePageId:'board',pages:[
    {id:'board',title:'Demo',nodes:[a.node,b.node]},
    {id:'hidden',title:'fixture-private',nodes:[]}
  ]}))
  const token=randomUUID()
  const {server}=createStandaloneHub({dataDir,authToken:token})
  const url=await listen(t,server)
  async function api(route,body) {
    const reply=await http(url+'/api/'+route,token,body)
    assert.equal(reply.ok,true,reply.error)
    return reply
  }
  const pc=async()=> (await api('request',{name:'mindflow.getSnapshot',input:{}})).output
  const node=(snap,w)=>snap.pages.find(p=>p.id==='board').nodes.find(n=>n.id===w.id)
  async function heartbeat(w,state=w.row.state,answer='',accessMode) {
    const now=Math.max(Date.now(),w.row.updatedAt+1)
    Object.assign(w.row,{state,lastActivityAt:now,updatedAt:now,lastAssistantMessage:answer})
    const {jobs}=await api('worker/heartbeat',{workerId:w.id,label:w.label,agents:[w.row],
      capabilities:{mobileReceiptProbe:true,orcaAvailable:false,directEngines:{[w.row.agent]:true},
        ...(accessMode && {accessMode,accessLimit:true})}})
    assert.deepEqual(jobs,[])
  }
  async function claim(w,type) {
    const {jobs}=await api('worker/poll?workerId='+w.id)
    assert.equal(jobs.length,1)
    const [job]=jobs
    assert.equal(job.type,'direct:'+type)
    assert.equal((job.payload.node || job.payload).orcaSessionId,w.sid)
    return job
  }
  async function confirm(w,job,data) {
    const {matched}=await api('worker/result',{workerId:w.id,jobId:job.jobId,ok:true,
      result:{workerId:w.id,orcaSessionId:w.sid,...data}})
    assert.equal(matched,true)
  }
  await heartbeat(a)
  await heartbeat(b)
  const auth=createAuth({dir})
  const password=randomUUID()
  await auth.register('owner',password)
  const hubConfig=path.join(root,'mapping.json')
  fs.writeFileSync(hubConfig,JSON.stringify({url,token,accounts:[{username:'owner',pageId:'board'}]}),{mode:0o600})
  const relay=await listen(t,createServer({dir,hubConfig}))
  const owner=(await http(relay+'/login',null,{username:'owner',password})).token
  const other=(await http(relay+'/register',null,{username:'visitor',password:randomUUID()})).token
  assert.ok(owner && other && owner!==other)
  async function phone(route,body,account=owner) {
    const reply=await http(relay+'/'+route,account,body)
    const raw=JSON.stringify(reply)
    for (const secret of [token,owner,other,'fixture-private']) assert.ok(!raw.includes(secret))
    return reply
  }
  const directory=await phone('devices',{initialSnapshot:true})
  assert.equal(directory.devices.length,1)
  const deviceId=directory.devices[0].id
  assert.equal(directory.initialSnapshot.deviceId,deviceId)
  const request=(op,input={},account)=>phone('request',{deviceId,body:{name:'mindflow.'+op,input}},account)
  const snapshot=async()=> (await request('getSnapshot')).output
  const send=(w,text)=>({...w.target,promptOverride:text,requestId:randomUUID(),runtime:'direct'})
  async function compare(view=undefined) {
    const mobile=view || await snapshot(),desktop=await pc()
    assert.deepEqual(mobile.pages.map(p=>p.id),['board'])
    for (const w of [a,b]) {
      const left=node(mobile,w),right=node(desktop,w)
      assert.equal(right.sessionHost,w.id)
      assert.equal(left.host,w.label)
      assert.equal(left.orcaSessionId,w.sid)
      assert.equal(left.liveState,right.liveState)
      assert.equal(left.lastActivityAt,new Date(w.row.lastActivityAt).toISOString())
      assert.equal(left.queueCount,right.messageQueue.length)
      assert.deepEqual(left.queuePreview,right.messageQueue.map(q=>q.text))
    }
    return desktop
  }
  await compare(directory.initialSnapshot.output)
  assert.equal(node(directory.initialSnapshot.output,a).accessMode,undefined)
  await heartbeat(a,'working','','full')
  await heartbeat(b,'done','','default')
  const scoped=await snapshot()
  assert.equal(node(scoped,a).accessMode,'full')
  assert.equal(node(scoped,b).accessMode,'default')
  await heartbeat(b)
  assert.equal(node(await snapshot(),b).accessMode,undefined)
  assert.deepEqual((await phone('devices',{initialSnapshot:true},other)).devices,[])
  for (const [op,input] of [['readChat',a.target],['runNode',send(a,'unauthorized')]]) {
    assert.equal((await request(op,input,other)).status,404)
    assert.equal((await request(op,{...input,expectedSessionId:b.sid})).status,403)
  }

  async function chat(w) {
    const [response]=await Promise.all([request('readChat',w.target),claim(w,'readChat').then(async job=>{
      const working=w.row.state==='working'
      await confirm(w,job,{...w.row,entries:[
        {ordinal:1,kind:'message',role:'user',text:'start'},
        {ordinal:2,kind:'reasoning',role:'assistant',text:'fixture-private'},
        {ordinal:3,kind:'tool',name:'shell',state:working?'running':'completed',args:'fixture-private'},
        {ordinal:4,kind:'message',role:'assistant',text:w.id+' '+w.row.state}
      ]})
    })])
    assert.equal(response.status,200)
    const {output}=response
    assert.equal(output.orcaSessionId,w.sid)
    assert.equal(output.state,w.row.state)
    assert.deepEqual(output.entries.map(e=>e.ordinal),[1,3,4])
    assert.equal(output.entries[1].kind,'progress')
    assert.match(output.entries[1].text,w.row.state==='working'?/执行中/:/已完成/)
    assert.equal(output.entries.at(-1).text,w.id+' '+w.row.state)
  }
  await chat(a)
  assert.equal(node(await pc(),a).lastProgress.event.kind,'message')
  const queued=send(a,'next turn')
  const key=input=>'mobile:'+deviceId+':'+input.requestId
  const prior=send(a,'already delivered')
  const [blocked]=await Promise.all([request('runNode',prior),probe(url,token,a,key(prior),true)])
  assert.equal(blocked.status,409)
  assert.deepEqual(node(await pc(),a).messageQueue,[])
  const [receipt]=await Promise.all([request('runNode',queued),probe(url,token,a,key(queued))])
  assert.equal(receipt.output.dispatchQueued,true)
  assert.equal(node(receipt.output,a).canQueue,true)
  assert.equal(node(receipt.output,a).queueCount,1)
  const desktop=await compare(receipt.output)
  const [item]=node(desktop,a).messageQueue
  assert.equal(item.text,queued.promptOverride)
  assert.equal(item.id,'q_mobile_'+createHash('sha256').update(key(queued)).digest('hex').slice(0,40))
  assert.equal((await request('runNode',queued)).status,409)
  assert.equal(node(await compare(),a).messageQueue.length,1)

  const immediate=send(b,'independent turn')
  const [sent]=await Promise.all([request('runNode',immediate),claim(b,'runNode').then(async job=>{
    assert.equal(job.payload.requestId,key(immediate))
    assert.equal(job.payload.node.prompt,immediate.promptOverride)
    await confirm(b,job,{delivery:'confirmed'})
  })])
  assert.equal(sent.output.dispatchQueued,false)
  assert.equal(node(sent.output,b).liveState,'working')
  await heartbeat(b,'working')
  await chat(b)
  await heartbeat(b,'done','beta done')
  assert.equal(node(await compare(),a).messageQueue.length,1)
  await heartbeat(a,'done')
  const job=await claim(a,'runNode')
  assert.equal(job.payload.requestId,key(queued))
  assert.equal(job.payload.node.prompt,item.text)
  assert.equal(node(await pc(),a).messageQueue[0].id,item.id)
  await confirm(a,job,{delivery:'confirmed'})
  await heartbeat(a,'working')
  assert.equal(node(await compare(),a).messageQueue.length,0)
  assert.equal((await request('runNode',queued)).status,409)
  await heartbeat(a,'done','alpha done')
  await chat(a)
  const final=await compare()
  assert.equal(final.totalRunning,0)
  for (const w of [a,b]) {
    assert.equal(node(final,w).liveState,'done')
    assert.equal(node(final,w).lastAssistantMessage,w.id+' done')
    assert.equal((await api('worker/activity?workerId='+w.id)).pendingMutations,0)
  }

  // The phone still holds the original target after the PC rebinds this card.
  const stored=JSON.parse(fs.readFileSync(file))
  const replacement=worker(a.id,a.row.agent,'working')
  node(stored,a).orcaSessionId=replacement.sid
  fs.writeFileSync(file,JSON.stringify(stored))
  await heartbeat(replacement)
  assert.equal(node(await snapshot(),a).orcaSessionId,replacement.sid)
  assert.equal((await request('readChat',a.target)).status,403)
  assert.equal((await request('runNode',send(a,'obsolete turn'))).status,403)
  assert.deepEqual(node(await pc(),a).messageQueue,[])
  assert.equal((await api('worker/activity?workerId='+a.id)).pendingMutations,0)

  // Rebind after the relay's snapshot but before the Hub receives the write.
  // Keep both sessions online so an unavailable target cannot mask a misroute.
  async function rejectRebind(from,to) {
    const {jobs}=await api('worker/heartbeat',{workerId:from.id,label:from.label,agents:[from.row,to.row],
      capabilities:{orcaAvailable:false,directEngines:{[from.row.agent]:true}}})
    assert.deepEqual(jobs,[])
    server.once('request',(_,res)=>res.once('finish',()=>{
      const state=JSON.parse(fs.readFileSync(file))
      node(state,from).orcaSessionId=to.sid
      fs.writeFileSync(file,JSON.stringify(state))
    }))
    const conflict=await request('runNode',send(from,'stale during '+from.row.state))
    assert.equal(conflict.ok,false)
    const rebound=node(await pc(),from)
    assert.equal(rebound.orcaSessionId,to.sid)
    assert.deepEqual(rebound.messageQueue,[])
    assert.equal((await api('worker/activity?workerId='+from.id)).pendingMutations,0)
  }
  await rejectRebind(replacement,a)
  await rejectRebind(b,worker(b.id,b.row.agent,'done'))

  // An explicit empty ID means the caller saw an unbound card.
  const input={...send(b,'stale first turn'),expectedSessionId:''}
  const rejected=await http(url+'/api/request',token,{name:'mindflow.runNode',input})
  assert.equal(rejected.ok,false)
  assert.match(rejected.error,/会话已切换/)
  assert.equal((await api('worker/activity?workerId='+b.id)).pendingMutations,0)
})

test('four overlapping sends per burst fill exactly one 20-item Hub FIFO with synchronized phone receipts',async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'phone-burst-'))
  const before={...process.env}
  const env={HOME:root,TMPDIR:root,PATH:'',MINDFLOW_DISABLE_QUEUE_DRAIN:'0'}
  Object.assign(process.env,env)
  t.after(()=>{
    for (const key of Object.keys(env)) {
      if (before[key]===undefined) delete process.env[key]
      else process.env[key]=before[key]
    }
    fs.rmSync(root,{recursive:true,force:true})
  })
  const w=worker('busy','codex','working')
  const token=randomUUID(),mapping=path.join(root,'mapping.json')
  fs.writeFileSync(path.join(root,'hub-state.json'),JSON.stringify({pages:[{id:'board',nodes:[w.node]}]}))
  const {server}=createStandaloneHub({dataDir:root,authToken:token})
  const url=await listen(t,server)
  const beat=await http(url+'/api/worker/heartbeat',token,{workerId:w.id,agents:[w.row],
    capabilities:{mobileReceiptProbe:true,directEngines:{codex:true},accessLimit:true,accessMode:'default'}})
  assert.equal(beat.ok,true)
  fs.writeFileSync(mapping,JSON.stringify({url,token,accounts:[{username:'owner',pageId:'board'}]}),{mode:0o600})
  const {hubDevices}=await import('../mindflow-relay/hub-device.mjs')
  const device=hubDevices(mapping,{hasAccount:()=>true,verify:()=>({username:'owner'})}).get('owner')
  const phone=async(name,input={})=>(await device.request({name:'mindflow.'+name,input},'test-token',AbortSignal.timeout(6000))).output
  const message=promptOverride=>({...w.target,requestId:randomUUID(),promptOverride,runtime:'direct'})
  const texts=Array.from({length:20},(_,i)=>'ordinary '+(i+1))
  const card=view=>view.pages[0].nodes[0]
  for (let start=0;start<20;start+=4) {
    const inputs=texts.slice(start,start+4).map(message)
    const [replies]=await Promise.all([Promise.all(inputs.map(input=>phone('runNode',input))),(async()=>{
      for (const input of inputs) await probe(url,token,w,'mobile:'+device.info.id+':'+input.requestId)
    })()])
    for (const [i,r] of replies.entries()) {
      const size=start+i+1
      assert.equal(r.dispatchQueued,true)
      assert.equal(card(r).queueCount,size)
      assert.equal(card(r).canQueue,size<20)
      assert.deepEqual(card(r).queuePreview,texts.slice(0,size))
      assert.doesNotMatch(JSON.stringify(r),/q_mobile_|messageQueue|fixture-private/)
    }
    assert.deepEqual(card(await phone('getSnapshot')),card(replies.at(-1)))
  }
  await assert.rejects(phone('runNode',message('overflow')),{statusCode:409})
  const pc=await http(url+'/api/request',token,{name:'mindflow.getSnapshot',input:{}})
  assert.deepEqual(card(pc.output).messageQueue.map(q=>q.text),texts)
})
