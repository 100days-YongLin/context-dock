import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {once} from 'node:events'
import os from 'node:os'
import path from 'node:path'
import {fileURLToPath,pathToFileURL} from 'node:url'
import {execFileSync,spawn,spawnSync} from 'node:child_process'

const repo=fileURLToPath(new URL('../',import.meta.url))
function sandbox(t) {
  const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'MindFlow 测试 & ')))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  const home=path.join(dir,'home'),root=path.join(dir,'source'),bin=path.join(dir,'bin')
  for (const folder of [home,root,bin]) fs.mkdirSync(folder)
  const env={HOME:home,TMPDIR:dir,CFFIXED_USER_HOME:home,PATH:bin,ORCA_CLI_COMMAND:path.join(bin,'orca')}
  const copy=name=>fs.cpSync(path.join(repo,name),path.join(root,name),{recursive:true})
  const stub=(name,body)=>fs.writeFileSync(path.join(bin,name),'#!/bin/bash\nset -eu\n'+body+'\n',{mode:0o700})
  return {dir,home,root,bin,env,copy,stub,app:path.join(home,'Applications/MindFlow.app')}
}

test('console verifies the exact local app, keeps web-only installs working and fails closed',t=>{
  const {dir,app,root,bin,env,copy,stub}=sandbox(t)
  copy('open-console.sh')
  for (const tool of ['env','dirname']) fs.symlinkSync('/usr/bin/'+tool,path.join(bin,tool))
  // No real browser, application launcher, plugin, Node command or service.
  stub('node','echo "$@" >> "$HOME/events"; exit "${CHECK_CODE:-0}"')
  stub('open','echo "open $1" >> "$HOME/events"')
  stub('orca','echo "orca $@" >> "$HOME/events"')
  const events=path.join(env.HOME,'events')
  function run(args=[],status=0,code=0) {
    fs.writeFileSync(events,'')
    const r=spawnSync('/bin/bash',[path.join(root,'open-console.sh'),...args],
      {cwd:dir,env:{...env,CHECK_CODE:String(code)},encoding:'utf8'})
    assert.equal(r.status,status,r.stderr)
    return fs.readFileSync(events,'utf8').trim()
  }
  const web=run()
  assert.match(web,/^scripts\/setup.mjs --doctor\norca tab create .*127.0.0.1:18960/)
  fs.mkdirSync(app,{recursive:true})
  assert.equal(run(),web) // older web-only checkout
  copy('scripts/setup-macos.mjs')
  assert.equal(run(),'scripts/setup-macos.mjs --doctor\nopen '+app)
  assert.equal(run(['--web']),web)
  assert.equal(run([],3,3),'scripts/setup-macos.mjs --doctor')
  assert.equal(run([],1,1),'scripts/setup-macos.mjs --doctor')
  assert.equal(run(['--other'],2),'')
})

function nativeSkipReason(env,probe) {
  if (env.CI || env.GITHUB_ACTIONS) return false
  for (const args of [['--find','swiftc'],['--find','clang'],['--sdk','macosx','--show-sdk-path']]) {
    const result=probe(args)
    if (result.error || result.signal) throw result.error || Error('xcrun '+result.signal)
    if (result.status!==0 && !/unable to find|cannot be located|no developer tools|invalid active developer path|not found/i.test(result.stderr)) {
      throw Error(result.stderr || '无法检查 macOS 编译环境')
    }
    if (result.status!==0 || !fs.existsSync(result.stdout.trim())) return '缺少 macOS 编译工具或 SDK：'+args.join(' ')
  }
  return false
}

test('native packaging is mandatory in CI even when the toolchain is missing',()=>{
  const absent=()=>({status:1,stderr:'unable to find utility'})
  assert.match(nativeSkipReason({},absent),/swiftc/)
  assert.equal(nativeSkipReason({CI:'true'},absent),false)
  assert.equal(nativeSkipReason({GITHUB_ACTIONS:'true'},absent),false)
  assert.throws(()=>nativeSkipReason({},()=>({signal:'SIGTRAP'})),/SIGTRAP/)
  assert.throws(()=>nativeSkipReason({},()=>({status:1,stderr:'license error'})),/license error/)
})

