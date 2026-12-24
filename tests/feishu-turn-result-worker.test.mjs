import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {createHash} from 'node:crypto'
import {setTimeout as delay} from 'node:timers/promises'
import {directSend,feishuTurnResult} from '../mindflow-hub/direct-runtime.mjs'

const fake=String.raw`
const threadId='fixture-thread'
const send=o=>console.log(JSON.stringify(o))
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
  const {id,method,params}=JSON.parse(line)
  if (id==null) return
  const reply=result=>send({id,result})
  if (method==='initialize') return reply({})
  if (method==='thread/start' || method==='thread/resume') return reply({thread:{id:threadId}})
  if (method!=='turn/start') process.exit(2)
  const turnId=params.input[0].text
  const event=(method,data)=>send({method,params:{threadId,turnId,...data}})
  const message=(id,text,phase='final_answer',extra={})=>event('item/completed',
    {item:{type:'agentMessage',id,text,phase},...extra})
  reply({turn:{id:turnId,status:'inProgress'}})
  message('old','old reply','final_answer',{turnId:'other-turn'})
  message('wrong','wrong thread','final_answer',{threadId:'other-thread'})
  message('progress','private progress','commentary')
  event('item/agentMessage/delta',{itemId:'answer',delta:'partial'})
  if (turnId==='ambiguous') message('extra','other answer')
  if (turnId!=='missing') message('answer','answer '+turnId)
  event('turn/completed',{turn:{id:turnId,status:turnId==='failure'?'failed':'completed'}})
})
`
function setup(t) {
  const home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'mf-turn-')))
  const cwd=path.join(home,'project')
  fs.mkdirSync(cwd)
  const env={HOME:home,TMPDIR:path.dirname(home),PATH:home,MINDFLOW_TEST_CODEX:'1',CODEX_BIN:path.join(home,'codex'),
    MINDFLOW_NATIVE_ONLY:'1',CONTEXT_DOCK_DISABLE_ORCA_DB:'1'}
  const prior={...process.env}
  for (const key of Object.keys(process.env)) delete process.env[key]
  Object.assign(process.env,env,{NODE_TEST_CONTEXT:'child-v8'})
  t.after(()=>{
    for (const key of Object.keys(process.env)) delete process.env[key]
    Object.assign(process.env,prior)
    fs.rmSync(home,{recursive:true,force:true})
  })
  return {cwd,home}
}
const rid=n=>'feishu:'+n.toString(16).padStart(64,'0')
const hash=id=>createHash('sha256').update(JSON.stringify(['direct',id])).digest('hex')
const sid='12345678-abcd-8123-a123-123456789abc'
const request={orcaSessionId:sid,requestId:rid(1)}
const read=query=>feishuTurnResult(query,()=>true)
const expected=(state,extra={})=>({...request,state,...extra})

test('exact Codex turn survives later turns, suppresses progress, partial, failed and ambiguous output',async t=>{
  const {cwd,home}=setup(t)
  fs.writeFileSync(process.env.CODEX_BIN,'#!'+process.execPath+'\n'+fake,{mode:0o700})
  let current
  for (const [index,prompt] of ['first','second','failure','missing','ambiguous'].entries()) {
    const requestId=rid(index+1)
    const result=await directSend({cwd,sid:current,requestId,prompt,node:{id:'test',agent:'codex',runtime:'direct'}})
    current ||= result.orcaSessionId
    assert.equal(result.orcaSessionId,current)
    const query={orcaSessionId:current,requestId}
    assert.deepEqual(read(query),{...query,state:'working'})
    for (let i=0;i<250 && read(query).state==='working';i++) await delay(20)
    assert.deepEqual(read(query),index<2?{...query,state:'done',text:'answer '+prompt}:{...query,state:'failed'})
    assert.deepEqual(read({...query,requestId:rid(1)}),{...query,requestId:rid(1),state:'done',text:'answer first'})
  }
  assert.equal(read({orcaSessionId:current,requestId:rid(99)}).state,'unknown')
  assert.deepEqual(read(request),expected('unknown'))
  const file=path.join(home,'.mindflow-direct-v1',current+'.json')
  assert.ok(!fs.readFileSync(file,'utf8').includes(rid(1)))
})

