import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {fileURLToPath,pathToFileURL} from 'node:url'
import {once} from 'node:events'
import {fixtureCatalog} from './direct-device-fixture.mjs'
import {randomUUID} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {digest} from '../mindflow-hub/direct-orca-archive.mjs'
import {readChatImageDataUrl} from '../mindflow-hub/images.mjs'

const gif=Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==','base64')
const expected='data:image/gif;base64,'+gif.toString('base64')
const denied=promise=>assert.rejects(promise,{message:'图片不可用或无权读取'})
const write=(file,data)=>fs.writeFileSync(file,JSON.stringify(data),{mode:0o600})
const other='01234567-89ab-8def-8012-3456789abcde'

function fixture(t,host='worker') {
  const home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'mf-import-preview-')))
  const saved=['HOME','CONTEXT_DOCK_VAULT','CONTEXT_DOCK_DISABLE_ORCA_DB','ORCA_CLI_COMMAND','ORCA_USER_DATA_PATH'].map(key=>[key,process.env[key]])
  t.after(()=>{
    for (const [key,value] of saved) {
      if (value===undefined) delete process.env[key]
      else process.env[key]=value
    }
    fs.rmSync(home,{recursive:true,force:true})
  })
  const vaultDir=path.join(home,'vault')
  fs.mkdirSync(vaultDir)
  Object.assign(process.env,{HOME:home,CONTEXT_DOCK_VAULT:vaultDir,CONTEXT_DOCK_DISABLE_ORCA_DB:'1',
    ORCA_CLI_COMMAND:path.join(home,'absent'),ORCA_USER_DATA_PATH:path.join(home,'profile')})
  const archive=path.join(home,'archive'),sourceSid=randomUUID(),epoch=randomUUID()
  const dir=path.join(archive,sourceSid),name=digest(gif)+'.gif'
  fs.mkdirSync(path.join(dir,'attachments'),{recursive:true,mode:0o700})
  fs.writeFileSync(path.join(dir,'attachments',name),gif)
  const original='/example/photo.gif'
  const entry={ordinal:1,role:'user',kind:'message',images:[{path:original}],archiveAttachments:[{original,file:name}]}
  const page={entries:[entry],epoch,orcaSessionId:sourceSid,cursor:null}
  write(path.join(dir,'latest.json'),page)
  const session={epoch,count:1,busy:false,missing:0,pages:{latest:digest(JSON.stringify(page))},files:[name]}
  const index={version:1,source:'orca',profile:'test',host,createdAt:new Date().toISOString(),sessions:{[sourceSid]:session}}
  write(path.join(archive,'manifest.json'),index)
  fs.writeFileSync(path.join(archive,'SHA256'),digest(JSON.stringify(index)))
  const plan=path.join(home,'plan.json'),out=path.join(home,'result.json')
  const item={pageId:'p',nodeId:'n',sourceSid,agent:'codex',host,cwd:home,model:'default',effort:''}
  write(plan,{version:1,items:[item]})
  execFileSync(process.execPath,[fileURLToPath(new URL('../scripts/import-orca-direct.mjs',import.meta.url)),
    '--archive',archive,'--plan',plan,'--host',host,'--out',out,'--apply'],{env:{HOME:home},stdio:'ignore'})
  fs.rmSync(archive,{recursive:true})
  const {sid}=JSON.parse(fs.readFileSync(out)).items[0]
  const root=path.join(home,'.mindflow-direct-v1'),record=path.join(root,sid+'.json')
  const data=JSON.parse(fs.readFileSync(record)),file=data.entries[0].images[0].path
  const read=(target=file,options={})=>readChatImageDataUrl(target,{archiveHost:host,vaultDir,orcaSessionId:sid,dbPath:'',...options})
  return {home,vaultDir,sid,root,record,data,file,read,sourceSid}
}

test('local Dashboard resolves an imported attachment only for its current binding',async t=>{
  const {vaultDir,sid,file}=fixture(t,'local')
  const {readMindflowImage}=await import('../context-dock-plugin/src/mindflow-core.mjs')
  const node={id:'n',runtime:'direct',agent:'codex',orcaSessionId:sid}
  write(path.join(vaultDir,'mindflow.json'),{activePageId:'p',pages:[{id:'p',nodes:[node]}]})
  const read=(target,expectedSessionId=sid)=>readMindflowImage(vaultDir,{pageId:'p',nodeId:'n',path:target,expectedSessionId})
  assert.equal((await read(file)).dataUrl,expected)
  await assert.rejects(read(file,other),/会话已切换/)
  const normal=path.join(vaultDir,'attachments','new.gif')
  fs.mkdirSync(path.dirname(normal),{recursive:true})
  fs.writeFileSync(normal,gif)
  assert.equal((await read(normal)).dataUrl,expected)
  fs.writeFileSync(file,'GIF89a changed')
  await denied(read(file))
})

