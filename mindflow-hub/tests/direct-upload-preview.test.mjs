import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {once} from 'node:events'
import {pathToFileURL} from 'node:url'
import {createStandaloneHub} from '../server.mjs'
import {readChatImageDataUrl,saveIncomingImages,formatPromptWithImages} from '../images.mjs'
import {phoneImages,savePhoneImages} from '../direct-mobile-images.mjs'
import {directHistory} from '../direct-runtime.mjs'
import {nativeProjects,workerProjects} from '../worker-projects.mjs'
import {fixtureCatalog} from '../../tests/direct-device-fixture.mjs'
import {png} from '../../tests/photo-fixture.mjs'

const sid='12345678-1111-8111-8111-111111111111'
const other='12345678-1111-8111-8111-222222222222'
const write=(file,data)=>fs.writeFileSync(file,JSON.stringify(data),{mode:0o600})
const denied=p=>assert.rejects(p,{message:'图片不可用或无权读取'})

// Grayscale 1x1 JPEG, one zero DC coefficient and end-of-block.
const segment=(type,bytes)=>[255,type,0,bytes.length+2,...bytes]
const one=[1,...Array(16).fill(0)]
const jpeg=Buffer.from([255,216,...segment(219,[0,...Array(64).fill(1)]),
  ...segment(192,[8,0,1,0,1,1,1,17,0]),...segment(196,[0,...one,16,...one]),
  ...segment(218,[1,1,0,0,63,0]),63,255,217])
const jpg={name:'photo.jpg',mimeType:'image/jpeg',dataUrl:'data:image/jpeg;base64,'+jpeg.toString('base64')}

function fixture(t) {
  const home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'mf-upload-')))
  const env={HOME:home,CONTEXT_DOCK_DISABLE_ORCA_DB:'1',MINDFLOW_NATIVE_ONLY:'1',ORCA_CLI_COMMAND:path.join(home,'absent')}
  const old={...process.env}
  t.after(()=>{
    for (const key of Object.keys(env)) {
      if (old[key]===undefined) delete process.env[key]
      else process.env[key]=old[key]
    }
    fs.rmSync(home,{recursive:true,force:true})
  })
  Object.assign(process.env,env)
  const root=path.join(home,'.mindflow-direct-v1')
  fs.mkdirSync(root,{mode:0o700})
  const images=savePhoneImages(phoneImages([png,jpg]),'mobile:fixture')
  const entry={ordinal:1,kind:'message',role:'user',text:'',images}
  const data={version:1,sid,agent:'codex',state:'done',cwd:home,epoch:'fixture',entries:[entry],requests:{}}
  const record=path.join(root,sid+'.json')
  write(record,data)
  write(path.join(root,other+'.json'),{...data,sid:other,entries:[]})
  const file=images[0].path
  const read=(target=file,id=sid)=>readChatImageDataUrl(target,{orcaSessionId:id,dbPath:'',vaultDir:home})
  return {home,record,data,entry,file,read}
}

test('pure upload survives pagination and preview never recovers a stale executor',async t=>{
  const {record,data,entry,read}=fixture(t)
  data.entries.push(...Array.from({length:101},(_,i)=>({ordinal:i+2,kind:'message',role:'assistant',text:'ok'})))
  write(record,data)
  const page=await directHistory(sid)
  assert.deepEqual((await directHistory(sid,page.cursor)).entries[0],entry)
  write(record,{...data,state:'working',active:{token:'stale'}})
  const before=fs.readFileSync(record)
  assert.deepEqual(await read(),{dataUrl:png.dataUrl})
  assert.deepEqual(await read(entry.images[1].path),{dataUrl:jpg.dataUrl})
  assert.deepEqual(fs.readFileSync(record),before)
})

test('only exact structured user uploads after the imported prefix grant a preview',async t=>{
  const {record,data,entry,file,read}=fixture(t)
  await denied(read(file,other))
  await denied(read(file,'invalid'))
  await denied(read(path.dirname(file)+'/./'+path.basename(file)))
  for (const patch of [{role:'assistant'},{kind:'tool'},{answerQuestion:true},{images:[],text:file}]) {
    write(record,{...data,entries:[{...entry,...patch}]})
    await denied(read())
  }
  write(record,{...data,migration:{entryCount:1}})
  await denied(read())
  write(record,{...data,sid:other})
  await denied(read())
  write(record,data)
  fs.chmodSync(record,0o644)
  await denied(read())
})

