import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {once} from 'node:events'
import {downloadDelivery,serveDelivery} from '../mindflow-hub/direct-delivery-files.mjs'

const sid='12345678-1234-8234-9234-123456789abc'
const owner='structured-agent-session-'+sid
const bytes=Buffer.from([0,1,255,128,3])
const write=(p,data)=>fs.writeFileSync(p,JSON.stringify(data))
function fixture(t) {
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'delivery-')))
  const vault=root+'/vault',workDir=root+'/project',session=vault+'/sessions/'+owner
  const run=session+'/outputs/done',filePath=workDir+'/报告.pdf'
  fs.mkdirSync(run,{recursive:true})
  fs.mkdirSync(workDir)
  fs.writeFileSync(filePath,bytes)
  const out=p=>({id:'out::session/'+owner+'::done::'+p,filePath:p})
  const node={title:'示例交付',prompt:'请生成文件',id:'task',agent:'codex',host:'local',orcaSessionId:sid,outputs:[out(filePath)],inputs:[]}
  const page={id:'p',title:'示例工作区',selectedNodeId:'task',workDir,nodes:[node]}
  const input={pageId:'p',nodeId:'task',expectedSessionId:sid,filePath}
  const archive=(paths,status='completed')=>write(run+'/run.json',{id:'done',nodeId:'session/'+owner,status,files:paths.map(path=>({path}))})
  archive([filePath])
  write(session+'/node.json',{id:'session/'+owner,kind:'session',workDir})
  const env={...process.env}
  Object.assign(process.env,{HOME:root,CONTEXT_DOCK_VAULT:vault,ORCA_CLI_COMMAND:root+'/missing',
    CONTEXT_DOCK_DISABLE_ORCA_DB:'1',ORCA_USER_DATA_PATH:root+'/profile'})
  fs.mkdirSync(root+'/.mindflow-direct-v1',{mode:0o700})
  const current=workDir+'/new file.zip'
  fs.writeFileSync(current,bytes)
  const reply={role:'assistant',kind:'message',ordinal:2,text:'已交付 [文件](./new%20file.zip)'}
  const chat={version:1,sid,cwd:workDir,epoch:'demo',state:'done',agent:'codex',
    entries:[{role:'user',ordinal:1,text:'请生成文件'},reply]}
  const save=()=>write(root+'/.mindflow-direct-v1/'+sid+'.json',chat)
  save()
  t.after(()=>{
    for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key]
    Object.assign(process.env,env)
    fs.rmSync(root,{recursive:true,force:true})
  })
  return {page,node,input,root,vault,workDir,filePath,archive,out,current,chat,reply,save}
}

test('archive authorization checks membership, owner, input, containment and file identity',async t=>{
  const {page,node,input,root,vault,workDir,filePath,archive,out}=fixture(t)
  const fetchFile=(p=filePath,action=async()=>{})=>serveDelivery({...input,filePath:p},()=>({page,node,host:'local'}),async payload=>{
    const result=await downloadDelivery(payload,vault)
    await action()
    return result
  })
  assert.deepEqual(Buffer.from((await fetchFile()).base64,'base64'),bytes)
  const lookup=()=>({page,node,host:'worker'})
  await assert.rejects(serveDelivery(input,lookup,()=>{ throw Error('Unknown worker job type: downloadTaskFile') }),/更新/)
  await assert.rejects(serveDelivery(input,lookup,()=>({name:'报告.pdf',size:8,base64:'YWJj'})),/回执/)
  node.inputs=[{filePath:'./报告.pdf'}]
  await assert.rejects(fetchFile())
  node.inputs=[]
  archive([filePath],'failed')
  await assert.rejects(fetchFile())
  archive([])
  await assert.rejects(fetchFile())
  fs.writeFileSync(root+'/other.pdf',bytes)
  fs.symlinkSync(root,workDir+'/alias')
  fs.symlinkSync(filePath,workDir+'/link.pdf')
  fs.writeFileSync(workDir+'/large.pdf',bytes)
  fs.truncateSync(workDir+'/large.pdf',16*1024*1024+1)
  const paths=[root+'/other.pdf',workDir+'/alias/other.pdf',workDir+'/link.pdf',workDir+'/large.pdf',workDir+'/../other.pdf']
  archive(paths)
  node.outputs=paths.map(out)
  for (const p of paths) await assert.rejects(fetchFile(p))
  archive([filePath])
  node.outputs=[out(filePath)]
  fs.linkSync(filePath,root+'/hard.pdf')
  await assert.rejects(fetchFile())
  fs.unlinkSync(root+'/hard.pdf')
  await assert.rejects(fetchFile(filePath,()=>{node.orcaSessionId='moved'}))
})

