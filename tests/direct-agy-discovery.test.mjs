import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {directCatalog,refreshDirectCatalog,observeAgyCatalog} from '../mindflow-hub/direct-catalog.mjs'
import {selectAgyModel} from '../mindflow-hub/direct-agy-model.mjs'
import {directDevice,refreshDevice} from '../mindflow-hub/direct-device.mjs'
import {receiveHeartbeat} from '../mindflow-hub/direct-worker.mjs'

function fixture(t) {
  const env=process.env
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'agy-discovery-'))
  process.env={HOME:dir,PATH:dir,MINDFLOW_TEST_DIRECT_CATALOG:'1'}
  t.after(()=>{process.env=env;fs.rmSync(dir,{recursive:true,force:true})})
  const install=id=>fs.writeFileSync(path.join(dir,'agy'),'#!'+process.execPath+'\n'+`
    const fs=require('node:fs')
    fs.appendFileSync(process.env.HOME+'/calls',process.argv[2]+'\\n')
    if(process.argv[2]!=='models') process.exit(2)
    if(process.env.FAIL) process.exit(1)
    if(process.env.OUT) return console.error('Please sign in')
    const model=process.env.NEXT || ${JSON.stringify(id)}
    console.log(model+'-high\\tExample (High)')
    console.log(model+'-low\\tExample (Low)')
  `,{mode:0o700})
  install('opaque.v1')
  return {install,calls:()=>fs.readFileSync(path.join(dir,'calls'),'utf8').trim().split('\n')}
}

test('local snapshots and Worker heartbeats follow the same live CLI and invalidate replaced binaries',async t=>{
  const {install,calls}=fixture(t)
  const start=Date.now()
  let now=start
  t.mock.method(Date,'now',()=>now)
  const rows=()=>directDevice().directModels.antigravity
  await refreshDevice()
  assert.deepEqual(rows(),[{id:'opaque.v1',label:'Example',efforts:['high','low']}])
  process.env.NEXT='Provider/Next:2'
  now+=61000
  assert.equal(rows()[0].id,'opaque.v1')
  const device=await refreshDevice()
  const worker={}
  receiveHeartbeat(worker,{capabilities:device},'fixture')
  assert.equal(worker.directModels.antigravity[0].id,'Provider/Next:2')
  assert.deepEqual(calls(),['models','models'])
  const late=observeAgyCatalog()
  delete process.env.NEXT
  install('replacement-cli')
  assert.deepEqual(rows(),[])
  await refreshDevice()
  late({models:{availableModels:[{modelId:'old',name:'Old'}]}})
  assert.equal(rows()[0].id,'replacement-cli')
})

test('only a transient error retains a bounded catalog, sign-out clears it immediately',async t=>{
  fixture(t)
  let now=Date.now()
  t.mock.method(Date,'now',()=>now)
  await refreshDirectCatalog()
  process.env.FAIL='1'
  const stale=await refreshDirectCatalog()
  assert.equal(stale.directStatus.antigravity,'unknown')
  assert.equal(stale.directModels.antigravity[0].id,'opaque.v1')
  now+=300001
  assert.deepEqual((await refreshDirectCatalog()).directModels.antigravity,[])
  delete process.env.FAIL
  await refreshDirectCatalog()
  process.env.OUT='1'
  const out=await refreshDirectCatalog()
  assert.equal(out.directStatus.antigravity,'signed-out')
  assert.deepEqual(out.directModels.antigravity,[])
})

test('live ACP model options take precedence over an earlier listing without leaking session metadata',async t=>{
  fixture(t)
  const pending=refreshDirectCatalog()
  observeAgyCatalog()({sessionId:'private-id',configOptions:[{id:'model',options:[
    {options:[{name:'Example (new)',value:'new.2',description:'private-description'}]},
    {name:'Example (new)',value:'independent-low'}]}],
    models:{availableModels:[{modelId:'new.2-low',name:'Example (Low)'},{modelId:'ignored',name:'Other'}]}})
  await pending
  const result=directCatalog()
  assert.deepEqual(result.directModels.antigravity,[
    {id:'new.2',label:'Example (new)',efforts:['low']},
    {id:'independent-low',label:'Example (new)',efforts:[]}])
  assert.doesNotMatch(JSON.stringify(result),/private/)
})

test('combined-only ACP uses the exact listed ID and requires a matching confirmation',async()=>{
  const id='Provider/Example.2-high'
  const session={models:{availableModels:[{modelId:id}],currentModelId:'old'}}
  const calls=[]
  const rpc={call:async(method,params)=>{
    calls.push([method,params.modelId])
    return {currentModelId:params.modelId}
  }}
  let actual
  await selectAgyModel(rpc,session,'s','Provider/Example.2','high',v=>{actual=v})
  assert.equal(actual,id)
  assert.deepEqual(calls,[['session/set_model',id]])
  await assert.rejects(selectAgyModel(rpc,session,'s','Provider/Example.2','low'),{code:'DIRECT_MODEL_MISMATCH'})
  assert.equal(calls.length,1)
  await assert.rejects(selectAgyModel({call:async()=>({currentModelId:'other'})},session,'s','Provider/Example.2','high'),
    {code:'DIRECT_MODEL_MISMATCH'})
})

test('ACP without a separate model menu keeps the raw selectable identifier',async t=>{
  fixture(t)
  await refreshDirectCatalog()
  observeAgyCatalog()({models:{availableModels:[
    {modelId:'raw/model-high',name:'Example (High)'},{modelId:'raw/model-low',name:'Example (Low)'}]}})
  assert.deepEqual(directCatalog().directModels.antigravity.map(m=>m.id),['raw/model-high','raw/model-low'])
})