test('desktop paste requires an exact structured reference, never a copied footer or another session',async t=>{
  const {home,record,data,entry,read}=fixture(t)
  const [saved]=saveIncomingImages([png],{attachmentDir:path.join(home,'attachments')})
  const file=saved.path
  const text=formatPromptWithImages('quoted',[saved])
  for (const row of [
    {...entry,text,images:[]},{...entry,text,images:[{path:file}],role:'assistant'},
    {...entry,images:[saved],answerQuestion:true},{...entry,images:[saved],hidden:true},
    {...entry,images:[{path:file,unavailable:true}]}
  ]) {
    write(record,{...data,entries:[row]})
    await denied(read(file))
  }
  const row={...entry,text,images:[{path:file}]}
  write(record,{...data,entries:[row],migration:{entryCount:1}})
  await denied(read(file))
  write(record,{...data,entries:[row]})
  assert.equal((await read(file)).dataUrl,png.dataUrl)
  await denied(read(file,other))
  await denied(read(path.dirname(file)+'/./'+path.basename(file)))
  await denied(readChatImageDataUrl(file,{orcaSessionId:sid,dbPath:'',vaultDir:path.join(home,'other')}))
  write(record,{...data,entries:[{kind:'imageView',role:'assistant',imageOperation:'view',images:[saved]}]})
  assert.equal((await read(file)).dataUrl,png.dataUrl)
})

test('desktop previews reject links, changed types, oversized bytes and missing originals independently',async t=>{
  const {home,record,data,entry,read}=fixture(t)
  const folder=path.join(home,'attachments')
  const images=saveIncomingImages([png,jpg],{attachmentDir:folder})
  const file=images[0].path
  write(record,{...data,entries:[{...entry,images}]})
  const history=async()=> (await directHistory(sid,undefined,home)).entries[0].images
  const before=fs.readFileSync(record)
  const backup=path.join(home,'backup')
  fs.linkSync(file,backup)
  await denied(read(file))
  fs.unlinkSync(backup)
  fs.renameSync(file,backup)
  assert.deepEqual(await history(),[{...images[0],unavailable:true},images[1]])
  assert.equal((await read(images[1].path)).dataUrl,jpg.dataUrl)
  fs.symlinkSync(backup,file)
  await denied(read(file))
  fs.unlinkSync(file)
  fs.renameSync(backup,file)
  assert.deepEqual(await history(),images)
  fs.renameSync(folder,backup)
  fs.symlinkSync(backup,folder)
  await denied(read(file))
  fs.unlinkSync(folder)
  fs.renameSync(backup,folder)
  fs.writeFileSync(file,jpeg)
  await denied(read(file))
  fs.writeFileSync(file,Buffer.from(png.dataUrl.split(',')[1],'base64'))
  fs.truncateSync(file,5*1024*1024+1)
  await denied(read(file))
  assert.equal((await history())[0].unavailable,true)
  assert.deepEqual(fs.readFileSync(record),before)
})

test('history marks only the missing upload and clears the flag when it returns',async t=>{
  const {record,file,entry,data}=fixture(t)
  data.entries.push(...Array.from({length:100},(_,i)=>({ordinal:i+2,kind:'message',role:'assistant',text:'ok'})))
  write(record,data)
  const before=fs.readFileSync(record)
  const {cursor}=await directHistory(sid)
  fs.renameSync(file,file+'.away')
  const first=async()=> (await directHistory(sid,cursor)).entries[0]
  assert.deepEqual(await first(),{...entry,images:[{path:file,unavailable:true},entry.images[1]]})
  fs.symlinkSync(file+'.away',file)
  assert.equal((await first()).images[0].unavailable,true)
  fs.unlinkSync(file)
  fs.renameSync(file+'.away',file)
  assert.deepEqual(await first(),entry)
  assert.deepEqual(fs.readFileSync(record),before)
})

