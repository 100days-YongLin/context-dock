import test from 'node:test'
import assert from 'node:assert/strict'
import {orcaPresence} from '../mindflow-hub/direct-device.mjs'
import {spawnSettings,receiveHeartbeat,wireJob} from '../mindflow-hub/direct-worker.mjs'
import {refreshWorkers} from '../mindflow-hub/direct-models.mjs'
import {spawnInputs} from '../mindflow-hub/direct-spawn.mjs'

test('cold timeout retries only the read-only list, not failures or later probes',async()=>{
  for (const [cold,probeTimeout,count] of [[true,true,2],[false,true,1],[true,false,1]]) {
    const calls=[]
    const result=await orcaPresence(async args=>{
      calls.push(args)
      if (calls.length===1) throw Object.assign(Error(),{probeTimeout})
      return {agents:[]}
    },cold)
    assert.deepEqual(calls,Array.from({length:count},()=>['agent','list']))
    assert.equal(!!result.offline,count===1)
  }
})

test('catalog refresh targets one worker, rejects stale choices and never resolves direct IDs against Orca',async()=>{
  const mac={id:'mac'},mini={id:'mini'}
  const capabilities={directEngines:{codex:true},refreshDirect:true,directStatus:{codex:'ready'},
    directModels:{codex:[{id:'alpha',label:'Alpha',efforts:['high']}]}}
  receiveHeartbeat(mac,{capabilities},mac.id)
  receiveHeartbeat(mini,{capabilities:{...capabilities,directModels:{codex:[]}},models:[{value:'codex::alpha'}]},mini.id)
  const workers=new Map([['mac',mac],['mini',mini]])
  const input={runtime:'direct',modelQuery:'codex::alpha',effort:'high'}
  assert.throws(()=>spawnSettings(input,null,mini),/未列出/)
  const node=spawnSettings(input,null,mac)
  assert.throws(()=>wireJob({type:'runNode',payload:{node}},mini),/未列出/)
  await refreshWorkers({host:'mini'},workers,Boolean,async(id,type,payload,timeout,strict)=>{
    assert.deepEqual([id,type,payload,strict],['mini','refreshDirectCatalog',{},true])
    return {...capabilities,directStatus:{codex:'signed-out'}}
  })
  assert.equal(mac.directStatus.codex,'ready')
  assert.throws(()=>spawnSettings(input,null,mini),/登录/)
  receiveHeartbeat(mac,{capabilities:{directEngines:{codex:true}}},mac.id)
  assert.deepEqual(mac.directModels.codex,[])
  assert.throws(()=>spawnSettings(input,null,mac),/目录/)
  assert.equal(spawnSettings({runtime:'direct'},null,mac).model,'default')
})

test('only explicitly selected parent references are projected to a child',()=>{
  const parent={id:'parent',upstreamIds:['web','bot','host'],inputs:[
    {kind:'md',title:'approved',content:'read me',token:'hidden'},
    {kind:'md',title:'private',shareable:false,content:'hidden'},
    {kind:'file',filePath:'/fixture/remote-hub.json'},
    {kind:'web',url:'https://example.org/?token=hidden'},
    {kind:'md',content:'Authorization: Bearer hidden'}]}
  const page={nodes:[parent,...['web','bot','host','unrelated'].map((id,i)=>({
    id,kind:'resource',resourceType:['web','feishu-bot','server','web'][i],title:id,url:'https://example.org/',password:'hidden'}))]}
  const params={parent,page,uid:()=>1,outputs:[],live:new Map()}
  const rows=spawnInputs({...params,input:{parentNodeId:parent.id}})
  assert.deepEqual(rows.map(r=>r.title),['approved','web'])
  assert.doesNotMatch(JSON.stringify(rows),/hidden|remote-hub/)
  assert.deepEqual(spawnInputs({...params,input:{}}),[])
})

test('Codex command discovery is device scoped and does not replace the command transport flag',()=>{
  const row={id:'fixture'}
  const beat=extra=>receiveHeartbeat(row,{capabilities:{directEngines:{codex:true},directCommands:true,...extra}},row.id)
  const directCommandCatalog={codex:['help','mcp','hooks','hooks','private','command/exec','/plugins'],antigravity:['mcp']}
  beat({directCommandCatalog})
  assert.deepEqual(row.directCommandCatalog,{codex:['help','mcp','hooks']})
  assert.equal(row.directCommands,true)
  beat({})
  assert.deepEqual(row.directCommandCatalog,{})
  beat({directCommandCatalog,directCommands:false})
  assert.deepEqual(row.directCommandCatalog,{})
})

test('a delayed copy of the previous direct failure cannot replace a fresh dispatch',()=>{
  const failure={orcaSessionId:'aaaaaaaa-aaaa-8aaa-8aaa-aaaaaaaaaaaa',runtime:'direct',agent:'codex',
    state:'failed',failureKey:'epoch:7',lastError:'engine error',lastErrorCode:'old',updatedAt:100,lastActivityAt:100}
  const launch=()=>({...failure,state:'working',updatedAt:Date.now(),dispatchAt:Date.now()})
  const worker={agents:[launch()]}
  function beat(row) {
    receiveHeartbeat(worker,{agents:[row]},'mac')
    return worker.agents[0]
  }
  for (let n=0;n<2;n++) {
    const late={...failure}
    const live=beat(late)
    assert.equal(live.state,'working')
    assert.equal(live.failureKey,undefined)
    assert.equal(live.lastError,undefined)
    assert.equal(live.lastErrorCode,undefined)
    assert.notEqual(live,late)
    assert.deepEqual(late,failure)
  }
  // Identical error text on another turn is a new failure, even if the
  // worker's timestamp is far behind the Hub.
  const fresh={...failure,failureKey:'epoch:9',updatedAt:101,lastActivityAt:101}
  assert.equal(beat(fresh),fresh)
  for (const patch of [{sessionOccupied:true},{failureKey:undefined},{agent:'antigravity'}]) {
    worker.agents=[launch()]
    const row={...failure,...patch}
    assert.equal(beat(row),row)
  }
  worker.agents=[{...launch(),dispatchAt:Date.now()-3000}]
  assert.equal(beat(failure),failure)
  const legacy={...failure,orcaSessionId:'legacy',runtime:'orca'}
  worker.agents=[{...legacy,state:'working',dispatchAt:Date.now()}]
  assert.equal(beat(legacy),legacy)
})
