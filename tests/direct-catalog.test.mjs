import test from 'node:test'
import {execFileSync} from 'node:child_process'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {directCatalog,refreshDirectCatalog,codexModels,agyModelRows} from '../mindflow-hub/direct-catalog.mjs'
import {selectAgyModel} from '../mindflow-hub/direct-agy-model.mjs'
import {validateDirectModel} from '../mindflow-hub/direct-models.mjs'

function fixture(t) {
  const env=process.env
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'direct-catalog-'))
  process.env={HOME:dir,PATH:dir,MINDFLOW_TEST_DIRECT_CATALOG:'1'}
  t.after(()=>{process.env=env;fs.rmSync(dir,{recursive:true,force:true})})
  const cli=(name,code)=>fs.writeFileSync(path.join(dir,name),'#!'+process.execPath+'\n'+code,{mode:0o700})
  return {dir,cli}
}

const codex=String.raw`
const fs=require('node:fs')
if (process.argv[3]==='generate-json-schema') {
  const oneOf=['model/list','thread/read','command/exec'].map(method=>({properties:{method:{enum:[method]}}}))
  fs.writeFileSync('ClientRequest.json',JSON.stringify({oneOf}))
  process.exit(0)
}
if (process.argv.slice(2).join(' ')==='login status') {
  if (process.env.HANG_LOGIN) return setInterval(()=>{},1000)
  if (process.env.OUT) {console.error('Not logged in');process.exit(1)}
  console.error('Logged in as private@example.test')
  process.exit(0)
}
require('node:readline').createInterface({input:process.stdin}).on('line',s=>{
  const {method,id,params}=JSON.parse(s)
  fs.appendFileSync(process.env.HOME+'/calls',method+'\n')
  const reply=result=>console.log(JSON.stringify({id,result}))
  if (method==='initialize') reply({})
  if (method==='account/read') return setTimeout(()=>console.log(JSON.stringify({id,error:{code:-32603,message:'Workspace lookup timed out'}})),15000)
  if (method==='model/list') {
    if (params.cursor==='p2') return reply({data:[{id:'second'},{id:'hidden',hidden:true},{id:'first'}]})
    reply({data:[{id:'alias',model:'first',displayName:'First',isDefault:true,defaultReasoningEffort:'ultra',
      supportedReasoningEfforts:[{reasoningEffort:'ultra'},{reasoningEffort:'persistent'}]}],nextCursor:'p2'})
  }
})`
const agy=String.raw`
if (process.argv[2]!=='models') process.exit(1)
if (process.env.OUT) {console.error('Please sign in to view available models.');process.exit(1)}
console.log('a-medium\tModel A (Medium)\na-low\tModel A (Low)\nb\tModel B')`

test('host discovery is synchronous, coalesces probes, pages and keeps identity private',async t=>{
  const {dir,cli}=fixture(t)
  assert.deepEqual(directCatalog().directStatus,{codex:'missing',antigravity:'missing'})
  cli('codex',codex)
  cli('agy',agy)
  assert.deepEqual(directCatalog().directStatus,{codex:'unknown',antigravity:'unknown'})
  const [result]=await Promise.all([refreshDirectCatalog(),refreshDirectCatalog()])
  assert.deepEqual(result.directStatus,{codex:'ready',antigravity:'ready'})
  assert.deepEqual(result.directCommandCatalog.codex,['status','model','help'])
  assert.deepEqual(result.directModels.codex,[
    {id:'first',label:'First',isDefault:true,defaultEffort:'ultra',efforts:['ultra','persistent']},
    {id:'second',label:'second',efforts:[]}
  ])
  assert.deepEqual(result.directModels.antigravity,[
    {id:'a',label:'Model A',efforts:['medium','low']},{id:'b',label:'Model B',efforts:[]}
  ])
  assert.doesNotMatch(JSON.stringify(result),/private/)
  result.directModels.codex.length=0
  assert.equal(directCatalog().directModels.codex.length,2)
  assert.equal(fs.readFileSync(path.join(dir,'calls'),'utf8').trim(),'initialize\ninitialized\nmodel/list\nmodel/list')
  process.env.OUT='1'
  const signedOut=await refreshDirectCatalog()
  assert.deepEqual(signedOut.directStatus,{codex:'signed-out',antigravity:'signed-out'})
  assert.equal(signedOut.directModels.codex.length,2)
})

