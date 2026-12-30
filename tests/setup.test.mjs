import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {pathToFileURL} from 'node:url'
import {execFileSync} from 'node:child_process'

async function sandbox(t) {
  const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'MindFlow 安装 ')))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  const home=path.join(dir,'home'),plugin=path.join(dir,'context-dock-plugin')
  for (const d of [home,path.join(dir,'scripts'),path.join(dir,'mindflow-hub'),path.join(plugin,'src')]) fs.mkdirSync(d,{recursive:true})
  for (const f of ['.gitignore','mindflow-hub/direct-codex-path.mjs','context-dock-plugin/src/client-git.mjs','scripts/setup.mjs','scripts/configure-mcp-path.mjs','scripts/orca-plugin.template.json','scripts/install-dashboard.sh']) {
    fs.copyFileSync(new URL('../'+f,import.meta.url),path.join(dir,f))
  }
  const script=path.join(plugin,'src/mcp-server.mjs')
  fs.writeFileSync(script,'')
  const manifest=path.join(plugin,'orca-plugin.json')
  const plist=path.join(home,'Library/LaunchAgents/local.context-dock.dashboard.plist')
  const {setup}=await import(pathToFileURL(path.join(dir,'scripts/setup.mjs')))
  const calls=[]
  const state={dashboard:path.join(plugin,'src/dashboard-server.mjs'),detail:process.execPath+' '+script,healthy:true}
  const reply=(stdout='',status=0)=>({stdout:typeof stdout==='string'?stdout:JSON.stringify(stdout),status,stderr:''})
  function spawn(cmd,args,opts) {
    calls.push([cmd,...args])
    const [op,sub]=args
    if (op==='--version') return reply('orca 1.4.309')
    if (op==='scripts/build-mindflow.mjs' || cmd==='python3') return reply()
    if (cmd==='launchctl' && op==='print') return state.active ? reply(state.dashboard+'\n pid = 123\n') : reply('',113)
    if (cmd==='plutil' && op==='-convert') return reply({Label:'local.context-dock.dashboard',ProgramArguments:[process.execPath,state.dashboard]})
    if (cmd==='plutil') return reply(state.dashboard)
    if (cmd==='lsof') return state.port?reply(state.port):reply('',1)
    if (cmd==='curl') return reply({ok:state.healthy,reloadTicket:state.ticket,service:'context-dock-local'})
    if (op==='plugin') {
      assert.ok(!args.includes('--approve'))
      if (sub==='list') return reply({ok:true,result:{plugins:!state.status?[]:[{
        pluginKey:'local.context-dock',isDev:true,status:state.status,mcpServers:[{name:'context_dock',detail:state.detail}]
      }]}})
      if (sub==='validate'||sub==='check') return reply({ok:true,result:{valid:true}})
      if (sub==='dev') {
        assert.deepEqual(args.slice(2),['load',plugin,'--environment','local','--json'])
        state.status='pending'
        return reply({ok:false,error:{code:'approval_required'}},3)
      }
    }
    if (op===script) {
      assert.deepEqual(opts.input.trim().split('\n').map(x=>JSON.parse(x).method),['initialize','tools/list'])
      return reply(state.badMcp?'':'{"id":1,"result":{"serverInfo":{"name":"context_dock"}}}\n{"id":2,"result":{"tools":[{"name":"get_active_context"}]}}')
    }
    if (cmd==='/bin/bash' || (cmd==='launchctl' && op==='bootstrap')) {
      if (cmd==='/bin/bash') {
        assert.deepEqual(args,['scripts/install-dashboard.sh','--if-absent'])
        fs.mkdirSync(path.dirname(plist),{recursive:true})
        fs.writeFileSync(plist,'original',{flag:'wx'})
      }
      state.active=true
      state.port='123'
      return reply()
    }
    assert.fail('Unexpected command '+cmd+' '+args)
  }
  return {dir,home,manifest,script,plist,calls,state,run:(...args)=>setup(args,{platform:'darwin',spawn,home})}
}

