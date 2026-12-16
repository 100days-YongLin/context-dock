import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {once} from 'node:events'
import {chatPathAttachments,readClipboardFilesLocal} from '../mindflow-hub/attachments-local.mjs'

const images=Array.from({length:10},(_,i)=>{
  // Distinct palette entries let the receiving CLI check bytes as well as names.
  const gif=Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==','base64')
  gif[16]=i+1
  return {name:'图'+(i+1)+'.gif',dataUrl:'data:image/gif;base64,'+gif.toString('base64')}
})
const files=Array.from({length:8},(_,i)=>({name:'note-'+i+'.txt',
  dataUrl:'data:text/plain;base64,'+Buffer.from('note '+i).toString('base64')}))
const bytes=item=>Buffer.from(item.dataUrl.split(',')[1],'base64')
const tooMany=[...images,images[0]]

function temp(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'mf-chat-attachments-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  return dir
}

test('native mixed selections count images and ordinary files separately without truncation',async t=>{
  const dir=temp(t)
  const items=[...images.slice(0,5),...files,...images.slice(5)]
  const paths=items.map(item=>{
    const file=path.join(dir,item.name)
    fs.writeFileSync(file,bytes(item))
    return file
  })
  const picked=chatPathAttachments(paths)
  assert.deepEqual(picked.map(p=>p.name),items.map(p=>p.name))
  assert.deepEqual(picked.filter(p=>p.isImage).map(p=>p.dataUrl),images.map(p=>p.dataUrl))
  assert.throws(()=>chatPathAttachments(Array(11).fill(paths[0])),/10 张图片/)
  assert.throws(()=>chatPathAttachments(Array(9).fill(paths[5])),/8 个附件文件/)
  if (process.platform==='darwin') {
    const clipboard=async list=>readClipboardFilesLocal({},async()=>({stdout:JSON.stringify([list])}))
    assert.deepEqual((await clipboard(paths)).files,picked)
    await assert.rejects(clipboard(Array(11).fill(paths[0])),/10 张图片/)
  }
})

function verifyPrompt(dir,name) {
  const prompt=fs.readFileSync(path.join(dir,name),'utf8')
  const parts=[...prompt.matchAll(/^- \[(附图|附件) (\d+): ([^\]]+)\] (.+)$/gm)]
  assert.equal(parts.length,18)
  const paths=new Set()
  for (const [index,item] of [...images,...files].entries()) {
    const [,kind,number,label,file]=parts[index]
    assert.equal(kind,index<10?'附图':'附件')
    assert.equal(+number,index<10?index+1:index-9)
    assert.equal(label,item.name)
    assert.ok(file.startsWith(dir+path.sep))
    assert.deepEqual(fs.readFileSync(file),bytes(item))
    paths.add(file)
  }
  assert.equal(paths.size,18)
}

