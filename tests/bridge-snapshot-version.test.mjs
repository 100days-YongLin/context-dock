import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {once} from 'node:events'
import {createHash} from 'node:crypto'
import {createStandaloneHub} from '../mindflow-hub/server.mjs'
import {callRemoteHubIfEnabled,bridgedFileDirectory} from '../context-dock-plugin/src/remote-hub-bridge.mjs'

const header='X-MindFlow-Snapshot'
const config={hubUrl:'https://fixture.invalid',enabled:true,workerId:'mac',token:'fixture'}
const snapshot=title=>({pages:[{id:'p',nodes:[{id:'n',title,host:'mac',workDir:'/sample/'+title}]}]})
const titleOf=out=>out.pages[0].nodes[0].title
function fixture(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'mf-version-'))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  const save=(cfg,vault=dir)=>fs.writeFileSync(path.join(vault,'remote-hub.json'),JSON.stringify(cfg))
  save(config)
  const read=(input={},vault=dir,action='getSnapshot')=>
    callRemoteHubIfEnabled(vault,'mindflow.'+action,input,{clientOnly:true})
  return {dir,save,read}
}
function full(title) {
  const text=JSON.stringify({ok:true,output:snapshot(title)})
  return new Response(text,{headers:{[header]:createHash('sha256').update(text).digest('hex')}})
}
const unchanged=version=>new Response(null,{status:204,headers:{[header]:version}})

test('authenticated Hub 204 returns independent objects, changes and denied reads always reach the Hub',async t=>{
  const {dir,save,read}=fixture(t)
  const file=path.join(dir,'hub-state.json')
  const write=name=>fs.writeFileSync(file,JSON.stringify({activePageId:'p',...snapshot(name)}))
  write('initial')
  const {server}=createStandaloneHub({dataDir:dir,authToken:config.token})
  const calls=[]
  server.on('request',(req,res)=>res.on('finish',()=>calls.push([req.headers[header.toLowerCase()],res.statusCode])))
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(()=>{server.closeAllConnections();server.close()})
  const cfg={...config,hubUrl:'http://127.0.0.1:'+server.address().port}
  save(cfg)
  const first=await read()
  first.pages[0].nodes[0].title='pollution'
  first.hubConfig.workerId='changed'
  const second=await read()
  assert.equal(titleOf(second),'initial')
  assert.equal(second.hubConfig.workerId,'mac')
  second.pages.length=0
  assert.equal(titleOf(await read()),'initial')
  write('updated')
  assert.equal(titleOf(await read()),'updated')
  assert.deepEqual(calls.map(c=>c[1]),[200,204,204,200])
  assert.equal(calls[0][0],'v1')
  assert.match(calls[1][0],/^[a-f0-9]{64}$/)
  save({...cfg,token:'denied'})
  await assert.rejects(read())
  assert.deepEqual(calls.at(-1),['v1',401])
  save(cfg)
  assert.equal(titleOf(await read()),'updated')
  assert.deepEqual(calls.at(-1),['v1',200])
})

test('only plain reads negotiate revisions, isolated by vault, worker, token and URL',async t=>{
  const {dir,save,read}=fixture(t)
  const other=fs.mkdtempSync(path.join(dir,'vault-'))
  save(config,other)
  const versions=[]
  t.mock.method(globalThis,'fetch',async(_,options)=>{
    versions.push(options.headers[header])
    return full('sample')
  })
  await read()
  await read({},other)
  for (const cfg of [config,{...config,workerId:'second'},{...config,workerId:'second',token:'next'},
      {...config,workerId:'second',token:'next',hubUrl:'https://other.invalid'}]) {
    save(cfg)
    await read()
  }
  assert.deepEqual(versions,Array(6).fill('v1'))
  for (const [action,input] of [['getSnapshot',{forceCatalog:true}],['getSnapshot',{refreshDirect:true}],
      ['getSnapshot',{host:'mac'}],['mutate',{op:'selectNode'}]]) {
    await read(input,dir,action)
    assert.equal(versions.at(-1),undefined)
    await read()
    assert.equal(versions.at(-1),'v1')
  }
})