test('history probes only bounded canonical upload metadata, never PC paths or image bytes',async t=>{
  const {record,file,entry,data,home}=fixture(t)
  const dir=path.dirname(file)
  const pc={path:path.join(home,'attachments','pc.png')}
  const traversal={path:dir+'/../'+path.basename(file)}
  const extra={path:path.join(dir,'a'.repeat(64)+'.png')}
  entry.images=[{path:file},{path:file},pc,traversal,extra]
  write(record,data)
  const stats=[],reads=[]
  const {lstatSync,readFileSync}=fs
  t.mock.method(fs,'lstatSync',(p,...args)=>{
    if (p===pc.path || String(p).includes('.mindflow-mobile-images')) stats.push(p)
    return lstatSync(p,...args)
  })
  t.mock.method(fs,'readFileSync',(p,...args)=>{
    reads.push(p)
    return readFileSync(p,...args)
  })
  const [row]=(await directHistory(sid)).entries
  assert.deepEqual(stats,[dir,file])
  assert.ok(reads.every(p=>p===record || typeof p==='string' && !p.endsWith('.png')))
  assert.deepEqual(row.images,[{path:file},{path:file},pc,{...traversal,unavailable:true},{...extra,unavailable:true}])
})

test('project scope allows only an owned session and exact mobile upload names',t=>{
  const {home,file}=fixture(t)
  const cwd=path.join(home,'project')
  fs.mkdirSync(cwd)
  const scope=nativeProjects(workerProjects({demo:cwd}))
  const prepare=(target,session={})=>scope.prepare('readImage',{orcaSessionId:sid,path:target},
    ()=>[{agent:'codex',runtime:'direct',cwd,orcaSessionId:sid,...session}])
  prepare(file)
  for (const patch of [{cwd:home},{agent:'antigravity'},{orcaSessionId:other}])
    assert.throws(()=>prepare(file,patch))
  for (const target of [path.join(cwd,'allowed.png'),file+'/../'+path.basename(file),file+'.tmp'])
    assert.throws(()=>prepare(target))
})

test('scoped desktop reads are pinned to the connector vault and owning Codex project',t=>{
  const {home}=fixture(t)
  const cwd=path.join(home,'project'),vault=path.join(home,'vault')
  fs.mkdirSync(cwd)
  const scope=nativeProjects(workerProjects({demo:cwd}),vault)
  const row={runtime:'direct',agent:'codex',cwd,orcaSessionId:sid}
  const prepare=(file,patch={},agents=[row])=>scope.prepare('readImage',{orcaSessionId:sid,path:file,...patch},()=>agents)
  const folder=path.join(vault,'attachments')
  for (const ext of ['gif','webp','jpg','png']) {
    const name='mindflow-paste-1700000000000-abcd1234.'+ext
    const file=path.join(folder,name)
    prepare(file)
    for (const target of [folder+'/./'+name,path.join(cwd,name),path.join(folder,'other.'+ext),
      path.join(home,'attachments',name),path.join(folder,'nested',name)]) assert.throws(()=>prepare(target))
    assert.throws(()=>prepare(file,{vaultDir:vault}))
    assert.throws(()=>prepare(file,{},[{...row,cwd:home}]))
    assert.throws(()=>prepare(file,{},[row,row]))
  }
})

test('JPEG needs a real frame and scan and cannot exceed one MiB',async t=>{
  const {entry,read}=fixture(t)
  const file=entry.images[1].path
  fs.writeFileSync(file,Buffer.from('ffd8ffda000800000000000000ffd9','hex'))
  await denied(read(file))
  const chunks=[jpeg.subarray(0,2)]
  for (let left=1024*1024-jpeg.length;left>0;) {
    const size=Math.min(60000,left)
    chunks.push(Buffer.from([255,254,(size-2)>>8,(size-2)&255]),Buffer.alloc(size-4))
    left-=size
  }
  const full=Buffer.concat([...chunks,jpeg.subarray(2)])
  fs.writeFileSync(file,full)
  assert.equal((await read(file)).dataUrl,'data:image/jpeg;base64,'+full.toString('base64'))
  fs.writeFileSync(file,Buffer.concat([full.subarray(0,-2),Buffer.from([0,255,217])]))
  await denied(read(file))
})