async function transport(t,dir,remote) {
  const cli=path.join(dir,'mock-orca')
  const env=process.env
  process.env={...env,HOME:dir,ORCA_CLI_COMMAND:cli,CONTEXT_DOCK_VAULT:dir,ORCA_USER_DATA_PATH:path.join(dir,'profile'),
    CONTEXT_DOCK_DISABLE_ORCA_DB:'1'}
  t.after(()=>{process.env=env})
  fs.writeFileSync(cli,`#!/bin/sh
case "$1 $2" in
  "agent launch")
    while [ "$#" -gt 0 ] && [ "$1" != "--prompt" ]; do shift; done
    printf '%s' "$2" > "$HOME/launch"
    echo '{"orcaSessionId":"demo"}' ;;
  "agent list") echo '{"agents":[{"orcaSessionId":"demo","state":"working"}]}' ;;
  "agent send")
    [ "$3" = 'orca_session_id:demo' ] || exit 2
    if [ -f "$HOME/fail" ]; then
      printf '%s' "$4" > "$HOME/failed"
      echo '{"error":{"message":"synthetic failure"}}'
      exit 1
    fi
    if [ -f "$HOME/returned" ]; then
      echo '{"status":"returned"}'
      exit 0
    fi
    printf '%s' "$4" > "$HOME/retry"
    echo '{"delivery":"confirmed"}' ;;
  *) echo '{}' ;;
esac`,{mode:0o700})
  const host=remote?'mock':'local'
  const node={id:'n',host,title:'Example',agent:'codex',inputs:[],outputs:[]}
  const file=path.join(dir,remote?'hub-state.json':'mindflow.json')
  fs.writeFileSync(file,JSON.stringify({activePageId:'p',pages:[{id:'p',workDir:dir,projectHost:host,nodes:[node]}]}))
  const {dispatchHubAction}=await import('../context-dock-plugin/src/action-router.mjs')
  if (remote) {
    const {createStandaloneHub}=await import('../mindflow-hub/server.mjs')
    const {startMindflowWorkerConnector}=await import('../mindflow-hub/worker-agent.mjs')
    const {server}=createStandaloneHub({dataDir:dir,authToken:'test'})
    server.listen(0,'127.0.0.1')
    await once(server,'listening')
    t.after(()=>{server.closeAllConnections();server.close()})
    const hubUrl='http://127.0.0.1:'+server.address().port
    fs.writeFileSync(path.join(dir,'remote-hub.json'),JSON.stringify({enabled:true,hubUrl,token:'test'}))
    const worker=startMindflowWorkerConnector({hubUrl,workerId:host,token:'test',orcaBin:cli,vaultDir:path.join(dir,'worker')})
    t.after(()=>worker.stop())
    await worker.triggerHeartbeat()
  }
  const call=(name,input)=>dispatchHubAction('mindflow.'+name,{pageId:'p',nodeId:'n',...input},{clientOnly:true})
  return {call,read:()=>JSON.parse(fs.readFileSync(file)).pages[0].nodes.find(n=>n.id==='n')}
}

for (const remote of [false,true]) test((remote?'Hub and Worker':'local')+' preserve ordered attachments through launch, queue failure and manual retry',async t=>{
  const dir=temp(t)
  const {call,read}=await transport(t,dir,remote)
  const run={promptOverride:'check',images,files}
  await assert.rejects(call('runNode',{...run,images:tooMany}),/10 张图片/)
  assert.ok(!fs.existsSync(path.join(dir,'launch')))
  await call('runNode',run)
  verifyPrompt(dir,'launch')
  const enqueue={op:'enqueue',text:'again',images,files}
  await assert.rejects(call('queue',{...enqueue,images:tooMany}),/10 张图片/)
  await assert.rejects(call('queue',{...enqueue,files:[...files,files[0]]}),/8 个附件文件/)
  assert.equal(read().messageQueue?.length || 0,0)
  await call('queue',enqueue)
  const [item]=read().messageQueue
  assert.deepEqual(item.imageMeta.map(x=>x.name),images.map(x=>x.name))
  assert.equal(item.fileMeta.length,8)
  assert.doesNotMatch(JSON.stringify(item),/base64/)
  const send={op:'sendNow',itemId:item.id}
  const flag=path.join(dir,'fail')
  fs.writeFileSync(flag,'')
  await assert.rejects(call('queue',send),/synthetic failure/)
  assert.equal(read().messageQueue[0].id,item.id)
  verifyPrompt(dir,'failed')
  fs.unlinkSync(flag)
  await call('queue',send)
  verifyPrompt(dir,'retry')
  assert.deepEqual(read().messageQueue,[])
  fs.writeFileSync(path.join(dir,'returned'),'')
  await call('queue',enqueue)
  const itemId=read().messageQueue[0].id
  await assert.rejects(call('queue',{op:'sendNow',itemId}),/退回/)
  assert.ok(read().sessionBlocked && read().queuePaused)
  await assert.rejects(call('runNode',run),/退回/)
  await call('queue',{op:'resume',expectedSessionId:'demo',reviewed:true})
  assert.ok(read().messageQueue[0].sendError)
  const {withdrawn}=await call('queue',{op:'withdraw',itemId})
  assert.deepEqual(withdrawn.images,images)
  assert.deepEqual(withdrawn.files,files)
})
