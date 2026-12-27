import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {readDirectQuota} from '../mindflow-hub/direct-quota.mjs'
import {withWorkerHub} from '../mindflow-hub/direct-worker-mcp.mjs'

function fixture(t) {
  const env=process.env
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'quota-test-'))
  process.env={HOME:home,PATH:home,TMPDIR:os.tmpdir(),MINDFLOW_TEST_DIRECT_CATALOG:'1',MINDFLOW_TOKEN:'fixture-secret'}
  t.after(()=>{process.env=env;fs.rmSync(home,{recursive:true,force:true})})
  const write=(name,code)=>fs.writeFileSync(path.join(home,name),'#!'+process.execPath+'\n'+String.raw`
    const log=x=>require('node:fs').appendFileSync(process.env.HOME+'/trace',x+'\n')
    if(process.env.MINDFLOW_TOKEN || process.cwd()===process.env.HOME)process.exit(1)
    log(process.argv.slice(2).join(' '))
  `+code,{mode:0o700})
  const codex=reply=>write('codex',`
    require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
      const {id,method}=JSON.parse(line)
      log(method)
      if(method==='initialized')return
      const out=method==='initialize'?{result:{}}:${JSON.stringify(reply)}
      console.log(JSON.stringify({id,...out}))
    })
  `)
  const agy=out=>write('agy','console.log('+JSON.stringify(JSON.stringify(out))+')')
  return {codex,agy,write,calls:()=>fs.existsSync(home+'/trace')?fs.readFileSync(home+'/trace','utf8').trim().split('\n'):[]}
}

const secret='private@example.test'
const limits={limitName:secret,primary:{windowDurationMins:300,usedPercent:17,resetsAt:1800000000},
  secondary:{windowDurationMins:10080,usedPercent:100,resetsAt:null},credits:{balance:secret}}
const usage={status:'SUCCESS',conversation_id:secret,response:secret,usage:{total_tokens:302},
  command:{name:'usage',data:{groups:[
    {name:'Gemini Models',buckets:[{window:'weekly',remaining_fraction:0.84561759,reset_time:'2027-01-15T08:00:00Z'},
      {window:'5h',remaining_fraction:1,description:secret}]},
    {name:'Claude and GPT models',buckets:[{window:'weekly',remaining_fraction:0},
      {window:'5h',remaining_fraction:0.125,reset_time:secret}]}
  ]}}}

test('on demand only, concurrent callers share CLI probes, sanitized snapshots expire',async t=>{
  const {codex,agy,calls}=fixture(t)
  let now=Date.now()
  t.mock.method(Date,'now',()=>now)
  codex({result:{accountId:secret,rateLimits:limits,rateLimitsByLimitId:{codex:limits,private:limits}}})
  agy(usage)
  assert.deepEqual(calls(),[])
  const [a,b]=await Promise.all([readDirectQuota(),readDirectQuota()])
  assert.deepEqual(a,{
    codex:{status:'ready',checkedAt:now,windows:[
      {label:'5 小时',remainingPercent:83,resetsAt:1800000000000},{label:'7 天',remainingPercent:0}]},
    antigravity:{status:'ready',checkedAt:now,windows:[
      {label:'Gemini · 7 天',remainingPercent:84.56,resetsAt:1800000000000},
      {label:'Gemini · 5 小时',remainingPercent:100},
      {label:'Claude / GPT · 7 天',remainingPercent:0},{label:'Claude / GPT · 5 小时',remainingPercent:12.5}]}
  })
  a.codex.windows.length=0
  assert.equal(b.codex.windows.length,2)
  assert.deepEqual(await readDirectQuota(),b)
  assert.deepEqual(calls().sort(),['app-server --stdio','initialize','initialized','account/rateLimits/read','usage --json'].sort())
  now+=16000
  assert.equal((await readDirectQuota()).codex.checkedAt,now)
  assert.equal(calls().length,10)
})

