import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {spawnSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'

// MINDFLOW_STARTUP_BENCH=1 node --test tests/macos-startup.test.mjs
test('Mac startup checks a cold Dashboard without loading the app or opening sockets', {
  skip: process.platform !== 'darwin'
}, () => {
  const home = mkdtempSync(join(tmpdir(), 'mindflow-startup-'))
  const env = {...process.env, HOME:home, CFFIXED_USER_HOME:home, CLANG_MODULE_CACHE_PATH:join(home,'cache')}
  const run = (command, args) => {
    const result = spawnSync(command,args,{env,cwd:home,encoding:'utf8',timeout:120000})
    assert.equal(result.status,0,result.error?.message || result.stderr)
    return result.stdout
  }
  try {
    const target = run('uname',['-m']).trim()+'-apple-macosx13.0'
    const executable = join(home,'Startup')
    const source = name => fileURLToPath(new URL(name,import.meta.url))
    run('xcrun',['swiftc','-target',target,source('../macos/MindFlow/Dashboard.swift'),
      source('./macos-startup.swift'),'-o',executable])
    const output = run(executable,[])
    if (output) console.log(output.trim())
  } finally {
    rmSync(home,{recursive:true,force:true})
  }
})