test('fresh checkout checks without writes, manual approval and repeat setup preserve the installation',async t=>{
  const {run,dir,home,manifest,script,state,calls}=await sandbox(t)
  assert.throws(()=>run('--approve'),{exitCode:2})
  assert.deepEqual(run('--check'),{ready:false})
  assert.throws(()=>run('--doctor'),/尚未就绪/)
  assert.equal(fs.existsSync(manifest),false)
  assert.deepEqual(fs.readdirSync(home),[])
  assert.throws(()=>run(),{exitCode:3})
  const raw=fs.readFileSync(manifest,'utf8')
  assert.deepEqual(JSON.parse(raw).contributes.mcpServers[0].args,[script])
  const git=(...args)=>execFileSync('git',args,{cwd:dir,env:{PATH:process.env.PATH,HOME:home,GIT_CONFIG_GLOBAL:'/dev/null'},encoding:'utf8'})
  git('init','-q')
  assert.equal(git('check-ignore','context-dock-plugin/orca-plugin.json').trim(),'context-dock-plugin/orca-plugin.json')
  assert.throws(()=>run(),{exitCode:3})
  assert.equal(state.active,undefined)
  state.status='idle'
  run()
  state.ticket='12345678-abcd-4000-8000-123456789abc'
  const marker=path.join(home,'Library/Caches','mindflow-reload-'+state.ticket)
  run('--doctor')
  run('--check')
  assert.equal(fs.existsSync(marker),false)
  run()
  assert.ok(fs.statSync(marker).isDirectory())
  run('--doctor')
  assert.deepEqual(run('--check'),{ready:true})
  assert.equal(calls.filter(c=>c[2]==='dev').length,1)
  assert.equal(calls.filter(c=>c[0]==='/bin/bash').length,1)
  assert.equal(fs.readFileSync(manifest,'utf8'),raw)
  fs.unlinkSync(manifest) // migration from the former tracked manifest
  run()
  assert.equal(fs.readFileSync(manifest,'utf8'),raw)
  assert.equal(calls.filter(c=>c[2]==='dev').length,1)
  state.badMcp=true
  assert.throws(()=>run('--doctor'),/MCP 握手失败/)
})

test('rejects other checkout, occupied port and customized manifest before loading or replacing anything',async t=>{
  const {run,manifest,state,calls}=await sandbox(t)
  state.status='idle'
  state.detail='/bin/node /other/src/mcp-server.mjs'
  assert.throws(()=>run(),/其他目录/)
  state.port='456'
  assert.throws(()=>run(),/18960/)
  assert.equal(fs.existsSync(manifest),false)
  fs.writeFileSync(manifest,'{}')
  assert.throws(()=>run(),/已定制/)
  assert.equal(fs.readFileSync(manifest,'utf8'),'{}')
  assert.ok(!calls.some(c=>c[2]==='dev'||c[0]==='/bin/bash'))
})

test('only restores matching unloaded Dashboard, never restarts a broken or foreign service',async t=>{
  const {run,plist,state,calls}=await sandbox(t)
  state.status='idle'
  run()
  state.active=false
  state.port=''
  assert.throws(()=>run('--doctor'),/尚未启动/)
  run()
  assert.equal(calls.filter(c=>c[1]==='bootstrap').length,1)
  state.healthy=false
  assert.throws(()=>run(),/健康检查失败/)
  state.dashboard='/other/dashboard-server.mjs'
  assert.throws(()=>run(),/其他目录/)
  assert.equal(fs.readFileSync(plist,'utf8'),'original')
  assert.ok(!calls.some(c=>c.includes('bootout')))
})

test('create-only dashboard installer uses the checkout path and refuses plist overwrite or bootout',async t=>{
  const {dir,home,plist}=await sandbox(t)
  const bin=path.join(dir,'bin')
  fs.mkdirSync(bin)
  fs.symlinkSync(process.execPath,path.join(bin,'node'))
  fs.writeFileSync(path.join(bin,'launchctl'),`#!/bin/bash
echo "$1" >> "$HOME/calls"
if [[ "$1" == print ]]; then exit 113; fi
[[ "$1" == bootstrap ]]
`,{mode:0o700})
  fs.writeFileSync(path.join(bin,'curl'),'#!/bin/bash\necho context-dock-local\n',{mode:0o700})
  const env={HOME:home,PATH:bin+':/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin'}
  const install=()=>execFileSync('/bin/bash',['scripts/install-dashboard.sh','--if-absent'],{cwd:dir,env,stdio:'pipe'})
  install()
  const initial=fs.readFileSync(plist,'utf8')
  assert.ok(initial.includes(path.join(dir,'context-dock-plugin/src/dashboard-server.mjs')))
  assert.throws(install,/FileExistsError/)
  assert.equal(fs.readFileSync(plist,'utf8'),initial)
  assert.equal(fs.readFileSync(path.join(home,'calls'),'utf8'),'print\nbootstrap\nprint\n')
})