test('Worker checks device, direct identity and the live file list without recovering a turn',async t=>{
  const {file,read,record,data,sourceSid}=fixture(t)
  data.active={token:'example'}
  data.state='working'
  write(record,data)
  assert.equal((await read()).dataUrl,expected)
  assert.deepEqual(JSON.parse(fs.readFileSync(record)),data)
  for(const orcaSessionId of [undefined,other,sourceSid]) await denied(read(file,{orcaSessionId}))
  await denied(read(file,{archiveHost:'another'}))
  for(const change of [{sid:other},{migration:null},{migration:{...data.migration,files:[]}},
    {migration:{...data.migration,files:path.basename(file)}}]) {
    write(record,{...data,...change})
    await denied(read())
  }
})

test('private paths reject traversal, directory aliases, symlinks, hard links and loose permissions',async t=>{
  const {file,read,record,root,home,vaultDir}=fixture(t)
  const folder=path.dirname(file)
  await denied(read(folder+'/../attachments/'+path.basename(file)))
  const alias=path.join(home,'alias')
  fs.symlinkSync(folder,alias)
  await denied(read(path.join(alias,path.basename(file))))
  for(const target of [file,record,folder,path.dirname(folder),root]) {
    const backup=target+'-copy'
    fs.renameSync(target,backup)
    fs.symlinkSync(backup,target)
    await denied(read())
    fs.unlinkSync(target)
    fs.renameSync(backup,target)
    const mode=fs.statSync(target).mode
    fs.chmodSync(target,mode|0o040)
    await denied(read())
    fs.chmodSync(target,mode)
  }
  fs.mkdirSync(path.join(vaultDir,'attachments'))
  const link=path.join(vaultDir,'attachments','copy.gif')
  fs.linkSync(file,link)
  await denied(read())
  await denied(read(link))
  fs.unlinkSync(link)
  assert.equal((await read()).dataUrl,expected)
})

test('migration manifest cannot authorize a changed, oversized or non-image file',async t=>{
  const {file,read,data,record}=fixture(t)
  fs.writeFileSync(file,'GIF89a changed')
  await denied(read())
  for (const bytes of [Buffer.from('ordinary file'),Buffer.concat([gif,Buffer.alloc(8*1024*1024)])]) {
    const name=digest(bytes)+'.gif'
    const target=path.join(path.dirname(file),name)
    fs.writeFileSync(target,bytes,{mode:0o600})
    data.migration.files=[name]
    write(record,data)
    await denied(read(target))
  }
})

for (const embedded of [false,true]) test((embedded?'embedded':'standalone')+' Worker reads imported images through Hub routing',async t=>{
  const {home,vaultDir,sid,file}=fixture(t)
  const workerId='worker',dir=embedded?'context-dock-plugin/src':'mindflow-hub'
  const base=path.join(home,dir),src=new URL('../'+dir+'/',import.meta.url)
  fs.mkdirSync(base,{recursive:true})
  for (const name of fs.readdirSync(src).filter(n=>n.endsWith('.mjs')))
    fs.copyFileSync(new URL(name,src),path.join(base,name))
  fixtureCatalog(base)
  fs.writeFileSync(path.join(base,'direct-provider.mjs'),`
    export const directCapabilities=()=>({codex:true,antigravity:false})
    export function runProvider(){throw Error('unexpected inference')}
  `)
  const node={id:'n',agent:'codex',host:workerId,sessionHost:workerId,runtime:'direct',
    orcaSessionId:sid,liveState:'done',inputs:[],outputs:[]}
  write(path.join(home,'hub-state.json'),{activePageId:'p',pages:[{id:'p',title:'test',nodes:[node]}]})
  const {createStandaloneHub}=await import('../mindflow-hub/server.mjs')
  const {server}=createStandaloneHub({dataDir:home,authToken:'fixture'})
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  const hubUrl='http://127.0.0.1:'+server.address().port
  const config={hubUrl,workerId,workerName:'test',token:'fixture',enabled:true}
  let stop
  try {
    if (embedded) {
      write(path.join(vaultDir,'remote-hub.json'),config)
      const bridge=await import(pathToFileURL(path.join(base,'remote-hub-bridge.mjs')))
      stop=bridge.stopEmbeddedRemoteWorker
      await bridge.syncEmbeddedRemoteWorker(vaultDir)
      await bridge.triggerEmbeddedHeartbeat(vaultDir)
    } else {
      const {startMindflowWorkerConnector}=await import(pathToFileURL(path.join(base,'worker-agent.mjs')))
      const worker=startMindflowWorkerConnector({...config,vaultDir})
      stop=worker.stop
      await worker.triggerHeartbeat()
    }
    const read=()=>fetch(hubUrl+'/api/request',{method:'POST',headers:{authorization:'Bearer fixture'},
      signal:AbortSignal.timeout(5000),body:JSON.stringify({name:'mindflow.readImage',
        input:{pageId:'p',nodeId:'n',expectedSessionId:sid,path:file}})}).then(r=>r.json())
    const preview=await read()
    assert.equal(preview.ok,true)
    assert.equal(preview.output.dataUrl,expected)
    fs.writeFileSync(file,'GIF89a modified')
    const failure=await read()
    assert.equal(failure.ok,false)
    assert.ok(!JSON.stringify(failure).includes(home))
  } finally {
    stop?.()
    server.closeAllConnections()
    server.close()
  }
})
