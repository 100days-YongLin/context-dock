import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {createProjectHistory} from '../mindflow-hub/project-history.mjs'
import {workerPrompt} from '../mindflow-hub/context.mjs'
import {formatPromptWithImages} from '../mindflow-hub/images.mjs'
import {handoffBudget} from '../mindflow-hub/handoff.mjs'
import {mobileAction} from '../context-dock-plugin/src/mobile-actions.mjs'

const source={pageId:'board',nodeId:'task',host:'fixture-laptop',orcaSessionId:'11111111-1111-8111-8111-111111111111'}
const row=(ordinal,text,role='user')=>({ordinal,kind:'message',role,text})
const chat=(entries,extra={})=>({orcaSessionId:source.orcaSessionId,state:'done',epoch:'first',updatedAt:100,entries,...extra})
const decode=text=>JSON.parse(text.slice(text.indexOf('\n')+1))
function fixture(t){
  const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'project-history-'))
  t.after(()=>fs.rmSync(dataDir,{recursive:true,force:true}))
  const open=()=>createProjectHistory({dataDir,secrets:['private-fixture']})
  const dir=path.join(dataDir,'project-history')
  const files=()=>fs.readdirSync(dir).map(name=>path.join(dir,name))
  return {open,dir,files,...open()}
}

async function phoneChat(archive){
  const node={id:source.nodeId,host:source.host,orcaSessionId:source.orcaSessionId,runtime:'direct',liveState:'offline'}
  const snap={pages:[{id:source.pageId,nodes:[node]}]}
  const input={pageId:source.pageId,nodeId:node.id,expectedSessionId:node.orcaSessionId}
  return mobileAction({name:'mindflow.readChat',input},source.pageId,async(name,args)=>{
    if (name==='mindflow.getSnapshot') return snap
    assert.equal(name,'mindflow.readChat')
    assert.deepEqual(args,input)
    return archive.read(source)
  },{sent:new Set()})
}

test('a sleeping owner is not needed for offline mobile reads or handoff after restart',async t=>{
  const {open,record,files,dir}=fixture(t)
  const entries=[row(1,'review the fixture'),row(3,'checked','assistant')]
  assert.equal(record(source,chat(entries,{state:'working'})),true)
  assert.equal(record(source,chat(entries)),false)
  assert.equal(fs.statSync(dir).mode & 0o777,0o700)
  assert.equal(files().length,1)
  assert.equal(fs.statSync(files()[0]).mode & 0o777,0o600)
  const archive=open()
  const offline=archive.read(source)
  assert.equal(offline.readOnly,true)
  assert.equal(offline.state,'offline')
  assert.equal(archive.record(source,offline),false)
  offline.entries[0].text='mutated'
  const view=await phoneChat(archive)
  assert.equal(view.state,'offline')
  assert.deepEqual(view.entries,entries)
  assert.deepEqual(decode(archive.handoff(source)),{source,entries,truncated:false})
  assert.deepEqual(archive.read(source).entries,entries)
})

test('page, node, Worker and session must all match; a rebound node keeps its original archive',t=>{
  const h=fixture(t)
  h.record(source,chat([row(1,'original')]))
  for (const key of Object.keys(source)){
    const other={...source,[key]:'replacement'}
    assert.equal(h.read(other),null)
    assert.throws(()=>h.handoff(other))
    assert.equal(h.record(other,chat([row(1,'replacement')],{orcaSessionId:other.orcaSessionId})),true)
    assert.equal(h.read(other).entries[0].text,'replacement')
  }
  for (const extra of [{orcaSessionId:'other'},{host:'other'},{workerId:'other'}])
    assert.equal(h.record(source,chat([row(1,'wrong')],extra)),false)
  for (const host of ['auto','local','../fixture','']) assert.throws(()=>h.read({...source,host}))
  assert.equal(h.read(source).entries[0].text,'original')
})

test('only visible messages reach disk, mobile history and the native handoff',t=>{
  const h=fixture(t)
  const marker='fixture-private-data'
  const hidden=[{hidden:true},{private:true},{kind:'reasoning'},{type:'reasoning'},{channel:'analysis'},
    {kind:'tool',args:marker},{kind:'tool-call'},{type:'tool'},{role:'system'},{answerQuestion:true},
    {subagentRow:true},{imageOperation:'view'},{reasoning:true},{toolCallId:'call'},{toolResult:marker},{tool_input:marker},{arguments:marker}]
  const unsafe=['Authorization: Bearer ','{"api_key":"','密码：','https://user:','-----BEGIN PRIVATE KEY-----\n',
    'tok\u200ben=','<think>','【本节点挂载的输入上下文】\n','private-fixture ']
  const entries=[
    row(1,'public\n\n【附件文件】\n- [附件 1: file] /'+marker),
    {...row(2,'answer','assistant'),images:[marker],metadata:{raw:marker}},
    ...hidden.map((extra,i)=>({...row(i+3,marker),...extra})),
    ...unsafe.map((prefix,i)=>row(30+i,prefix+marker+'@fixture.invalid'))
  ]
  h.record({...source,token:marker},chat(entries,{lastError:marker,commands:[marker],pendingQuestion:{text:marker}}))
  assert.deepEqual(h.read(source).entries,[row(1,'public'),row(2,'answer','assistant')])
  for (const text of [fs.readFileSync(h.files()[0],'utf8'),JSON.stringify(h.read(source)),h.handoff(source)])
    assert.ok(!text.includes(marker))
})

