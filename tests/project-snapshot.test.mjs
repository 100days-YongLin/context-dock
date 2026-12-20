import test from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import {
  createProjectSnapshot as create,saveProjectSnapshot as save,
  loadProjectSnapshot as load,restoreProjectSnapshot as restore
} from '../mindflow-hub/project-snapshot.mjs'

async function fixture(t) {
  const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'mf-snapshot-')))
  t.after(()=>fs.rm(root,{recursive:true,force:true}))
  const workDir=path.join(root,'project')
  await fs.mkdir(workDir)
  const git=(...args)=>execFileSync('git',args,{cwd:workDir,env:{
    PATH:process.env.PATH,HOME:root,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null'
  }})
  git('init','-q','--template=')
  const write=async(name,body)=>{
    const file=path.join(workDir,name)
    await fs.mkdir(path.dirname(file),{recursive:true})
    await fs.writeFile(file,body)
    return file
  }
  await write('main.js','first')
  git('add','.')
  return {root,workDir,authorizedRoot:workDir,git,write,dir:path.join(root,'hub','page')}
}

test('Git index selects files but live edits, staged additions, deletion and binary data survive a round trip',async t=>{
  const f=await fixture(t)
  await f.write('gone','gone')
  f.git('add','.')
  f.git('-c','user.name=Fixture','-c','user.email=test@example.invalid','commit','-qm','base')
  await fs.unlink(path.join(f.workDir,'gone'))
  const data=Buffer.from([0,1,255,2])
  await f.write('目录/a b.bin',data)
  f.git('add','.')
  f.git('update-index','--chmod=+x','main.js')
  await f.write('main.js','changed')
  await f.write('untracked.txt','local')
  const snapshot=await create(f)
  assert.deepEqual(snapshot.files.map(x=>x.path),['main.js','目录/a b.bin'])
  const {dir}=f
  const info=await save({dir,snapshot})
  assert.deepEqual(info,{id:snapshot.id,fileCount:2,bytes:11})
  assert.deepEqual(await load({dir,id:info.id}),snapshot)
  const a=await restore({dir,snapshot})
  assert.deepEqual(await fs.readFile(path.join(a.workDir,'目录/a b.bin')),data)
  const main=path.join(a.workDir,'main.js')
  assert.equal(await fs.readFile(main,'utf8'),'changed')
  assert.equal((await fs.stat(main)).mode&0o777,0o700)
  assert.deepEqual(await create({workDir:a.workDir,authorizedRoot:a.workDir}),snapshot)
  await fs.writeFile(main,'do not overwrite')
  const b=await restore({dir,snapshot})
  assert.notEqual(a.workDir,b.workDir)
  assert.equal(await fs.readFile(main,'utf8'),'do not overwrite')
})

test('source requires exact authorization and rejects aliases, nested roots and missing repositories',async t=>{
  const f=await fixture(t)
  const alias=path.join(f.root,'alias')
  await fs.symlink(f.workDir,alias)
  for(const workDir of [alias,f.root,os.homedir(),'.','/']) {
    await assert.rejects(create({...f,workDir}))
    await assert.rejects(create({workDir,authorizedRoot:workDir}))
  }
  await assert.rejects(create({workDir:f.workDir}))
  await assert.rejects(create({...f,authorizedRoot:f.root}),e=>!e.message.includes(f.root))
})

test('private files, credential patterns, links, and tracked paths redirected outside stay local',async t=>{
  const f=await fixture(t)
  for(const p of ['.env.local','.ssh/config','ContextVault/info','bot-secrets.json.bak','key.pem',
    'private/note','mindflow-hub/data/a','credentials.json','nested/config','hard','redirected','blocked/a'])
    await f.write(p,p==='nested/config'?'API_KEY=fixture_only_987':'local')
  await f.write('settings.json',JSON.stringify({clientSecret:'fixture-value'}))
  await f.write('doc.md','Bearer '+'x'.repeat(30))
  await fs.symlink('main.js',path.join(f.workDir,'link'))
  f.git('add','-f','.')
  await fs.link(path.join(f.workDir,'hard'),path.join(f.root,'other'))
  await fs.rename(path.join(f.workDir,'blocked'),path.join(f.root,'outside'))
  await fs.symlink('../outside',path.join(f.workDir,'blocked'))
  await fs.unlink(path.join(f.workDir,'redirected'))
  await fs.symlink('../other',path.join(f.workDir,'redirected'))
  assert.deepEqual((await create(f)).files.map(x=>x.path),['main.js'])
})

test('Hub and Worker independently reject even rehashed unsafe manifests before writing',async t=>{
  const {dir}=await fixture(t)
  for(const names of [['..'],['../bad'],['/bad'],['a\\b'],['.git/config'],['.env'],['x','X'],['a','a/b'],['a/./b'],['bad\npath'],['private/a'],['a','a'],['password.json'],['a//b'],['config']]) {
    const files=names.map(name=>({path:name,executable:false,base64:name==='config'?Buffer.from('password=fixturepassword').toString('base64'):''}))
    const id=createHash('sha256').update(JSON.stringify({version:1,files})).digest('hex')
    const snapshot={version:1,files,id}
    await assert.rejects(save({dir,snapshot}))
    await assert.rejects(restore({dir,snapshot}))
  }
  await assert.rejects(fs.stat(dir),{code:'ENOENT'})
})

test('immutable store handles repeat writes, page separation, tampering and redirected directories',async t=>{
  const f=await fixture(t)
  const snapshot=await create(f)
  const {dir}=f,{id}=snapshot
  await Promise.all(Array.from({length:8},()=>save({dir,snapshot})))
  const file=path.join(dir,id+'.json')
  assert.equal((await fs.stat(file)).mode&0o777,0o600)
  await assert.rejects(load({dir:path.dirname(dir),id}))
  await assert.rejects(load({dir,id:'../bad'}))
  const alias=path.join(f.root,'alias')
  await fs.symlink(dir,alias)
  await assert.rejects(restore({dir:alias,snapshot}))
  await assert.rejects(save({dir:alias,snapshot}))
  snapshot.files[0].base64=''
  await fs.writeFile(file,JSON.stringify(snapshot))
  await assert.rejects(load({dir,id}))
  await assert.rejects(restore({dir,snapshot}))
  await assert.rejects(save({dir,snapshot:await create(f)}))
  assert.equal(await fs.readFile(file,'utf8'),JSON.stringify(snapshot))
})

test('oversized content fails closed without publishing a partial snapshot',async t=>{
  const f=await fixture(t)
  await fs.truncate(path.join(f.workDir,'main.js'),24*1024*1024)
  await assert.rejects(create(f),/快照/)
  await assert.rejects(fs.stat(f.dir),{code:'ENOENT'})
})

test('unresolved Git stages cannot be exported as normal project files',async t=>{
  const f=await fixture(t)
  const oid=f.git('rev-parse',':main.js').toString().trim()
  execFileSync('git',['update-index','--index-info'],{cwd:f.workDir,env:{PATH:process.env.PATH,HOME:f.root},
    input:'100644 '+oid+' 2\tconflict.js\n100644 '+oid+' 3\tconflict.js\n'})
  await assert.rejects(create(f),/快照/)
})