test('macOS CLI builds the real Swift window, signs locally and updates only its own bundle',
  {skip:process.platform!=='darwin',timeout:240000},async t=>{
  const skip=nativeSkipReason(process.env,args=>spawnSync('/usr/bin/xcrun',args,{encoding:'utf8',timeout:15000}))
  if (skip) return t.skip(skip)
  const {home,root,dir,env,copy,app}=sandbox(t)
  for (const name of ['macos/MindFlow','mindflow-hub/direct-codex-path.mjs','scripts/setup-macos.mjs','scripts/setup.mjs','scripts/configure-mcp-path.mjs',
    'scripts/orca-plugin.template.json','context-dock-plugin/src/client-git.mjs']) copy(name)
  const entry=path.join(root,'scripts/setup-macos.mjs')
  const output=execFileSync('/usr/bin/mktemp',['-d'],{env,encoding:'utf8'}).trim()
  t.after(()=>fs.rmSync(output,{recursive:true,force:true}))
  env.PATH='/usr/bin:/bin:/usr/sbin:/sbin'
  const cli=(...args)=>execFileSync(process.execPath,[entry,...args],{cwd:root,env,encoding:'utf8',timeout:180000})
  const {setupMacOS}=await import(pathToFileURL(entry))
  const calls=[]
  let ready=true,failure
  const web=args=>{
    calls.push(args[0] || 'install')
    if (failure===calls.at(-1)) throw Object.assign(Error('模拟审批'),{exitCode:3})
    return {ready}
  }
  const run=(...args)=>setupMacOS(args,{home,web})
  assert.throws(()=>run('--approve'),{exitCode:2})
  assert.throws(()=>run('--build-only'),{exitCode:2})
  assert.throws(()=>run('--build-only',home),/临时目录/)
  assert.throws(()=>run('--build-only',home,'--doctor'),{exitCode:2})
  run('--check')
  assert.deepEqual(calls.splice(0),['--check'])
  const flags=[]
  const independent=args=>setupMacOS(args,{home,web:opts=>{flags.push(opts);return {ready:true}}})
  independent(['--standalone','--check'])
  assert.throws(()=>independent(['--doctor','--standalone']),/未安装/)
  assert.deepEqual(flags.splice(0),[['--check','--standalone'],['--doctor','--standalone']])
  assert.equal(fs.existsSync(app),false)
  assert.throws(()=>run('--doctor'),/未安装/)
  calls.length=0
  // Invalid Swift makes a premature compile fail before our approval/doctor sentinel.
  const early=path.join(root,'macos/MindFlow/Early.swift')
  fs.writeFileSync(early,'#error("must wait for setup")')
  ready=false
  for (failure of ['install','--doctor']) {
    assert.throws(()=>run(),{exitCode:3})
    assert.deepEqual(calls.splice(0),failure==='install'?['--check','install']:['--check','install','--doctor'])
    assert.equal(fs.existsSync(app),false)
  }
  failure=null
  ready=true
  fs.unlinkSync(early)
  assert.match(cli('--build-only',output),/已就绪/)
  const built=path.join(output,'MindFlow.app')
  const inode=fs.statSync(built).ino
  assert.match(cli('--build-only',output),/当前版本/)
  assert.equal(fs.statSync(built).ino,inode)
  assert.equal(fs.existsSync(path.join(root,'context-dock-plugin/orca-plugin.json')),false)
  assert.equal(fs.existsSync(app),false)
  const plist=path.join(built,'Contents/Info.plist')
  const info=JSON.parse(execFileSync('/usr/bin/plutil',['-convert','json','-o','-',plist]))
  assert.equal(info.MindFlowSourceRoot,root)
  assert.equal(Object.hasOwn(info,'MindFlowNodePath'),false)
  assert.equal(info.CFBundleIdentifier,'local.context-dock.mindflow')
  assert.equal(info.CFBundleExecutable,'MindFlow')
  assert.equal(info.LSMinimumSystemVersion,'13.0')
  assert.deepEqual(info.NSAppTransportSecurity,{NSAllowsLocalNetworking:true})
  const signature=spawnSync('/usr/bin/codesign',['-dv',built],{encoding:'utf8'})
  assert.equal(signature.status,0)
  assert.match(signature.stderr,/Signature=adhoc/)
  assert.deepEqual(fs.readFileSync(path.join(built,'Contents/Resources/AppIcon.icns')),fs.readFileSync(path.join(root,'macos/MindFlow/AppIcon.icns')))
  fs.mkdirSync(path.dirname(app),{recursive:true})
  fs.symlinkSync(built,app)
  assert.throws(()=>run(),/保留原文件/)
  fs.unlinkSync(app)
  fs.writeFileSync(app,'unrelated')
  assert.throws(()=>run(),/保留原文件/)
  assert.equal(fs.readFileSync(app,'utf8'),'unrelated')
  fs.unlinkSync(app)
  fs.renameSync(built,app)
  independent(['--standalone'])
  assert.deepEqual(flags,[['--check','--standalone'],['--doctor','--standalone']])
  run()
  assert.deepEqual(calls.splice(0),['--check','--doctor'])
  assert.equal(fs.statSync(app).ino,inode)
  ready=false
  failure='install'
  assert.throws(()=>run(),{exitCode:3})
  assert.deepEqual(calls.splice(0),['--check','install'])
  assert.equal(fs.statSync(app).ino,inode)
  failure=null
  run()
  assert.deepEqual(calls.splice(0),['--check','install','--doctor'])
  ready=true
  const other=path.join(dir,'other')
  fs.cpSync(root,other,{recursive:true})
  const foreign=await import(pathToFileURL(path.join(other,'scripts/setup-macos.mjs')))
  assert.throws(()=>foreign.setupMacOS([],{home,web}),/保留原文件/)
  assert.deepEqual(calls,[])
  const swift=path.join(root,'macos/MindFlow/Extra.swift')
  fs.writeFileSync(swift,'// new version\n')
  assert.throws(()=>run('--doctor'),/需要更新/)
  // Run only a temporary copy of sleep, never the actual GUI executable.
  const spare=path.join(dir,'original.app')
  fs.renameSync(app,spare)
  fs.cpSync(spare,app,{recursive:true})
  const binary=path.join(app,'Contents/MacOS/MindFlow')
  fs.copyFileSync('/bin/sleep',binary)
  execFileSync('/usr/bin/codesign',['--force','--sign','-',app],{env,stdio:'pipe'})
  const sleeper=spawn(binary,['60'],{env,stdio:'ignore'})
  await once(sleeper,'spawn')
  try {
    assert.throws(()=>run(),/先退出/)
    assert.equal(sleeper.exitCode,null)
  } finally {
    const done=once(sleeper,'exit')
    sleeper.kill()
    await done
  }
  fs.rmSync(app,{recursive:true})
  fs.renameSync(spare,app)
  const lock=path.join(home,'Applications/.mindflow-install.lock')
  fs.mkdirSync(lock)
  assert.throws(()=>run(),/正在安装/)
  assert.equal(fs.statSync(app).ino,inode)
  fs.rmdirSync(lock)
  run()
  assert.notEqual(fs.statSync(app).ino,inode)
  assert.equal(fs.existsSync(lock),false)
  run('--doctor')
  fs.appendFileSync(path.join(app,'Contents/MacOS/MindFlow'),'damage')
  assert.throws(()=>run(),/签名/)
})

test('one-click installation runs from the clone and opens only after standalone verification',t=>{
  const {home,root,bin,env,copy,stub,app}=sandbox(t)
  copy('Install.command')
  fs.symlinkSync('/usr/bin/dirname',path.join(bin,'dirname'))
  stub('node','echo "$PWD $@" >> "$HOME/log"; if [[ "$*" == *--doctor ]]; then exit "$CODE"; fi')
  stub('open','echo "open $1" >> "$HOME/log"')
  const run=CODE=>spawnSync('/bin/bash',[path.join(root,'Install.command')],{cwd:home,env:{...env,CODE}})
  assert.equal(run('0').status,1)
  fs.mkdirSync(path.join(root,'.git'))
  assert.equal(run('3').status,3)
  const log=path.join(home,'log')
  const calls=root+' scripts/setup-macos.mjs --standalone\n'+root+' scripts/setup-macos.mjs --standalone --doctor\n'
  assert.equal(fs.readFileSync(log,'utf8'),calls)
  assert.equal(run('0').status,0)
  assert.equal(fs.readFileSync(log,'utf8'),calls+calls+'open '+app+'\n')
})
