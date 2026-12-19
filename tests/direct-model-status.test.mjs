import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {directDevice,deviceForChoice,refreshDevice} from '../mindflow-hub/direct-device.mjs'
import {validateDirectModel} from '../mindflow-hub/direct-models.mjs'
import {receiveHeartbeat,spawnSettings,wireJob} from '../mindflow-hub/direct-worker.mjs'

const row={id:'selected',efforts:['high'],isDefault:true}
const settings={runtime:'direct',model:'selected',effort:'high'}
for (const agent of ['codex','antigravity']) {
  test(agent+' unknown login preserves verified selections across resume and delegation',()=>{
    const worker={}
    function heartbeat(status,rows=[row]) {
      receiveHeartbeat(worker,{capabilities:{directEngines:{[agent]:true},
        directStatus:{[agent]:status},directModels:{[agent]:rows}}},'owner')
    }
    const node=Object.freeze({...settings,agent,orcaSessionId:'12345678-1234-8000-abbc-000000000000'})
    const job=choice=>wireJob({type:'runNode',payload:{node:choice}},worker)
    heartbeat('unknown')
    assert.equal(job(node).payload.node,node)
    assert.equal(job({...node,model:'default'}).payload.node.effort,'high')
    const spawned=spawnSettings({...settings,modelQuery:agent+'::selected'},null,worker)
    assert.equal(spawned.model,'selected')
    assert.equal(spawned.effort,'high')
    assert.throws(()=>job({...node,model:'removed'}),/未列出/)
    assert.throws(()=>job({...node,effort:'low'}),/强度/)
    heartbeat('unknown',[{...row,isDefault:false}])
    assert.throws(()=>job({...node,model:'default'}),/未列出/)
    for (const rows of [[],[{id:'default'}],[{id:'bad id'}]]) {
      heartbeat('unknown',rows)
      assert.throws(()=>job(node),/目录/)
      assert.throws(()=>job({...node,model:'default'}),/目录/)
    }
    for (const status of ['error','missing','signed-out']) {
      heartbeat(status)
      assert.throws(()=>job(node),{notSent:true})
      if (status==='signed-out') assert.throws(()=>job({...node,model:'default',effort:''}),/登录/)
    }
  })
}

test('cold selections join the current CLI probe, refresh empty results and honor sign-out',async t=>{
  const env=process.env
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'model-status-'))
  t.after(()=>{process.env=env;fs.rmSync(home,{recursive:true,force:true})})
  process.env={HOME:home,PATH:home,MINDFLOW_TEST_DIRECT_CATALOG:'1'}
  const install=name=>{
    const dir=path.join(home,name)
    fs.mkdirSync(dir)
    process.env.PATH=dir
    fs.writeFileSync(path.join(dir,'codex'),'#!'+process.execPath+'\n'+String.raw`
      if (process.argv[2]==='login') {
        if (process.env.OUT) console.error('Not logged in')
        process.exit(1)
      }
      require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
        const {id,method}=JSON.parse(line)
        if (id==null) return
        const result={}
        if (method==='model/list') {
          require('node:fs').appendFileSync(process.env.HOME+'/calls','x')
          result.data=process.env.EMPTY?[]:[{id:'selected',supportedReasoningEfforts:[{reasoningEffort:'high'}]}]
        }
        console.log(JSON.stringify({id,result}))
      })`,{mode:0o700})
  }
  const choice={...settings,agent:'codex'}
  const calls=()=>fs.readFileSync(path.join(home,'calls'),'utf8').length
  install('first')
  assert.deepEqual(directDevice().directModels.codex,[])
  const [a,b]=await Promise.all([deviceForChoice(choice),deviceForChoice(choice)])
  assert.equal(a.directStatus.codex,'unknown')
  assert.deepEqual(a,b)
  validateDirectModel(a,choice)
  validateDirectModel(await deviceForChoice(choice),choice)
  assert.equal(calls(),1)
  install('second')
  process.env.EMPTY='1'
  const empty=await deviceForChoice(choice)
  assert.equal(calls(),2)
  assert.throws(()=>validateDirectModel(empty,choice),/目录/)
  delete process.env.EMPTY
  validateDirectModel(await deviceForChoice(choice),choice)
  assert.equal(calls(),3)
  process.env.OUT='1'
  const out=await refreshDevice()
  assert.equal(out.directModels.codex.length,1)
  assert.throws(()=>validateDirectModel(out,choice),/登录/)
  assert.throws(()=>validateDirectModel(directDevice(),choice),/登录/)
})
