import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {executable} from '../mindflow-hub/direct-catalog-cli.mjs'
import {resolveCodexBin} from '../mindflow-hub/direct-codex-path.mjs'

function fixture(t) {
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'codex path '))
  const env={HOME:home,PATH:path.join(home,'usr/local/bin'),MINDFLOW_TEST_CODEX:'1'}
  t.after(()=>{
    const ran=fs.existsSync(path.join(home,'ran'))
    fs.rmSync(home,{recursive:true,force:true})
    assert.equal(ran,false,'resolution must never launch a candidate')
  })
  function fake(name) {
    const file=path.join(home,name)
    fs.mkdirSync(path.dirname(file),{recursive:true})
    fs.writeFileSync(file,'#!/bin/sh\ntouch "'+home+'/ran"\nexit 99\n',{mode:0o700})
    return file
  }
  function install(prefix,version) {
    const dir=prefix+'/lib/node_modules/@openai/codex'
    const entry=fake(dir+'/bin/codex.js')
    const manifest=path.join(home,dir,'package.json')
    fs.writeFileSync(manifest,JSON.stringify({name:'@openai/codex',version,bin:{codex:'bin/codex.js'}}))
    const file=path.join(home,prefix,'bin/codex')
    fs.mkdirSync(path.dirname(file),{recursive:true})
    fs.symlinkSync(path.relative(path.dirname(file),entry),file)
    return {file,manifest}
  }
  return {home,env,install,fake}
}

test('newest official npm entry wins with mixed PATH and no execution',t=>{
  const {home,env,install}=fixture(t)
  const old=install('usr/local','0.117.0')
  const current=install('.npm-global','0.177.4')
  env.PATH+=':'+home+'/node/bin'
  assert.equal(resolveCodexBin(env),current.file)
  const saved=process.env
  try {
    process.env=env
    assert.equal(executable('codex'),current.file)
  } finally {process.env=saved}
  const next=install('node','0.1000.1')
  assert.equal(resolveCodexBin(env),next.file)
  fs.chmodSync(next.file,0o600)
  assert.equal(resolveCodexBin(env),current.file)
  fs.writeFileSync(current.manifest,'invalid')
  assert.equal(resolveCodexBin(env),old.file)
})

test('stable beats prerelease and equal versions keep PATH order',t=>{
  const {env,install}=fixture(t)
  const first=install('usr/local','1.0.0-alpha.9')
  const second=install('.npm-global','1.0.0-alpha.10')
  assert.equal(resolveCodexBin(env),second.file)
  const stable=JSON.stringify({name:'@openai/codex',version:'1.0.0',bin:'./bin/codex.js'})
  fs.writeFileSync(first.manifest,stable)
  assert.equal(resolveCodexBin(env),first.file)
  fs.writeFileSync(second.manifest,stable)
  assert.equal(resolveCodexBin(env),first.file)
})

test('custom PATH and explicit pins win, invalid pins fail closed',t=>{
  const {home,env,install,fake}=fixture(t)
  const old=install('usr/local','0.117.0')
  install('.npm-global','0.177.4')
  const wrapper=fake('custom/codex')
  env.PATH=':.:../:'+home+'/custom:'+env.PATH
  assert.equal(resolveCodexBin(env),wrapper)
  env.CODEX_BIN=old.file
  assert.equal(resolveCodexBin(env),old.file)
  env.CODEX_BIN='alternate'
  assert.equal(resolveCodexBin(env),undefined)
  const custom=fake('custom/alternate')
  assert.equal(resolveCodexBin(env),custom)
  env.CODEX_BIN='./codex'
  assert.equal(resolveCodexBin(env),undefined)
})

test('tests require explicit fixtures, including after env replacement, and reject symlink escapes',t=>{
  const {env,home,fake}=fixture(t)
  const file=fake('usr/local/bin/codex')
  const saved=process.env
  try {
    process.env={HOME:home,PATH:env.PATH,CODEX_BIN:file}
    assert.equal(resolveCodexBin(),undefined)
    delete process.env.CODEX_BIN
    assert.equal(resolveCodexBin(),undefined)
  } finally {process.env=saved}
  const outside=fixture(t).fake('outside')
  fs.unlinkSync(file)
  fs.symlinkSync(outside,file)
  assert.equal(resolveCodexBin(env),undefined)
  env.CODEX_BIN=outside
  assert.equal(resolveCodexBin(env),undefined)
})
