import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {nativeProjects,workerProjects} from '../mindflow-hub/worker-projects.mjs'
import {phoneImages,savePhoneImages} from '../mindflow-hub/direct-mobile-images.mjs'
import {readChatImageDataUrl} from '../mindflow-hub/images.mjs'
import {png} from './photo-fixture.mjs'

const sid='11111111-1111-8111-8111-111111111111'
const other='22222222-2222-8222-8222-222222222222'
const denied={notSent:true}

function fixture(t) {
  const home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'mf-project-image-')))
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}))
  t.mock.method(os,'homedir',()=>home)
  const cwd=path.join(home,'project')
  fs.mkdirSync(cwd,{mode:0o700})
  const scope=nativeProjects(workerProjects({demo:cwd}))
  const agent={agent:'codex',runtime:'direct',cwd,orcaSessionId:sid}
  const file=path.join(home,'.mindflow-mobile-images','a'.repeat(64)+'.png')
  const input={orcaSessionId:sid,path:file}
  const prepare=(payload,agents=[agent])=>scope.prepare('readImage',payload,()=>agents)
  return {home,cwd,scope,agent,input,prepare}
}

test('native readImage requires an unambiguous local direct Codex session and a current project grant',t=>{
  const {home,cwd,agent,input,prepare}=fixture(t)
  assert.doesNotThrow(()=>prepare(Object.freeze(input)))
  for (const agents of [[],[agent,agent],[{...agent,agent:'antigravity'}],[{...agent,runtime:'orca'}],
    [{...agent,cwd:home}],[{...agent,cwd:path.join(cwd,'subdir')}],[{...agent,orcaSessionId:other}]])
    assert.throws(()=>prepare(input,agents),denied)
  for (const id of [undefined,null,'',sid+' ',sid.replace('-8111','-4111'),[sid]]) {
    assert.throws(()=>prepare({...input,orcaSessionId:id},[{...agent,orcaSessionId:id}]),denied)
  }
  for (const payload of [null,{path:input.path,node:{orcaSessionId:sid}},
    {...input,node:{orcaSessionId:other}},{...input,workDir:cwd},{...input,allowedDirs:[home]}])
    assert.throws(()=>prepare(payload),denied)
  fs.renameSync(cwd,cwd+'-revoked')
  assert.throws(()=>prepare(input),denied)
})

test('native readImage rejects malformed jobs before lookup and never falls back to a second session scan',t=>{
  const {scope,input,agent,home}=fixture(t)
  let scans=0
  const agents=()=>++scans===1?[agent,{...agent,cwd:home}]:[agent]
  const prepare=job=>scope.prepare('readImage',job,agents)
  for (const job of [
    Object.assign(Object.create({orcaSessionId:sid}),{path:input.path,id:sid}),
    Object.assign(Object.create({path:input.path}),{orcaSessionId:sid,filePath:input.path}),
    {...input,path:input.path+'?preview'}, {...input,root:home}
  ]) assert.throws(()=>prepare(job),denied)
  assert.equal(scans,0)
  assert.throws(()=>prepare(input),denied)
  assert.equal(scans,1)
})

test('native readImage accepts only exact phone upload names under this home',t=>{
  const {home,cwd,input,prepare,scope,agent}=fixture(t)
  const dir=path.dirname(input.path),name=path.basename(input.path)
  assert.doesNotThrow(()=>prepare({...input,path:input.path.replace('.png','.jpg')}))
  for (const file of [null,{},name,dir,dir+'//'+name,dir+'/./'+name,dir+'/child/../'+name,
    dir+'/child/'+name,dir+'/../'+name,dir+'-copy/'+name,path.join(cwd,name),
    path.join(home,'.mindflow-direct-v1',sid,'attachments',name),
    path.join(home,'other','.mindflow-mobile-images',name),input.path.slice(0,-4)+'.jpeg',
    input.path.slice(0,-4)+'.webp',input.path+'\n',input.path+'\0',dir+'/'+name.toUpperCase(),
    dir+'/'+name.slice(1),dir+'/a'+name])
    assert.throws(()=>prepare({...input,path:file}),denied)
  assert.throws(()=>scope.prepare('readTaskFile',input,()=>[agent]),denied)
})

test('a canonical upload remains unreadable from a different authorized session',async t=>{
  const {home,agent,prepare}=fixture(t)
  const store=path.join(home,'.mindflow-direct-v1')
  fs.mkdirSync(store,{mode:0o700})
  const images=savePhoneImages(phoneImages([png]),'mobile:fixture')
  const agents=[agent,{...agent,orcaSessionId:other}]
  for (const id of [sid,other]) {
    const entries=id===sid?[{kind:'message',role:'user',images}]:[]
    const data={version:1,sid:id,agent:'codex',cwd:agent.cwd,entries}
    fs.writeFileSync(path.join(store,id+'.json'),JSON.stringify(data),{mode:0o600})
    const payload={orcaSessionId:id,path:images[0].path}
    prepare(payload,agents)
    const read=readChatImageDataUrl(payload.path,{orcaSessionId:id,dbPath:''})
    if (id===sid) assert.equal((await read).dataUrl,png.dataUrl)
    else await assert.rejects(read)
  }
})