test('offline photo messages keep captions without copying image bytes or local paths into history',async t=>{
  const h=fixture(t)
  const images=['jpeg','png'].map((type,i)=>({
    name:'image-'+(i+1)+(i?'.png':'.jpg'),mimeType:'image/'+type,
    dataUrl:'data:image/'+type+';base64,'+Buffer.from('fixture-photo-'+i).toString('base64')
  }))
  const saved=images.map(({name})=>({name,path:'/fixture/photos/'+name}))
  const captions=[row(1,'请查看图片'),row(2,'比较两张图')]
  assert.equal(h.record(source,chat([
    {...captions[0],text:workerPrompt({id:'task',title:'demo',prompt:captions[0].text},false,'fixture background'),images},
    {...captions[1],text:formatPromptWithImages(captions[1].text,saved),images:saved}
  ])),true)
  const restored=h.open()
  const disk=fs.readFileSync(h.files()[0],'utf8')
  const mobile=await phoneChat(restored)
  const handoff=restored.handoff(source)
  assert.deepEqual(JSON.parse(disk).entries,captions)
  assert.deepEqual(restored.read(source).entries,captions)
  assert.deepEqual(decode(handoff).entries,captions)
  assert.deepEqual(mobile.entries.map(e=>e.text),captions.map(e=>e.text))
  for (const text of [disk,JSON.stringify(mobile),handoff]) {
    assert.doesNotMatch(text,/data:image|fixture\/photos|image-[12]\./)
    for (const image of images) assert.ok(!text.includes(image.dataUrl.split(',')[1]))
  }
})

test('overlapping pages merge in ordinal order; stale reads and foreign cursors cannot rewind history',t=>{
  const h=fixture(t)
  const rows=Array.from({length:135},(_,i)=>row(i+1,'turn '+(i+1)))
  h.record(source,chat(rows.slice(35),{cursor:{epoch:'first',before:36}}))
  h.record(source,chat([...rows.slice(0,35),row(36,'stale')],{updatedAt:50}))
  const latest=h.read(source)
  assert.deepEqual(latest.entries,rows.slice(35))
  assert.deepEqual(h.open().read(source,latest.cursor).entries,rows.slice(0,35))
  assert.equal(h.record(source,chat([row(1,'reset')],{epoch:'second',updatedAt:200})),true)
  assert.equal(h.record(source,chat(rows)),false)
  assert.throws(()=>h.read(source,latest.cursor))
  assert.deepEqual(h.read(source).entries,[row(1,'reset')])
})

test('UTF-8 handoff preserves the most recent user request and does not consume the full chat',t=>{
  const h=fixture(t)
  const big='进度🚀"\n'.repeat(18000)
  h.record(source,chat([row(1,'initial'),row(2,'continue'),row(3,big,'assistant')]))
  const text=h.handoff(source)
  assert.ok(Buffer.byteLength(text)<=handoffBudget)
  const context=decode(text)
  assert.equal(context.truncated,true)
  assert.deepEqual(context.entries[0],row(2,'continue'))
  assert.equal(context.entries.at(-1).role,'assistant')
  assert.equal(h.read(source).entries.at(-1).text,big.trim())
})

test('missing, private-only or damaged history cannot manufacture a handoff',t=>{
  const h=fixture(t)
  assert.equal(h.read(source),null)
  assert.equal(h.record(source,chat([{...row(1,'hidden'),private:true}])),false)
  assert.throws(()=>h.handoff(source))
  h.record(source,chat([row(1,'reply','assistant')]))
  assert.throws(()=>h.handoff(source))
  const [file]=h.files()
  fs.writeFileSync(file,'{')
  assert.throws(()=>h.read(source))
  assert.throws(()=>h.record(source,chat([row(1,'replace')])))
  assert.equal(fs.readFileSync(file,'utf8'),'{')
  fs.unlinkSync(file)
  fs.symlinkSync('missing',file)
  assert.throws(()=>h.read(source))
})

test('CLI snapshots without ordinals replace rather than duplicate turns; native ordinal zero is valid',t=>{
  const h=fixture(t)
  const cli=entries=>({orcaSessionId:source.orcaSessionId,entries})
  h.record(source,cli([{role:'user',text:'first'},{role:'assistant',text:'draft'}]))
  h.record(source,cli([{role:'user',text:'first'},{role:'assistant',text:'final'}]))
  assert.deepEqual(h.read(source).entries.map(e=>e.text),['first','final'])
  const native={...source,orcaSessionId:'codex-native:22222222-2222-4222-8222-222222222222'}
  const entries=[row(0,'task'),row(1,'reply','assistant')]
  h.record(native,chat(entries,{orcaSessionId:native.orcaSessionId,epoch:1,readOnly:true}))
  assert.deepEqual(h.open().read(native).entries,entries)
  assert.deepEqual(decode(h.handoff(native)).source,native)
})