test('an older response cannot replace a newer revision or its trusted file route',async t=>{
  const {dir,read}=fixture(t)
  let release
  const newest=full('new')
  const version=newest.headers.get(header)
  let count=0
  t.mock.method(globalThis,'fetch',async(_,options)=>{
    if (++count===1) return new Promise(resolve=>{release=resolve})
    if (count===2) return newest
    assert.equal(options.headers[header],version)
    return unchanged(version)
  })
  const old=read()
  assert.equal(titleOf(await read()),'new')
  release(full('old'))
  await old
  assert.equal(bridgedFileDirectory(dir,config,{pageId:'p',nodeId:'n'}),'/sample/new')
  assert.equal(titleOf(await read()),'new')
})

test('no replay after denial, mismatched or unsolicited 204, or legacy unversioned response',async t=>{
  const {dir,read}=fixture(t)
  const first=full('first')
  const version=first.headers.get(header)
  const replies=[first,new Response(null,{status:403}),unchanged(version),full('first'),
    unchanged('0'.repeat(64)),Response.json({ok:true,output:snapshot('legacy')}),Response.json({ok:true,output:snapshot('again')})]
  const seen=[]
  t.mock.method(globalThis,'fetch',async(_,options)=>{seen.push(options.headers[header]);return replies.shift()})
  await read()
  await assert.rejects(read(),/403/)
  await assert.rejects(read(),/版本/)
  await read()
  await assert.rejects(read(),/版本/)
  assert.equal(titleOf(await read()),'legacy')
  assert.equal(bridgedFileDirectory(dir,config,{pageId:'p',nodeId:'n'}),'/sample/legacy')
  assert.equal(titleOf(await read()),'again')
  assert.deepEqual(seen,['v1',version,'v1','v1',version,'v1','v1'])
})

test('local preview requires a recent matching connector, node and session owner',async()=>{
  const {runInNewContext}=await import('node:vm')
  const code=fs.readFileSync(new URL('../context-dock-plugin/src/remote-hub-bridge.mjs',import.meta.url),'utf8')
  const sid='12345678-1234-8abc-8abc-123456789012'
  const input={pageId:'p',nodeId:'n',expectedSessionId:sid,sessionHost:'mac'}
  let reads=0
  const ctx={activeConnector:{key:'current'},connectorKey:()=> 'current',liveBridgeStatus:{connected:true},
    isDirectSid:id=>id===sid,directHistory:async()=>{reads++;return {agent:'codex',orcaSessionId:sid,entries:[],pendingQuestion:{},cwd:'private'}}}
  const api=runInNewContext(code.slice(code.indexOf('let routes\n'),code.indexOf('// Native file operations'))+
    '\n;({rememberRoutes,localChatPreview,expire:()=>routes.at=0})',ctx)
  const bind=(host='mac',planId='')=>api.rememberRoutes('scope',{
    pages:[{id:'p',nodes:[{id:'n',runtime:'direct',agent:'codex',host:'mac',orcaSessionId:sid,planId}]}],
    orcaSessions:[{orcaSessionId:sid,host}]},'current')
  const read=patch=>api.localChatPreview({...input,...patch},config,'fixture')
  bind()
  const good=await read()
  assert.equal(good.preview,true)
  assert.equal('pendingQuestion' in good || 'cwd' in good,false)
  for(const patch of [{nodeId:'x'},{pageId:'x'},{sessionHost:'other'},{expectedSessionId:'other'},{cursor:{}}])
    assert.equal((await read(patch)).preview,false)
  api.expire()
  assert.equal((await read()).preview,false)
  bind('other')
  assert.equal((await read()).preview,false)
  bind('mac','plan')
  assert.equal((await read()).preview,false)
  bind()
  ctx.activeConnector.key='changed'
  assert.equal((await read()).preview,false)
  assert.equal(reads,1)
})