test('a current file requires a completed, explicit and stable assistant delivery',async t=>{
  const {vault,workDir,current,chat,reply}=fixture(t)
  const payload={host:'worker',workDir,orcaSessionId:sid,out:{id:'',filePath:current}}
  const read=async()=>({...chat,orcaSessionId:sid})
  const get=(history=read)=>downloadDelivery(payload,vault,'worker','',history)
  assert.equal((await get()).size,bytes.length)
  const text=reply.text
  for (reply.text of ['参考 '+text,'> '+text,'~~~\n'+text+'\n~~~','请查看 [文件](./new%20file.zip)','']) await assert.rejects(get())
  reply.text=text
  chat.entries[0].files=[{path:current}]
  await assert.rejects(get())
  delete chat.entries[0].files
  let calls=0
  await assert.rejects(get(async()=>({...await read(),epoch:String(++calls)})))
  await assert.rejects(downloadDelivery({...payload,workDir:'/'},vault,'worker','',read))
  await assert.rejects(downloadDelivery(payload,vault,'other','',read))
})

for (const mode of ['local','embedded','standalone']) test('byte-exact '+mode+' downloads via HTTP',async t=>{
  const {root,vault,page,node,input,reply,save}=fixture(t)
  const host=mode==='local'?'local':'mac'
  Object.assign(node,{host,sessionHost:host,runtime:'direct'})
  const state={activePageId:'p',pages:[page]}
  write(vault+'/mindflow.json',state)
  let url
  if (mode!=='local') {
    write(root+'/hub-state.json',state)
    const {createStandaloneHub}=await import('../mindflow-hub/server.mjs')
    const {server}=createStandaloneHub({dataDir:root,authToken:'fixture'})
    server.listen(0,'127.0.0.1')
    await once(server,'listening')
    t.after(()=>{server.closeAllConnections();server.close()})
    url='http://127.0.0.1:'+server.address().port
    const config={hubUrl:url,workerId:host,workerName:'test',token:'fixture',enabled:true}
    if (mode==='embedded') {
      write(vault+'/remote-hub.json',config)
      const bridge=await import('../context-dock-plugin/src/remote-hub-bridge.mjs')
      t.after(bridge.stopEmbeddedRemoteWorker)
      await bridge.syncEmbeddedRemoteWorker(vault)
      await bridge.triggerEmbeddedHeartbeat(vault)
    } else {
      const {startMindflowWorkerConnector}=await import('../mindflow-hub/worker-agent.mjs')
      const worker=startMindflowWorkerConnector({...config,vaultDir:vault})
      t.after(worker.stop)
      await worker.triggerHeartbeat()
    }
  }
  if (mode!=='standalone') {
    const dashboard=await import('../context-dock-plugin/src/dashboard-server.mjs')
    t.after(dashboard.stopDashboardServer)
    url=(await dashboard.ensureDashboardServer({preferredPort:0,onMountChange(){}})).url
  }
  const call=(patch={})=>request('mindflow.downloadTaskFile',{...input,...patch})
  async function request(name,input) {
    const res=await fetch(url+'/api/request',{method:'POST',headers:{origin:url,'content-type':'application/json',authorization:'Bearer fixture'},
      body:JSON.stringify({name,input}),signal:AbortSignal.timeout(7000)})
    const data=await res.json()
    if (!data.ok) throw Error(data.error)
    return data.output
  }
  for (const filePath of [input.filePath,'./new file.zip']) {
    const file=await call({filePath})
    assert.equal(file.name,path.basename(filePath))
    assert.deepEqual(Buffer.from(file.base64,'base64'),bytes)
  }
  if (mode==='standalone') {
    const {mobileAction}=await import('../context-dock-plugin/src/mobile-actions.mjs')
    const phone=(name,extra={})=>mobileAction({name,input:{pageId:'p',nodeId:'task',expectedSessionId:sid,...extra}},
      'p',request,{hash:'fixture-phone'},{enabled:true,workerId:'other',token:'fixture',vault})
    const {files}=await phone('mindflow.readChat')
    const file=files.find(f=>f.name==='new file.zip')
    assert.ok(file?.id.startsWith('hub.'))
    assert.deepEqual((await phone('mindflow.claimDelivery',{fileId:file.id})).buffer,bytes)
  }
  if (mode==='local' && process.env.MINDFLOW_DIALOG_TESTS==='1') {
    const {launchChromium}=await import('../scripts/check-mindflow-dialogs.mjs')
    const browser=await launchChromium()
    try {
      const tab=await browser.newPage()
      tab.setDefaultTimeout(5000)
      await tab.goto(url,{waitUntil:'domcontentloaded'})
      await tab.locator('#wf-node-task').waitFor()
      await tab.locator('#project-deliveries').click()
      const row=tab.locator('#delivery-center article').filter({hasText:'报告.pdf'})
      const download=tab.waitForEvent('download')
      await row.getByText('下载',{exact:true}).click()
      assert.deepEqual(fs.readFileSync(await (await download).path()),bytes)
    } finally { await browser.close() }
  }
  await assert.rejects(call({expectedSessionId:'unbound'}))
  await assert.rejects(call({filePath:'../other.pdf',workDir:root}))
  await assert.rejects(call({filePath:'./new file.zip',cursor:{epoch:'wrong',before:3}}))
  await assert.rejects(call({filePath:'./new file.zip',host:'elsewhere'}))
  reply.text='已撤回'
  save()
  await assert.rejects(call({filePath:'./new file.zip'}))
})