test('large histories retain a bounded tail across repeated reads and reject a cursor from another source',t=>{
  const h=fixture(t)
  const rows=Array.from({length:2100},(_,i)=>row(i+1,'turn '+(i+1)))
  h.record(source,chat(rows))
  let page=h.read(source)
  assert.equal(page.truncated,true)
  const other={...source,host:'fixture-mini'}
  h.record(other,chat(rows.slice(0,2)))
  assert.throws(()=>h.read(other,page.cursor))
  let count=page.entries.length
  while (page.cursor){
    page=h.read(source,page.cursor)
    count+=page.entries.length
  }
  assert.equal(count,2000)
  assert.equal(page.entries[0].ordinal,101)
})

test('redacted replacements cannot leave a previously visible row on disk',t=>{
  const h=fixture(t)
  h.record(source,chat([row(1,'task'),row(2,'draft','assistant')]))
  h.record(source,chat([{...row(2,'draft','assistant'),private:true}],{updatedAt:150}))
  h.record(source,chat([row(2,'draft','assistant')],{updatedAt:125}))
  assert.deepEqual(h.open().read(source).entries,[row(1,'task')])
  assert.equal(decode(h.handoff(source)).truncated,true)
  assert.ok(!fs.readFileSync(h.files()[0],'utf8').includes('draft'))
})

const tool=(ordinal,name,state)=>({ordinal,kind:'tool',name,state})
test('offline readChat projects adjacent tool steps in batches separated by a message',async t=>{
  const h=fixture(t)
  const start=row(1,'inspect the fixture'),middle=row(4,'checked','assistant')
  const marker='sensitive-fixture'
  h.record(source,chat([start,
    {...tool(2,'read_file','succeeded'),text:marker,args:marker,output:marker,toolCallId:marker},
    {ordinal:3,kind:'tool-call',role:'assistant',name:'shell',state:'error',arguments:{command:marker},result:marker},
    middle,
    {ordinal:5,type:'tool',name:'write',state:'inProgress',rawInput:marker,rawOutput:marker},
    {...tool(6,'execute '+marker,marker),title:marker,details:marker},
    {...tool(7,'search','pending'),private:true},
    {...tool(8,'commandExecution','done'),channel:'analysis'},
    {...tool(9,'fileChange','done'),reasoning:marker},
    {...tool(10,'shell','done'),type:'reasoning'}
  ]))
  const restored=h.open()
  const expected=[start,tool(2,'read_file','completed'),tool(3,'shell','failed'),middle,
    tool(5,'write','running'),tool(6,'tool','unknown')]
  const disk=fs.readFileSync(h.files()[0],'utf8')
  assert.deepEqual(JSON.parse(disk).entries,expected)
  assert.deepEqual(restored.read(source).entries,expected)
  const view=await phoneChat(restored)
  assert.equal(view.state,'offline')
  assert.deepEqual(view.entries.map(({ordinal,kind,role,text})=>[ordinal,kind,role,text]),[
    [1,'message','user',start.text],
    [2,'progress','assistant','读取文件 · 已完成'],
    [3,'progress','assistant','命令 · 失败'],
    [4,'message','assistant',middle.text],
    [5,'progress','assistant','写入文件 · 记录'],
    [6,'progress','assistant','工具 · 记录']
  ])
  const text=restored.handoff(source)
  assert.deepEqual(decode(text).entries,[start,middle])
  for (const value of [disk,JSON.stringify(view),text]) assert.ok(!value.includes(marker))
})

test('tools merge by ordinal, reject stale states and use only exact public names',t=>{
  const h=fixture(t)
  h.record(source,chat([tool(1,'mcp__mindflow_browser__browser_click','started'),
    tool(2,'mcp__context_dock__read_child_agent','blocked'),tool(3,'mcp__unknown__browser_click','cancelled')]))
  h.record(source,chat([tool(1,'browser_click','done')],{updatedAt:200}))
  h.record(source,chat([tool(1,'browser_click','running')],{updatedAt:150}))
  const archive=h.open()
  assert.deepEqual(archive.read(source).entries,[
    tool(1,'browser_click','completed'),tool(2,'read_child_agent','waiting'),tool(3,'tool','ended')
  ])
  assert.throws(()=>archive.handoff(source))
})

test('malformed stored tool data cannot become a display label or a handoff instruction',t=>{
  const h=fixture(t)
  h.record(source,chat([row(1,'task'),tool(2,'read','done')]))
  const [file]=h.files()
  const data=JSON.parse(fs.readFileSync(file))
  Object.assign(data.entries[1],{text:'untrusted',args:'untrusted',output:'untrusted'})
  fs.writeFileSync(file,JSON.stringify(data))
  assert.deepEqual(h.open().read(source).entries[1],tool(2,'read','completed'))
  assert.deepEqual(decode(h.handoff(source)).entries,[row(1,'task')])
  data.entries[1].name='untrusted'
  fs.writeFileSync(file,JSON.stringify(data))
  assert.throws(()=>h.read(source))
  assert.throws(()=>h.handoff(source))
})
