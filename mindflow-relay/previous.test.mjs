import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {pathToFileURL} from 'node:url'
import {hubDevices} from './hub-device.mjs'

const read='mindflow.readChat'
const target={pageId:'board',nodeId:'task',expectedSessionId:'current'}
const previous=i=>({...target,cursor:{previous:i}})

async function fixture(t,probe=false) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'relay-previous-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  let devices=hubDevices
  const f={calls:[],start:1,link:i=>i?{previous:i-1}:null}
  if (probe) {
    // Exercise relay enforcement independently of the gateway's own checks.
    for (const file of ['hub-device.mjs','broker.mjs'])
      fs.copyFileSync(new URL(file,import.meta.url),path.join(dir,file))
    fs.mkdirSync(path.join(dir,'mobile'))
    const module=path.join(dir,'mobile/mobile-cloud.mjs')
    fs.writeFileSync(module,`
      export const reads=[]
      export async function cloudAction(share,body,call){
        for(const input of reads) await call(body.name,input)
        return {entries:[]}
      }`)
    devices=(await import(pathToFileURL(path.join(dir,'hub-device.mjs')))).hubDevices
    f.reads=(await import(pathToFileURL(module))).reads
  }
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    assert.equal(url,'http://127.0.0.1:12345/api/request')
    const {name,input}=JSON.parse(options.body)
    if (name==='mindflow.getSnapshot') return Response.json({ok:true,output:{pages:[{id:'board',
      nodes:[{id:'task',runtime:'direct',agent:'codex',orcaSessionId:'current'}]}]}})
    assert.equal(name,read)
    f.calls.push(input)
    const i=input.cursor?.previous
    const output=i===undefined?{orcaSessionId:'current',cursor:{previous:f.start},state:'done',
      entries:[{role:'user',text:'latest',ordinal:1}],...f.head}:
      {orcaSessionId:'current',source:{pageId:'board',nodeId:'task',orcaSessionId:'old-'+i},
        readOnly:true,offline:true,state:'offline',cursor:f.link(i),
        entries:[{role:'user',text:'older '+i,ordinal:1}],...f.patch?.(i)}
    return Response.json({ok:true,output})
  })
  const file=path.join(dir,'mapping.json')
  fs.writeFileSync(file,JSON.stringify({url:'http://127.0.0.1:12345',token:'fixture-hub',
    accounts:[{username:'test',pageId:'board'}]}),{mode:0o600})
  const relay=devices(file,{hasAccount:()=>true,verify:()=>({username:'test'})}).get('test')
  f.get=(input=target)=>relay.request({name:read,input},'fixture-phone',AbortSignal.timeout(3000))
  return f
}

test('mapped relay follows both previous threads in order and caps long history at eight archives',async t=>{
  const f=await fixture(t)
  const {output}=await f.get()
  assert.deepEqual(f.calls,[target,previous(1),previous(0)])
  assert.deepEqual(output.entries.map(e=>e.text),['older 0','older 1','latest'])
  assert.doesNotMatch(JSON.stringify(output),/cursor|previous|old-/)
  f.calls.length=0
  await assert.rejects(f.get(previous(1)),{statusCode:403})
  assert.equal(f.calls.length,0)
  f.start=12
  assert.equal((await f.get()).output.entries.length,9)
  assert.deepEqual(f.calls,[target,...Array.from({length:8},(_,i)=>previous(12-i))])
})

test('relay independently checks each archive response including the last one',async t=>{
  const f=await fixture(t,true)
  f.reads.push(target,previous(1),previous(0))
  for (const patch of [{orcaSessionId:'other'},{offline:false},{readOnly:1},{nodeId:'wrong'},{pageId:'wrong'},
    {source:{pageId:'other',nodeId:'task'}},{source:{pageId:'board',nodeId:'other'}}]) {
    f.calls.length=0
    f.patch=i=>i===0?patch:{}
    await assert.rejects(f.get(),{statusCode:403})
    assert.deepEqual(f.calls,f.reads)
  }
  f.head={orcaSessionId:'other'}
  f.calls.length=0
  await assert.rejects(f.get(),{statusCode:403})
  assert.deepEqual(f.calls,[target])
})

test('relay refuses unlinked, repeated, skipped, nested, cross-binding and ninth archive calls',async t=>{
  const f=await fixture(t,true)
  f.start=4
  f.reads.push(target,previous(4),target)
  await assert.rejects(f.get(),{statusCode:403})
  assert.deepEqual(f.calls,[target,previous(4)])
  for(const link of [null,{previous:4},{previous:2},{previous:-1},{previous:3,cursor:{before:2}}]){
    f.link=()=>link
    f.reads.splice(0,Infinity,target,previous(4),previous(link?.previous ?? 3))
    f.calls.length=0
    await assert.rejects(f.get(),{statusCode:403})
    assert.deepEqual(f.calls,[target,previous(4)])
  }
  for(const extra of [{pageId:'other'},{nodeId:'other'},{expectedSessionId:'other'},{cursor:{previous:4,before:1}}]){
    f.reads.splice(0,Infinity,target,{...previous(4),...extra})
    f.calls.length=0
    await assert.rejects(f.get(),{statusCode:403})
    assert.deepEqual(f.calls,[target])
  }
  f.start=8
  f.link=i=>({previous:i-1})
  f.reads.splice(0,Infinity,target,...Array.from({length:9},(_,i)=>previous(8-i)))
  f.calls.length=0
  await assert.rejects(f.get(),{statusCode:403})
  assert.deepEqual(f.calls,f.reads.slice(0,9))
})
