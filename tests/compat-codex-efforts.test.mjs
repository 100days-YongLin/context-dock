import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {execFileSync} from 'node:child_process'
import {codexCatalog,configureNewTask,effortChanged,effortOptions,launchWithEffort,updateEffort} from '../mindflow-hub/subagent.mjs'

const rows=[
  {id:'one',label:'Shared',efforts:['low',{value:'persist',label:'Persist'}],defaultEffort:'persistent'},
  {id:'two',label:'Shared',efforts:['medium'],declaredDefaultEffort:'medium'},
  {id:'one',efforts:['persist','persistent','ultra','--bad','bad value','UPPER',null,{},'x'.repeat(33)]},
  {id:'one',hidden:true,efforts:['max']},
  {model:'empty',defaultEffort:'persistent'},
  {id:'native-shape',supportedReasoningEfforts:[{reasoningEffort:'deep_v2',description:'Deep'}],defaultReasoningEffort:'deep_v2'}
]
const models=codexCatalog(rows)
const levels=m=>m.efforts.map(e=>e.value)
const args=id=>['agent','launch','--agent','codex','--model',id]

test('compat Codex keeps exact declared names, metadata and supported defaults per model',()=>{
  assert.deepEqual(models.map(levels),[['low','persist','persistent','ultra'],['medium'],[],['deep_v2']])
  assert.deepEqual(models.map(m=>m.defaultEffort),['persistent','medium','','deep_v2'])
  assert.equal(models[0].efforts[1].label,'Persist')
  assert.equal(models[3].efforts[0].description,'Deep')
  assert.deepEqual(levels(effortOptions({agent:'antigravity',efforts:['high','persist','persistent','ultra']})),['high'])
})

test('compat creation and updates reject borrowed levels and drop unsupported inherited levels',()=>{
  const node=configureNewTask({agent:'codex',model:'one'},{effort:'persistent'},models)
  assert.equal(effortChanged(node,models),false)
  updateEffort(node,{effort:'persist'},models)
  assert.equal(effortChanged(node,models),true)
  node.model='two'
  updateEffort(node,{model:'two'},models)
  assert.equal(node.effort,'medium')
  for (const model of ['two','empty','unknown','gpt-6.3-astra']) {
    assert.throws(()=>updateEffort({agent:'codex',model},{effort:'persistent'},models),/不支持/)
  }
  assert.throws(()=>updateEffort({agent:'codex',model:'one'},{effort:'max'},models),/不支持/)
  assert.throws(()=>updateEffort({agent:'codex',model:'one'},{effort:'persist'},codexCatalog([{id:'one',efforts:['low']}])),/不支持/)
})

test('only legacy known models without any field retain built-in options',()=>{
  const node={agent:'codex',model:'gpt-6.3-astra'}
  const old={value:'codex::'+node.model}
  updateEffort(node,{effort:'xhigh'},[old])
  assert.equal(node.effort,'xhigh')
  assert.throws(()=>updateEffort(node,{effort:'persistent'},[old]),/不支持/)
  assert.throws(()=>updateEffort(node,{effort:'xhigh'},[{...old,efforts:[]}]),/不支持/)
  assert.throws(()=>updateEffort({...node,model:'unknown'},{effort:'high'},[{value:'codex::unknown'}]),/不支持/)
})

for (const [effort,message,code] of [
  ['persist','invalid effort'],
  ['persistent','unknown option --effort'],
  ['ultra','unsupported reasoning effort: fixture not found'],
  ['persistent','rejected','invalid_reasoning_effort']
]) test('CLI rejects '+effort+' without a second launch: '+message,async()=>{
  const calls=[]
  const run=async cmd=>{
    calls.push(cmd)
    throw Object.assign(Error(message),{code,notSent:true,orchestrationRequestId:'fixture'})
  }
  const node={agent:'codex',model:'one',effort}
  await assert.rejects(launchWithEffort(run,args('one'),{},node,models),err=>{
    assert.equal(err.code,'CODEX_EFFORT_REJECTED')
    assert.ok(err.message.includes('「'+effort+'」'))
    assert.match(err.message,/未改用默认档位重试/)
    assert.doesNotMatch(err.message,/not found|fixture/)
    assert.equal(err.notSent,true)
    assert.equal(err.orchestrationRequestId,'fixture')
    return true
  })
  assert.deepEqual(calls,[[...args('one'),'--effort',effort]])
})

test('timeout on a declared extension remains unconfirmed and is never retried',async()=>{
  const timeout=Error('timeout')
  const node={agent:'codex',model:'one',effort:'persistent'}
  let attempts=0
  const run=async()=>{attempts++;throw timeout}
  await assert.rejects(launchWithEffort(run,args('one'),{},node,models),err=>err===timeout)
  assert.equal(attempts,1)
})

test('launch checks the actual worker catalog before dispatch and passes the literal effort',async()=>{
  const calls=[]
  const run=async cmd=>{calls.push(cmd);return {sessionId:'fixture'}}
  const node={agent:'codex',model:'one'}
  for (const effort of ['persist','persistent','ultra']) {
    const result=await launchWithEffort(run,args('one'),{},{...node,effort},models)
    assert.equal(result.launchedEffort,effort)
    assert.deepEqual(calls.pop(),[...args('one'),'--effort',effort])
  }
  for (const [model,cmd,catalog] of [['two','two',models],['one','two',models],['unknown','unknown',models],
    ['one','one',[]],['one','one',codexCatalog([{id:'one',efforts:['low']}])]]) {
    await assert.rejects(launchWithEffort(run,args(cmd),{},{...node,model,effort:'persistent'},catalog),/不支持/)
  }
  assert.equal(calls.length,0)
})

test('local compatibility discovery uses agent identity from the CLI request',t=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'compat-efforts-'))
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}))
  const cli=path.join(home,'orca')
  fs.writeFileSync(cli,'#!'+process.execPath+'\n'+
    'const models=process.argv.includes("codex")?'+JSON.stringify(rows)+':[{id:"one",efforts:["high","persistent"]}]\n'+
    'console.log(JSON.stringify({ok:true,result:{models}}))',{mode:0o700})
  const module=new URL('../context-dock-plugin/src/mindflow-core.mjs',import.meta.url)
  const source=`import {discoverOrcaCatalog} from ${JSON.stringify(module.href)}
    const {models}=await discoverOrcaCatalog(true)
    console.log(JSON.stringify(models.filter(m=>m.model==='one')))`
  const result=JSON.parse(execFileSync(process.execPath,['--input-type=module','-e',source],
    {cwd:home,env:{HOME:home,PATH:path.dirname(process.execPath),NODE_TEST_CONTEXT:'child-v8',
      ORCA_CLI_COMMAND:cli,CONTEXT_DOCK_DISABLE_ORCA_DB:'1'}}))
  assert.deepEqual(levels(result.find(m=>m.agent==='codex')),levels(models[0]))
  assert.deepEqual(levels(result.find(m=>m.agent==='antigravity')),['high'])
})
