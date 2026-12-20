import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {execFileSync} from 'node:child_process'
import {directCatalog,refreshDirectCatalog} from '../mindflow-hub/direct-catalog.mjs'
import {launchDenied} from '../mindflow-hub/direct-catalog-guard.mjs'

function fixture(t) {
  const original=process.env
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'catalog-blocked-'))
  process.env={HOME:dir,PATH:dir,TMPDIR:os.tmpdir(),NODE_TEST_CONTEXT:'child-v8',MINDFLOW_TEST_DIRECT_CATALOG:'1'}
  t.after(()=>{process.env=original;fs.rmSync(dir,{force:true,recursive:true})})
  const file=path.join(dir,'codex')
  fs.writeFileSync(file,'#!'+process.execPath+'\n'+String.raw`
const cmd=process.argv[2]
require('node:fs').appendFileSync(process.env.HOME+'/calls',cmd+'\n')
if (process.env.BLOCK===cmd) process.kill(process.pid,'SIGKILL')
if (process.env.FAIL===cmd) process.exit(1)
if (process.env.HANG===cmd) return setInterval(()=>{},1000)
if (cmd==='login') process.exit(0)
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
  const {id,method}=JSON.parse(line)
  if (id) console.log(JSON.stringify({id,result:method==='initialize'?{}:{data:[{id:'fake'}]}}))
})`,{mode:0o700})
  return {file,calls:()=>fs.readFileSync(path.join(dir,'calls'),'utf8').trim().split('\n')}
}

for (const stage of ['login','app-server']) test('external kill at '+stage+' blocks automatic and forced retries until replacement',async t=>{
  const {file,calls}=fixture(t)
  process.env.BLOCK=stage
  directCatalog()
  const results=await Promise.all(Array.from({length:8},()=>refreshDirectCatalog()))
  assert.ok(results.every(r=>r.directStatus.codex==='error' && !r.directModels.codex.length))
  delete process.env.BLOCK
  const expected=stage==='login'?['login']:['login','app-server']
  assert.deepEqual(calls(),expected)
  t.mock.method(Date,'now',()=>Number.MAX_SAFE_INTEGER)
  directCatalog()
  assert.equal((await refreshDirectCatalog()).directStatus.codex,'error')
  const url=new URL('../mindflow-hub/direct-catalog.mjs',import.meta.url)
  execFileSync(process.execPath,['--input-type=module','-e',
    "import {refreshDirectCatalog} from '"+url.href+"';await refreshDirectCatalog()"],{env:process.env,timeout:5000})
  assert.deepEqual(calls(),expected)
  fs.appendFileSync(file,'\n// updated')
  assert.equal(directCatalog().directStatus.codex,'unknown')
  assert.equal((await refreshDirectCatalog()).directStatus.codex,'ready')
  assert.deepEqual(calls(),[...expected,'login','app-server'])
})

test('ordinary app-server failure is retryable and a local timeout is not a denial',async t=>{
  const {calls}=fixture(t)
  assert.equal(launchDenied({signal:'SIGKILL',killed:true}),false)
  for (const code of ['EACCES','EPERM']) assert.equal(launchDenied({code}),true)
  process.env.FAIL='app-server'
  assert.equal((await refreshDirectCatalog()).directStatus.codex,'error')
  delete process.env.FAIL
  assert.equal((await refreshDirectCatalog()).directStatus.codex,'ready')
  assert.deepEqual(calls(),['login','app-server','login','app-server'])
})

test('login timeout preserves models and the next refresh can recover',async t=>{
  fixture(t)
  process.env.HANG='login'
  const result=await refreshDirectCatalog()
  assert.equal(result.directStatus.codex,'unknown')
  assert.equal(result.directModels.codex[0].id,'fake')
  delete process.env.HANG
  assert.equal((await refreshDirectCatalog()).directStatus.codex,'ready')
})
