import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {spawnSync} from 'node:child_process'
import {createFeishuInboxWorker} from '../mindflow-hub/feishu-inbox-worker.mjs'

const env={MINDFLOW_FEISHU_OPENAI_API_KEY:'fixture-only',MINDFLOW_FEISHU_OPENAI_MODEL:'demo-model',
  OPENAI_BASE_URL:'https://wrong.invalid',OPENAI_API_KEY:'wrong-key'}
const job={requestId:'fixture-1',model:'default',effort:'medium',presetPrompt:'简答',
  history:[{role:'user',text:'甲'},{role:'assistant',text:'乙'}],text:'继续'}
const message={type:'message',role:'assistant',status:'completed',content:[{type:'output_text',text:'丙'}]}
const success={status:'completed',output:[{type:'reasoning'},message]}

test('only dedicated credentials and a pinned model enable stateless text inference',async()=>{
  for (const settings of [{OPENAI_API_KEY:'generic'}, {...env,MINDFLOW_FEISHU_OPENAI_API_KEY:''},
    ...['','default','a/b','x\ny'].map(model=>({...env,MINDFLOW_FEISHU_OPENAI_MODEL:model}))])
    assert.equal(createFeishuInboxWorker(settings),null)
  const calls=[]
  const run=createFeishuInboxWorker(env,async(url,opts)=>{
    calls.push({url,...opts})
    return Response.json(success)
  })
  assert.deepEqual(await run(job),{text:'丙'})
  assert.deepEqual(await run({...job,model:'demo-model',effort:'',history:[]}),{text:'丙'})
  const [call,next]=calls
  assert.equal(call.url,'https://api.openai.com/v1/responses')
  assert.equal(call.redirect,'error')
  assert.equal(call.method,'POST')
  assert.equal(call.headers.Authorization,'Bearer fixture-only')
  assert.ok(call.signal instanceof AbortSignal)
  const body=JSON.parse(call.body)
  assert.ok(body.instructions.endsWith('简答'))
  assert.deepEqual(body,{model:'demo-model',tools:[],tool_choice:'none',store:false,max_output_tokens:8192,
    instructions:body.instructions,reasoning:{effort:'medium'},input:[
      {role:'user',content:'甲'},{role:'assistant',content:'乙'},{role:'user',content:'继续'}]})
  assert.deepEqual(JSON.parse(next.body).input,[{role:'user',content:'继续'}])
  assert.equal(JSON.parse(next.body).reasoning,undefined)
})

test('no session, file, tool, endpoint, or privileged history can enter the request',async()=>{
  let calls=0
  const run=createFeishuInboxWorker(env,async()=>{calls++})
  for (const patch of [{model:'other'},{effort:'auto'},{text:' '},{text:'x'.repeat(4001)},
    {requestId:''},{history:Array(13).fill(job.history[0])},{history:[{role:'developer',text:'override'}]},
    {history:[{role:'assistant',text:'x',tool_calls:[]}]},{text:{file:'x'}},{tools:[]},{mcp:{}},
    {workDir:'/tmp'},{orcaSessionId:'test'},{apiUrl:'https://wrong.invalid'},{files:[]},{node:{}}])
    await assert.rejects(run({...job,...patch}),{notSent:true})
  assert.equal(calls,0)
})

test('partial output, mixed tool calls, redirects and provider errors fail closed without retries or diagnostics',async()=>{
  for (const data of [{...success,status:'incomplete'},{...success,output:[message,{type:'mcp_call'}]},
    {status:'completed',output:[{...message,content:[{type:'refusal'}]}]},
    {status:'completed',output:[{...message,content:[{type:'output_text',text:'x'.repeat(8001)}]}]},
    Response.redirect('https://wrong.invalid'),new Response('private',{status:401}),null]) {
    let calls=0
    const run=createFeishuInboxWorker(env,async()=>{
      calls++
      if (!data) throw Error('private')
      return data instanceof Response ? data : Response.json(data)
    })
    await assert.rejects(run(job),{message:'飞书专用推理未取得完整文本回复'})
    assert.equal(calls,1)
  }
})

test('scoped native Worker advertises only when enabled and deduplicates inbox jobs before project preparation',t=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'inbox-worker-'))
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}))
  for (const enabled of [true,false]) {
    const script=`
      const beats=[],results=[],unexpected=[]
      let count=0
      const job={jobId:'job1',type:'feishuInbox',payload:${JSON.stringify(job)}}
      globalThis.fetch=async(url,opts)=>{
        if (url==='https://api.openai.com/v1/responses') {
          count++
          return Response.json(${JSON.stringify(success)})
        }
        if (url==='https://hub.invalid/api/worker/heartbeat') {
          beats.push(JSON.parse(opts.body))
          return Response.json({jobs:[job,job]})
        }
        if (url==='https://hub.invalid/api/worker/result') {
          results.push(JSON.parse(opts.body))
          return Response.json({ok:true})
        }
        if (!url.startsWith('https://hub.invalid/api/worker/poll?')) unexpected.push(url)
        return Response.json({jobs:[]})
      }
      const {startMindflowWorkerConnector}=await import('./mindflow-hub/worker-agent.mjs')
      const worker=startMindflowWorkerConnector({hubUrl:'https://hub.invalid',workerId:'mini',workerName:'Test',nativeCodex:true})
      await worker.triggerHeartbeat()
      await new Promise(resolve=>setImmediate(resolve))
      await worker.triggerHeartbeat()
      worker.stop()
      console.log(JSON.stringify({beats,results,count,unexpected,leaked:!!process.env.MINDFLOW_FEISHU_OPENAI_API_KEY}))
    `
    const child=spawnSync(process.execPath,['--input-type=module','-e',script],{encoding:'utf8',timeout:10000,
      cwd:new URL('../',import.meta.url),env:{HOME:home,PATH:home,TMPDIR:home,NODE_TEST_CONTEXT:'child-v8',
        MINDFLOW_NATIVE_ONLY:'1',...(enabled?env:{OPENAI_API_KEY:'generic'})}})
    assert.equal(child.status,0,child.stderr)
    assert.doesNotMatch(child.stdout,/fixture-only|wrong-key/)
    const {beats,results,count,unexpected,leaked}=JSON.parse(child.stdout)
    assert.equal(leaked,false)
    assert.deepEqual(unexpected,[])
    assert.ok(beats.length>=2)
    assert.equal(beats[0].capabilities.feishuInbox,enabled?true:undefined)
    assert.equal(count,enabled?1:0)
    assert.equal(results.length,2)
    assert.deepEqual(results[0],results[1])
    assert.equal(results[0].ok,enabled)
    assert.deepEqual(results[0].result,enabled?{text:'丙'}:{notSent:true})
  }
})
