import test from 'node:test'
import assert from 'node:assert/strict'
import {once} from 'node:events'
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import vm from 'node:vm'
import {createStandaloneHub} from '../mindflow-hub/server.mjs'

const agent='antigravity'
const model={id:'fixture/opus-5.6',label:'Opus 5.6 (fixture)',efforts:['high','max']}
const capabilities=rows=>({nativeOnly:true,orcaAvailable:false,refreshDirect:true,
  directEngines:{antigravity:true},directStatus:{antigravity:'ready'},directModels:{antigravity:rows}})
const host=(snap,id)=>snap.catalog.hosts.find(h=>h.id===id)
const rows=(snap,id)=>host(snap,id).directModels.antigravity

test('refresh publishes newly discovered Antigravity models to open pickers on the right device',async t=>{
  const dataDir=mkdtempSync(join(tmpdir(),'agy-catalog-'))
  const nodes=['one','two'].map(id=>({id,host:id,runtime:'direct',agent,model:'default'}))
  writeFileSync(join(dataDir,'hub-state.json'),JSON.stringify({activePageId:'p',pages:[{id:'p',nodes}]}))
  const {server}=createStandaloneHub({dataDir,nativeOnly:true,authToken:'fixture',adminToken:'',defaultWorker:'one'})
  t.after(async()=>{
    server.closeAllConnections()
    await new Promise(resolve=>server.close(resolve))
    rmSync(dataDir,{recursive:true,force:true})
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  const base='http://127.0.0.1:'+server.address().port+'/api/',headers={authorization:'Bearer fixture'}
  const api=async(route,body)=>(await fetch(base+route,{headers,method:body?'POST':'GET',
    body:JSON.stringify(body),signal:AbortSignal.timeout(5000)})).json()
  const beat=(workerId,models)=>api('worker/heartbeat',{workerId,agents:[],capabilities:capabilities(models)})
  const snapshot=async input=>(await api('request',{name:'mindflow.getSnapshot',input})).output
  await beat('one',[])
  await beat('two',[])
  const ui={snap:await snapshot({})}
  const picker=vm.createContext({ui,effortLabels:{},changingHosts:new Set(),isDirectTask:()=>true,nativePending:()=>false,
    composerEngine:n=>n,directAgentName:()=>agent,esc:String,ICONS:{check:''},directAgentsOn:()=>[agent]})
  vm.runInContext(readFileSync(new URL('../mindflow-ui/direct-models.js',import.meta.url),'utf8'),picker)
  const button={}
  let menu=''
  picker.watchDirectCatalog(button,()=>[host(ui.snap,'one')],()=>{
    menu=picker.directMenu(host(ui.snap,'one'),nodes[0])
  })
  const stream=await fetch(base+'events',{headers,signal:AbortSignal.timeout(4500)})
  const reader=stream.body.pipeThrough(new TextDecoderStream()).getReader()
  let buffer=''
  async function frame(){
    while(!buffer.includes('\n\n')){
      const {done,value}=await reader.read()
      assert.equal(done,false)
      buffer+=value
    }
    const i=buffer.indexOf('\n\n'),line=buffer.slice(0,i)
    buffer=buffer.slice(i+2)
    return line
  }
  try {
    assert.equal(await frame(),': connected')
    const pending=snapshot({forceCatalog:true,host:'one'})
    const {jobs}=await api('worker/poll?workerId=one')
    assert.equal(jobs.length,1)
    assert.equal(jobs[0].type,'refreshDirectCatalog')
    await api('worker/result',{workerId:'one',jobId:jobs[0].jobId,ok:true,result:capabilities([model])})
    const refreshed=await pending
    assert.deepEqual(rows(refreshed,'one'),[model])
    assert.deepEqual(rows(refreshed,'two'),[])
    // A matching heartbeat will not produce a second change, so the refresh
    // itself must reach the open picker before any other heartbeat arrives.
    const event=await frame()
    assert.match(event,/^event: mindflow.changed\ndata: /)
    ui.snap=JSON.parse(event.split('\ndata: ')[1])
    button.syncDirectCatalog()
    assert.ok(menu.includes('data-model="'+model.id+'"'))
    assert.ok(menu.includes(model.label))
    assert.equal(picker.directMismatch(host(ui.snap,'one'),agent,model.id,'max'),'')
    assert.ok(picker.directMismatch(host(ui.snap,'two'),agent,model.id,'max'))
    const select=nodeId=>api('request',{name:'mindflow.mutate',input:{op:'updateNode',pageId:'p',
      nodeId,runtime:'direct',agent,model:model.id,effort:'max'}})
    assert.equal((await select('one')).ok,true)
    assert.equal((await select('two')).ok,false)
    const saved=(await snapshot({})).pages[0].nodes
    assert.equal(saved[0].model,model.id)
    assert.equal(saved[0].effort,'max')
    assert.equal(saved[1].model,'default')
    await beat('one',[])
    assert.deepEqual(rows(await snapshot({}),'one'),[])
    assert.equal((await select('one')).ok,false)
  } finally {await reader.cancel().catch(()=>{})}
})
