import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import {referenceMetadata,resolveDroppedFilesLocal,chatPathAttachment} from '../mindflow-hub/attachments-local.mjs'
import {canvasAction,validateIncomingFiles,saveIncomingFiles,formatPromptWithAttachments} from '../mindflow-hub/images.mjs'
import {createMessageQueue} from '../mindflow-hub/queue.mjs'
import {mutateResources} from '../mindflow-hub/team.mjs'

const size=200*1024*1024
function fixture(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'mf-reference-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  const filePath=path.join(dir,'数据集.zip')
  fs.writeFileSync(filePath,'original')
  fs.truncateSync(filePath,size)
  return {dir,filePath,name:path.basename(filePath),size,lastModified:fs.statSync(filePath).mtimeMs}
}

test('Finder drag and Spotlight verify names, size, timestamp, directories and ambiguous copies', {skip:process.platform!=='darwin'},async t=>{
  const item=fixture(t),other=fixture(t)
  const folder={name:path.basename(item.dir),size:0}
  const run=async(cmd,args)=>{
    assert.equal(cmd,'/usr/bin/osascript')
    assert.match(args.join(' '),/NSPasteboardNameDrag/)
    return {stdout:JSON.stringify([[item.filePath,item.dir],[]])}
  }
  const {matches}=await resolveDroppedFilesLocal({items:[item,folder]},run)
  assert.equal(matches[0].filePath,item.filePath)
  assert.equal(matches[1].isDirectory,true)
  const spotlight=async cmd=>({stdout:cmd.endsWith('mdfind')?[item.filePath,other.filePath].join('\0'):'[[],[]]'})
  const find=async(workDir,lastModified=0)=>(await resolveDroppedFilesLocal({items:[{...item,lastModified}],workDir},spotlight)).matches[0]
  assert.equal(await find(''),null)
  assert.equal((await find(other.dir)).filePath,other.filePath)
  assert.equal(await find(item.dir,item.lastModified-10000),null)
})

test('canvas references a 200 MB local file without an upload or content read',async t=>{
  const item=fixture(t)
  const page={id:'p',nodes:[]},snapshot={hubMode:'local',pages:[page]}
  const res=await canvasAction('mindflow.createCanvasFileNode',{pageId:page.id,host:'local',...item},{
    snapshot,job:()=>assert.fail('unexpected upload'),
    mutate:(op,data)=>{mutateResources(page,op,data,()=> 'file');return snapshot}
  })
  const [node]=res.snapshot.pages[0].nodes
  assert.equal(node.resourceType,'file')
  assert.equal(node.filePath,item.filePath)
  assert.equal(node.size,size)
  assert.ok(!node.content)
  assert.deepEqual(fs.readdirSync(item.dir),[item.name])
})

test('send, withdraw, remove and auto-drain only dispose of queue sidecars, never original references',async t=>{
  const {dir,filePath,name}=fixture(t)
  const file=chatPathAttachment(filePath)
  assert.equal(file.localPath,filePath)
  assert.equal(file.dataUrl,undefined)
  const attachmentDir=path.join(dir,'attachments')
  const queueDir=path.join(dir,'queue')
  let state={pages:[{id:'p',nodes:[{id:'n'}]}]},sent=0
  const create=()=>createMessageQueue({dir:queueDir,read:()=>state,save:fn=>{state=fn(structuredClone(state))},
    send:async({files})=>{
      const saved=saveIncomingFiles(files,{attachmentDir})
      assert.equal(saved[0].size,size)
      assert.equal(formatPromptWithAttachments('检查',[],saved),'检查\n\n【附件文件】\n- [附件 1: '+name+'] '+filePath)
      sent++
    }})
  const target={pageId:'p',nodeId:'n'}
  for (const op of ['withdraw','remove','sendNow','drain']) {
    const ids={...target,itemId:'q_test_'+op}
    await create().mutate({...ids,op:'enqueue',files:[file]})
    assert.ok(fs.statSync(path.join(queueDir,ids.itemId+'.json')).size<1024)
    const restarted=create()
    if (op==='drain') await restarted.deliver(ids)
    else {
      const restored=await restarted.mutate({...ids,op})
      if (op==='withdraw') assert.deepEqual(restored.files,[file])
    }
    assert.equal(fs.existsSync(attachmentDir),false)
    assert.deepEqual(fs.readdirSync(queueDir),[])
    assert.equal(fs.statSync(filePath).size,size)
    const head=Buffer.alloc(8),fd=fs.openSync(filePath,'r')
    try { fs.readSync(fd,head) } finally { fs.closeSync(fd) }
    assert.equal(head.toString(),'original')
  }
  assert.equal(sent,2)
  const ids={...target,itemId:'q_test_collision'}
  const collision=path.join(queueDir,ids.itemId+'.json')
  fs.writeFileSync(collision,'keep')
  await assert.rejects(create().mutate({...ids,op:'enqueue',files:[file]}))
  assert.equal(fs.readFileSync(collision,'utf8'),'keep')
})

test('references reject private files, symlinks and prompt injection',t=>{
  const {dir,filePath}=fixture(t)
  for (const localPath of ['a.txt','/tmp/file\nnext','/tmp/[x]','/tmp/bot-secrets.json','/tmp/.mindflow-bot-secrets.json']) {
    assert.throws(()=>validateIncomingFiles([{localPath}]))
  }
  const link=path.join(dir,'link')
  fs.symlinkSync(filePath,link)
  assert.throws(()=>referenceMetadata(link))
  assert.throws(()=>saveIncomingFiles([{localPath:link}]))
})

test('metadata resolution precedes the browser upload cap and never reads the matched file',async t=>{
  const item=fixture(t)
  let match=true
  const ctx=vm.createContext({callHub:async(name,{items})=>{
    assert.equal(name,'clipboard.resolveDroppedFiles')
    assert.deepEqual(Object.keys(items[0]),['name','size','lastModified'])
    return {host:'mac',matches:[match?item:null]}
  }})
  vm.runInContext(fs.readFileSync(new URL('../mindflow-ui/file-references.js',import.meta.url),'utf8'),ctx)
  const file={name:item.name,size,lastModified:item.lastModified}
  const [ref]=await ctx.resolveFileBatch([file],{})
  assert.equal(ref.filePath,item.filePath)
  assert.equal(ref.host,'mac')
  assert.equal(ref.upload,undefined)
  match=false
  await assert.rejects(ctx.resolveFileBatch([file],{}),/未定位到本机路径，跨设备上传单文件上限 15 MB/)
  const [uri]=ctx.transferFiles({files:[file],getData:()=>encodeURI('file://'+item.filePath)})
  assert.equal(uri.filePath,item.filePath)
})