test('Codex local login timeout preserves the paged list without a remote account lookup',async t=>{
  const {dir,cli}=fixture(t)
  cli('codex',codex)
  process.env.HANG_LOGIN='1'
  const result=await refreshDirectCatalog()
  assert.equal(result.directStatus.codex,'unknown')
  assert.deepEqual(result.directModels.codex.map(row=>row.id),['first','second'])
  assert.doesNotMatch(fs.readFileSync(path.join(dir,'calls'),'utf8'),/account\/read/)
})

test('Codex merges declared efforts for the same selectable model on and across pages',async()=>{
  const levels=(...values)=>values.map(reasoningEffort=>({reasoningEffort}))
  const pages=[
    {data:[
      {id:'alias',model:'sample',displayName:'First',supportedReasoningEfforts:levels('low','high')},
      {id:'other',displayName:'First',supportedReasoningEfforts:levels('medium')},
      {id:'alias',model:'sample',isDefault:true,defaultReasoningEffort:'high',
        supportedReasoningEfforts:levels('high','persist')},
      {model:'sample',hidden:true,supportedReasoningEfforts:levels('hidden')}
    ],nextCursor:'second'},
    {data:[
      {id:'alternate',model:'sample',displayName:'Later',defaultReasoningEffort:'persistent',
        supportedReasoningEfforts:levels('persistent','persist','xhigh','BAD','bad value',42)},
      {id:'alias',model:'distinct',supportedReasoningEfforts:levels('max')},
      {id:'sample',model:'bad id',supportedReasoningEfforts:levels('invalid')},
      {id:'other',hidden:true,isDefault:true,defaultReasoningEffort:'medium',supportedReasoningEfforts:levels('medium')}
    ]}
  ]
  const models=await codexModels({call:async(method,params)=>{
    assert.equal(method,'model/list')
    assert.equal(params.includeHidden,false)
    assert.equal(params.cursor,pages.length===2?undefined:'second')
    return pages.shift()
  }})
  assert.deepEqual(models,[
    {id:'sample',label:'First',efforts:['low','high','persist','persistent','xhigh'],isDefault:true,defaultEffort:'high'},
    {id:'other',label:'First',efforts:['medium']},
    {id:'distinct',label:'distinct',efforts:['max']}
  ])
  const worker={directEngines:{codex:true},directStatus:{codex:'ready'},directModels:{codex:models}}
  for (const model of ['sample','default']) validateDirectModel(worker,{agent:'codex',model,effort:'persist'})
  assert.throws(()=>validateDirectModel(worker,{agent:'codex',model:'other',effort:'persist'}),/思考强度/)
})

test('Codex keeps only supported defaults and never infers efforts from names or hidden rows',async()=>{
  const data=[
    {id:'one',defaultReasoningEffort:'persist'},
    {id:'one',supportedReasoningEfforts:[null,{reasoningEffort:'persist'}]},
    {id:'two-persist',defaultReasoningEffort:'persist',supportedReasoningEfforts:[{reasoningEffort:'persistent'}]},
    {id:'two-persist',hidden:true,supportedReasoningEfforts:[{reasoningEffort:'persist'}]},
    {id:'three',supportedReasoningEfforts:'persist'}
  ]
  assert.deepEqual(await codexModels({call:async()=>({data})}),[
    {id:'one',label:'one',defaultEffort:'persist',efforts:['persist']},
    {id:'two-persist',label:'two-persist',efforts:['persistent']},
    {id:'three',label:'three',efforts:[]}
  ])
})

test('catalog rejects cycles and preserves non-variant model identifiers',async()=>{
  await assert.rejects(codexModels({call:async()=>({data:[],nextCursor:'repeat'})}),/分页/)
  assert.deepEqual(agyModelRows('notice\nexample-low\tExample\nbad id\tBad'),[{id:'example-low',label:'Example',efforts:[]}])
})

test('stalled probes time out without blocking snapshots', {timeout:22000},async t=>{
  const {cli}=fixture(t)
  for (const name of ['codex','agy']) cli(name,'setInterval(()=>{},5000)')
  const result=refreshDirectCatalog()
  assert.equal(directCatalog().directStatus.codex,'unknown')
  assert.deepEqual((await result).directStatus,{codex:'error',antigravity:'error'})
})