test('no CLI, no token-context substitution and no out-of-range percentages',async t=>{
  const {codex,agy}=fixture(t)
  const empty=await readDirectQuota()
  assert.equal(empty.codex.status,'missing')
  assert.equal(empty.antigravity.status,'missing')
  codex({result:{rateLimits:{primary:{usedPercent:-1},secondary:{usedPercent:'77'}},contextWindow:200}})
  agy({usage:{total_tokens:100},response:'100% remaining',command:{name:'usage',data:{groups:[
    {name:secret,buckets:[{window:'weekly',remaining_fraction:1.2},{window:'5h',remaining_fraction:null}]}
  ]}}})
  for(const engine of Object.values(await readDirectQuota())){
    assert.equal(engine.status,'unsupported')
    assert.deepEqual(engine.windows,[])
  }
})

test('untrusted labels, descriptions and error details never leave the device',async t=>{
  const {codex,agy}=fixture(t)
  codex({error:{code:-32601,message:secret}})
  agy({command:{name:'usage',data:{groups:[{name:secret,buckets:[
    {name:secret,window:'weekly',remaining_fraction:0.5},{window:secret,remaining_fraction:0.7}]}]}}})
  const q=await readDirectQuota()
  assert.equal(q.codex.status,'unsupported')
  assert.deepEqual(q.antigravity.windows,[{label:'额度组 1 · 7 天',remainingPercent:50}])
  assert.ok(!JSON.stringify(q).includes(secret))
})

test('login failures are isolated, no login prompts or fallback actions',async t=>{
  const {codex,write}=fixture(t)
  codex({error:{code:-32000,message:'Unauthorized '+secret}})
  write('agy',"console.error('Please sign in private@example.test');process.exit(1)")
  const q=await readDirectQuota()
  assert.ok(!JSON.stringify(q).includes(secret))
  assert.equal(q.codex.status,'signed-out')
  assert.equal(q.antigravity.status,'signed-out')
})

test('Codex-only Worker cannot reuse unrestricted quota cache or launch agy',async t=>{
  const {agy,calls}=fixture(t)
  agy(usage)
  assert.equal((await readDirectQuota()).antigravity.status,'ready')
  const q=await withWorkerHub({nativeCodex:true},readDirectQuota)
  assert.equal(q.antigravity.status,'unsupported')
  assert.deepEqual(calls(),['usage --json'])
})

test('one stalled CLI cannot erase the other quota or trigger a resend',{timeout:24000},async t=>{
  const {codex,write,calls}=fixture(t)
  codex({result:{rateLimits:limits}})
  write('agy','setInterval(()=>{},1000)')
  const start=performance.now()
  const q=await readDirectQuota()
  assert.ok(performance.now()-start>=14900,'allow the full 15 s engine timeout')
  assert.equal(q.codex.status,'ready')
  assert.equal(q.antigravity.status,'error')
  assert.equal(calls().filter(v=>v==='usage --json').length,1)
})

test('old CLI and malformed outputs return only safe statuses',async t=>{
  const {write,codex}=fixture(t)
  write('agy',"console.log('unknown flag: --json private@example.test')")
  codex({result:{rateLimitsByLimitId:{codex:{primary:{usedPercent:0,windowDurationMins:10080}}}}})
  const q=await readDirectQuota()
  assert.deepEqual(q.codex.windows,[{label:'7 天',remainingPercent:100}])
  assert.equal(q.antigravity.status,'unsupported')
  assert.ok(!JSON.stringify(q).includes(secret))
})

test('malformed CLI JSON does not expose stdout or discard independent results',async t=>{
  const {write}=fixture(t)
  write('agy',"console.log('private@example.test')")
  const q=await readDirectQuota()
  assert.equal(q.antigravity.status,'error')
  assert.equal(q.codex.status,'missing')
  assert.ok(!JSON.stringify(q).includes(secret))
})