test('read-only receipt validates the scoped snapshot without recovering abandoned writers',async t=>{
  const {home,cwd}=setup(t)
  const dir=path.join(home,'.mindflow-direct-v1')
  fs.mkdirSync(dir,{mode:0o700})
  const key=hash(request.requestId),fingerprint='e'.repeat(64)
  const file=path.join(dir,sid+'.json')
  const data={version:1,sid,cwd,agent:'codex',requests:{[key]:fingerprint},entries:[],
    groupTurns:{[key]:{fingerprint,state:'working'}},active:{groupKey:key,pid:99999999},state:'waiting'}
  const write=()=>fs.writeFileSync(file,JSON.stringify(data),{mode:0o600})
  write()
  assert.deepEqual(read(request),expected('waiting'))
  assert.equal(fs.readFileSync(file,'utf8'),JSON.stringify(data))
  assert.deepEqual(fs.readdirSync(dir),[sid+'.json'])
  for (const patch of [{requestId:'feishu:'+'A'.repeat(64)},{requestId:rid(1)+'x'},{requestId:'mobile:'+rid(1)},
    {orcaSessionId:'../private'},{cwd},{node:{}},{text:'x'}])
    assert.throws(()=>read({...request,...patch}),{notSent:true})
  delete data.active
  data.state='done'
  data.groupTurns[key]={state:'done',text:'public',fingerprint}
  write()
  assert.deepEqual(feishuTurnResult(request,()=>false),expected('unknown'))
  data.agent='antigravity'
  write()
  assert.deepEqual(read(request),expected('unknown'))
  data.agent='codex'
  data.requests[key]='a'.repeat(64)
  write()
  assert.deepEqual(read(request),expected('unknown'))
  delete data.groupTurns
  data.entries.push({role:'assistant',text:'private'})
  write()
  assert.deepEqual(read(request),expected('unknown'))
})

test('native Worker advertises and answers the read-only job only within project grants',async t=>{
  const {home,cwd}=setup(t)
  const dir=path.join(home,'.mindflow-direct-v1')
  fs.mkdirSync(dir,{mode:0o700})
  const key=hash(request.requestId),fingerprint='e'.repeat(64)
  const data={version:1,sid,cwd,agent:'codex',requests:{[key]:fingerprint},entries:[],state:'done',
    groupTurns:{[key]:{fingerprint,state:'done',text:'public'}}}
  fs.writeFileSync(path.join(dir,sid+'.json'),JSON.stringify(data),{mode:0o600})
  const {startMindflowWorkerConnector}=await import('../mindflow-hub/worker-agent.mjs')
  for (const allowed of [false,true]) {
    let capabilities,result
    const mock=t.mock.method(globalThis,'fetch',async(url,options)=>{
      if (url.endsWith('/heartbeat')) {
        capabilities=JSON.parse(options.body).capabilities
        return Response.json({jobs:[{jobId:'query',type:'feishuTurnResult',payload:request}]})
      }
      if (url.endsWith('/result')) result=JSON.parse(options.body)
      return Response.json({ok:true})
    })
    const worker=startMindflowWorkerConnector({hubUrl:'https://hub.invalid',workerId:'mini',workerName:'Fixture',
      nativeCodex:true,projectDirs:allowed?{fixture:cwd}:{}})
    try {
      await worker.triggerHeartbeat()
      assert.equal(capabilities.feishuTurnResult,true)
      assert.equal(result.ok,true)
      assert.deepEqual(result.result,allowed?expected('done',{text:'public'}):expected('unknown'))
    } finally {worker.stop();mock.mock.restore()}
  }
})