test('ACP verifies base model and thought level after each change, including legacy IDs',async()=>{
  const config=(model,level)=>[
    {id:'model',currentValue:model,options:[{value:'a'},{value:'b'}]},
    {id:'thought_level',currentValue:level,options:[{value:'medium'},{value:'low'}]}
  ]
  const session={configOptions:config('a','medium'),models:{currentModelId:'a-medium',availableModels:[{modelId:'b-low'}]}}
  const calls=[],confirmed=[]
  const rpc={call:async(method,p)=>{
    calls.push([method,p.configId,p.value])
    return {configOptions:config('b',p.configId==='model'?'medium':'low')}
  }}
  await selectAgyModel(rpc,session,'s','b-low','',id=>confirmed.push(id))
  assert.deepEqual(calls,[['session/set_config_option','model','b'],['session/set_config_option','thought_level','low']])
  assert.deepEqual(confirmed,['b'])
  for (const [model,level] of [['b-low','high'],['a','high'],['missing','low'],['b','low']]) {
    await assert.rejects(selectAgyModel({call:async()=>({configOptions:config('a','medium')})},session,'s',model,level),
      {code:'DIRECT_MODEL_MISMATCH'})
  }
})

test('test contexts and inherited child environments never launch catalog CLIs implicitly',async t=>{
  const {dir,cli}=fixture(t)
  const marker="require('node:fs').mkdirSync(process.env.HOME+'/.gemini',{recursive:true})"
  cli('codex',marker)
  cli('agy',marker)
  delete process.env.MINDFLOW_TEST_DIRECT_CATALOG
  process.env.MINDFLOW_TEST_CODEX='1' // allow fixture discovery, keep catalog probing disabled
  process.env.NODE_TEST_CONTEXT='child-v8'
  assert.deepEqual(directCatalog().directStatus,{codex:'unknown',antigravity:'unknown'})
  await refreshDirectCatalog()
  const url=new URL('../mindflow-hub/direct-catalog.mjs',import.meta.url)
  execFileSync(process.execPath,['--input-type=module','-e',
    "import {directCatalog,refreshDirectCatalog} from '"+url.href+"'; directCatalog(); await refreshDirectCatalog()"],
    {env:process.env,timeout:5000})
  assert.equal(fs.existsSync(path.join(dir,'.gemini')),false)
})

test('macOS system-only launchd PATH prefers user engines for catalog and provider, preserving custom PATH', {
  skip:process.platform!=='darwin',timeout:30000
},async t=>{
  const {dir,cli}=fixture(t)
  const {executable,cliEnvironment}=await import('../mindflow-hub/direct-catalog-cli.mjs')
  const {runProvider}=await import('../mindflow-hub/direct-provider.mjs')
  for (const bin of ['.npm-global/bin','.local/bin','custom']) fs.mkdirSync(path.join(dir,bin),{recursive:true})
  cli('.npm-global/bin/codex',codex)
  cli('.local/bin/agy',agy)
  cli('custom/codex','process.exit(1)')
  const system='/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin'
  process.env.PATH=system
  const userCodex=path.join(dir,'.npm-global/bin/codex')
  assert.equal(executable('codex'),userCodex)
  assert.equal(executable('agy'),path.join(dir,'.local/bin/agy'))
  const childPath=cliEnvironment(dir).PATH.split(':')
  assert.ok(childPath.indexOf(path.dirname(userCodex))<childPath.indexOf('/usr/local/bin'))
  const catalog=await refreshDirectCatalog()
  assert.deepEqual(catalog.directStatus,{codex:'ready',antigravity:'ready'})
  let text=''
  await runProvider({agent:'codex',sid:'fixture',cwd:dir,command:'/model',signal:AbortSignal.timeout(12000),
    onSession:()=>assert.fail('read-only model listing created a session'),onEvent:e=>{text+=e.text}})
  assert.ok(text.includes(catalog.directModels.codex.map(m=>m.id).join('、')))
  assert.equal(fs.readFileSync(path.join(dir,'calls'),'utf8').match(/model\/list/g).length,4)
  process.env.PATH=path.join(dir,'custom')+':'+system
  assert.equal(executable('codex'),path.join(dir,'custom/codex'))
  process.env.PATH=path.join(dir,'custom')
  assert.equal(executable('agy'),path.join(dir,'.local/bin/agy'))
})