test('rejects aliases, links, unsafe modes, bad bytes, oversized and missing images',async t=>{
  const {home,file,read}=fixture(t)
  const vault=path.join(home,'attachments')
  fs.mkdirSync(vault)
  const alias=path.join(vault,'alias.png')
  fs.symlinkSync(file,alias)
  await denied(read(alias))
  fs.unlinkSync(alias)
  fs.linkSync(file,alias)
  await denied(read())
  fs.unlinkSync(alias)
  fs.chmodSync(file,0o644)
  await denied(read())
  fs.chmodSync(file,0o600)
  fs.renameSync(file,alias)
  fs.symlinkSync(alias,file)
  await denied(read())
  assert.equal((await read(alias)).dataUrl,png.dataUrl)
  fs.unlinkSync(file)
  for (const bytes of [jpeg,Buffer.from('not an image'),Buffer.from('89504e470d0a1a0a','hex'),Buffer.alloc(1024*1024+1)]) {
    fs.writeFileSync(file,bytes,{mode:0o600})
    await denied(read())
  }
  fs.unlinkSync(file)
  await denied(read())
  fs.renameSync(alias,file)
  const folder=path.dirname(file)
  fs.renameSync(folder,folder+'-real')
  fs.symlinkSync(folder+'-real',folder)
  await denied(read())
})

for (const embedded of [false,true]) test((embedded?'embedded':'standalone')+' Worker returns the original through Hub readImage',async t=>{
  const {home,file,entry,data,record}=fixture(t)
  const base=path.join(home,'worker'),vaultDir=path.join(home,'vault')
  for (const dir of [base,vaultDir]) fs.mkdirSync(dir)
  const [desktop]=saveIncomingImages([png],{attachmentDir:path.join(vaultDir,'attachments')})
  data.entries.push({...entry,ordinal:2,images:[{path:desktop.path}]})
  write(record,data)
  const hub=new URL('../',import.meta.url)
  const src=embedded?new URL('../../context-dock-plugin/src/',import.meta.url):hub
  for (const name of fs.readdirSync(src).filter(n=>n.endsWith('.mjs')))
    fs.copyFileSync(new URL(name,src),path.join(base,name))
  // Mirror the shared source overlay in a temporary plugin, never modify generated files.
  if (embedded) for (const name of ['images.mjs','direct-migration-images.mjs','direct-image-view.mjs','direct-runtime.mjs','worker-projects.mjs'])
    fs.copyFileSync(new URL(name,hub),path.join(base,name))
  fixtureCatalog(base)
  fs.writeFileSync(path.join(base,'direct-provider.mjs'),`
    export const directCapabilities=()=>({codex:true,antigravity:false})
    export function runProvider(){throw Error('unexpected inference')}
  `)
  const workerId='worker'
  const node={id:'n',agent:'codex',host:workerId,sessionHost:workerId,runtime:'direct',
    orcaSessionId:sid,liveState:'done',inputs:[],outputs:[]}
  write(path.join(home,'hub-state.json'),{activePageId:'p',pages:[{id:'p',title:'test',nodes:[node]}]})
  const {server}=createStandaloneHub({dataDir:home,authToken:'fixture',nativeOnly:true})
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
    const request=(name,patch={})=>fetch(hubUrl+'/api/request',{method:'POST',headers:{authorization:'Bearer fixture'},
      signal:AbortSignal.timeout(5000),body:JSON.stringify({name:'mindflow.'+name,
        input:{pageId:'p',nodeId:'n',expectedSessionId:sid,...patch}})}).then(r=>r.json())
    const chat=await request('readChat')
    assert.equal(chat.ok,true,chat.error)
    assert.deepEqual(chat.output.entries[0].images,entry.images)
    const [pc]=chat.output.entries[1].images
    assert.equal(pc.path,desktop.path)
    assert.equal((await request('readImage',{path:pc.path})).output.dataUrl,png.dataUrl)
    const preview=await request('readImage',{path:file})
    assert.equal(preview.ok,true,preview.error)
    assert.deepEqual(preview.output,{dataUrl:png.dataUrl})
    assert.equal((await request('readImage',{path:file,expectedSessionId:other})).ok,false)
    fs.unlinkSync(file)
    const refreshed=await request('readChat')
    assert.deepEqual(refreshed.output.entries[0].images,[{path:file,unavailable:true},entry.images[1]])
    const missing=await request('readImage',{path:file})
    assert.equal(missing.ok,false)
    assert.ok(!JSON.stringify(missing).includes(home))
  } finally {
    stop?.()
    server.closeAllConnections()
    server.close()
  }
})
