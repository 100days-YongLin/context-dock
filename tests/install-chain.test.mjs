import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync,spawnSync,spawn} from 'node:child_process'
import {once} from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {fileURLToPath} from 'node:url'

const source=fileURLToPath(new URL('../',import.meta.url))
const service='local.context-dock.dashboard'

function sandbox(t) {
  const home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'首次 安装-')))
  // Allow transient directory entries to settle, but surface persistent failures.
  t.after(()=>fs.promises.rm(home,{recursive:true,force:true,maxRetries:5,retryDelay:50}))
  const dir=path.join(home,'Applications/context-dock')
  const bin=path.join(home,'bin')
  const plugin=path.join(dir,'context-dock-plugin')
  const manifest=path.join(plugin,'orca-plugin.json')
  const plist=path.join(home,'Library/LaunchAgents',service+'.plist')
  const env={HOME:home,TMPDIR:home,PATH:bin,NODE:process.execPath,ORCA_CLI_COMMAND:path.join(bin,'orca'),
    ORCA_USER_DATA_PATH:path.join(home,'orca-data'),CONTEXT_DOCK_DISABLE_ORCA_DB:'1',
    GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_TERMINAL_PROMPT:'0'}
  fs.mkdirSync(bin)
  fs.mkdirSync(path.join(dir,'mindflow-hub/public'),{recursive:true})
  fs.mkdirSync(path.join(plugin,'src'),{recursive:true})
  // Only copy source code. Never copy a manifest, vault, mount config or Hub state.
  fs.mkdirSync(path.join(dir,'scripts'))
  for (const name of ['.gitignore','open-console.sh','mindflow-ui','scripts/setup.mjs','scripts/install-dashboard.sh',
      'scripts/configure-mcp-path.mjs','scripts/orca-plugin.template.json','scripts/build-mindflow.mjs']) {
    fs.cpSync(path.join(source,name),path.join(dir,name),{recursive:true})
  }
  for (const sub of ['mindflow-hub','context-dock-plugin/src']) {
    for (const name of fs.readdirSync(path.join(source,sub)).filter(f=>f.endsWith('.mjs'))) {
      fs.copyFileSync(path.join(source,sub,name),path.join(dir,sub,name))
    }
  }
  // Even install-dashboard.sh sees only these binaries and the fakes below.
  for (const name of ['git','python3','id','env','dirname','mkdir','grep','bash']) {
    const exe=process.env.PATH.split(path.delimiter).map(d=>path.join(d,name)).find(f=>fs.existsSync(f))
    fs.symlinkSync(exe,path.join(bin,name))
  }
  const shell=(name,body)=>fs.writeFileSync(path.join(bin,name),'#!/bin/bash\nset -eu\n'+body+'\n',{mode:0o700})
  shell('node',`exec "$NODE" "$HOME/run-setup.mjs" "$@"`)
  // Invoke the actual setup logic on non-Mac hosts too. Strip its Node PATH
  // prefix before invoking any external command, including the shell installer.
  fs.writeFileSync(path.join(home,'run-setup.mjs'),`
    import {spawnSync} from 'node:child_process'
    import {pathToFileURL} from 'node:url'
    const {setup}=await import(pathToFileURL(process.argv[2]))
    function spawn(cmd,args,opts) {
      if (cmd===process.env.FAULT) return {status:null,error:Error('missing')}
      return spawnSync(cmd,args,{...opts,env:{...opts.env,PATH:args[0]==='--input-type=module'?opts.env.PATH:process.env.PATH}})
    }
    try {setup(process.argv.slice(3),{platform:'darwin',spawn})}
    catch(e) {console.error(e.message);process.exitCode=e.exitCode || 1}
  `)
  shell('launchctl',`
case "$1" in
 print)
   [[ "$FAULT" != gui ]] || exit 125
   [[ -f "$HOME/active" ]] || exit 113
   if [[ "$FAULT" == other-job ]]; then echo "/other/dashboard-server.mjs"
   else echo "$PWD/context-dock-plugin/src/dashboard-server.mjs"; fi
   echo ' pid = 123' ;;
 bootstrap)
   echo bootstrap >> "$HOME/actions"
   if [[ "$FAULT" == fresh ]]; then
     mkdir "$PWD/ContextVault"
     echo '{}' > "$PWD/ContextVault/vault.json"
   fi
   : > "$HOME/active" ;;
 *) echo unexpected-launchctl >> "$HOME/actions"; exit 1 ;;
esac`)
  shell('plutil',`[[ "$1" == -help ]] || python3 -c 'import json,plistlib,sys;print(json.dumps(plistlib.load(open(sys.argv[1],"rb"))))' "$5"`)
  shell('lsof',`if [[ "$FAULT" == port ]]; then echo 567; elif [[ -f "$HOME/active" ]]; then echo 123; else exit 1; fi`)
  shell('curl',`[[ "$2" != --version ]] || exit 0
if [[ "$FAULT" == health ]]; then echo '{"ok":false,"service":"context-dock-local"}'
else echo '{"ok":true,"service":"context-dock-local"}'; fi`)
  shell('open','echo browser >> "$HOME/actions"')
  shell('orca',`
case "$1 \${2:-}" in
 '--version ') echo 'orca 1.4.309' ;;
 'plugin list')
   if [[ ! -f "$HOME/pending" && "$FAULT" != foreign ]]; then
     echo '{"ok":true,"result":{"plugins":[]}}'
   else
     status=pending
     if [[ -f "$HOME/approved" ]]; then status=idle; fi
     detail="$NODE $PWD/context-dock-plugin/src/mcp-server.mjs"
     if [[ "$FAULT" == foreign ]]; then detail="/other/node /other/src/mcp-server.mjs"; fi
     if [[ "$FAULT" == unknown ]]; then detail=""; fi
     printf '{"ok":true,"result":{"plugins":[{"pluginKey":"local.context-dock","isDev":true,"status":"%s","mcpServers":[{"name":"context_dock","detail":"%s"}]}]}}\\n' "$status" "$detail"
   fi ;;
 'plugin validate'|'plugin check') echo '{"ok":true,"result":{"valid":true}}' ;;
 'plugin dev')
   [[ "$3" == load && "$4" == "$PWD/context-dock-plugin" && "$#" == 7 ]]
   echo load >> "$HOME/actions"
   : > "$HOME/pending"
   echo '{"ok":false,"error":{"code":"approval_required"}}'; exit 3 ;;
 'tab create')
   [[ "$6" == http://127.0.0.1:18960 ]]
   [[ "$FAULT" != no-tab ]] || exit 1
   echo tab >> "$HOME/actions" ;;
 'worktree set') echo '{}' ;;
 *) echo '{}' ;;
esac`)
  const exec=(cmd,args)=>execFileSync(cmd,args,{cwd:dir,env,encoding:'utf8',timeout:20000}).trim()
  const git=(...args)=>exec('git',args)
  exec(process.execPath,['scripts/build-mindflow.mjs'])
  git('init','-q','-b','main')
  git('add','.')
  // A throwaway checkout must not start background maintenance after commit.
  git('-c','maintenance.auto=false','-c','user.name=Fixture','-c','user.email=test@localhost','commit','-qm','fixture')
  git('remote','add','origin','https://github.com/100days-YongLin/context-dock.git')
  git('update-ref','refs/remotes/origin/main','HEAD')
  function run(action,status=0,fault='') {
    const open=action==='open'
    const args=open?['open-console.sh']:['scripts/setup.mjs',...(Array.isArray(action)?action:action?[action]:[])]
    if (open) args[0]=path.join(dir,'open-console.sh')
    const r=spawnSync(open?'/bin/bash':process.execPath,open?args:[path.join(home,'run-setup.mjs'),...args],{cwd:open?home:dir,env:{...env,FAULT:fault},timeout:30000,encoding:'utf8'})
    assert.equal(r.status,status,r.stderr || r.error?.message || action)
    return r.stdout+r.stderr
  }
  const actions=()=>fs.existsSync(path.join(home,'actions'))?fs.readFileSync(path.join(home,'actions'),'utf8').trim().split('\n'):[]
  return {home,dir,env,run,git,actions,manifest,plist}
}

test('first installation stops for approval, resumes once and opens only the verified Dashboard',t=>{
  const {dir,env,home,run,git,actions,manifest,plist}=sandbox(t)
  assert.match(run('--check'),/预检通过/)
  assert.equal(git('branch','--show-current'),'main')
  assert.equal(fs.existsSync(manifest),false)
  assert.deepEqual(actions(),[])
  assert.match(run('',3),/手动批准/)
  assert.equal(git('branch','--show-current'),'personal')
  const raw=fs.readFileSync(manifest,'utf8')
  run('--doctor',3)
  run('open',3)
  run('',3)
  assert.deepEqual(actions(),['load'])
  assert.equal(fs.existsSync(plist),false)
  fs.writeFileSync(path.join(home,'approved'),'fixture')
  run('')
  const original=fs.readFileSync(plist)
  run('')
  assert.match(run('--doctor'),/MCP 握手/)
  assert.match(run('open'),/MindFlow 画布已打开/)
  run('open',0,'no-tab')
  for (const fault of ['port','health','foreign','gui','other-job']) run('open',1,fault)
  fs.writeFileSync(plist,original.toString().replace('dashboard-server.mjs','other-server.mjs'))
  assert.match(run('open',1),/Dashboard/)
  fs.writeFileSync(plist,original)
  fs.unlinkSync(path.join(home,'active'))
  run('open',1)
  assert.deepEqual(actions(),['load','bootstrap','tab','browser'])
  run('')
  assert.deepEqual(actions(),['load','bootstrap','tab','browser','bootstrap'])
  assert.deepEqual(fs.readFileSync(plist),original)
  assert.equal(fs.readFileSync(manifest,'utf8'),raw)

  const {command,args}=JSON.parse(raw).contributes.mcpServers[0]
  const cwd=path.join(home,'示例 项目')
  fs.mkdirSync(cwd)
  fs.writeFileSync(path.join(cwd,'demo.txt'),'example')
  const rpc=(method,params)=>JSON.parse(execFileSync(command,args,{cwd,env:{...env,FAULT:'',CONTEXT_DOCK_TAB_ID:'structured-agent-session-demo'},
    input:JSON.stringify({jsonrpc:'2.0',id:1,method,params})+'\n',encoding:'utf8',timeout:15000})).result
  assert.equal(rpc('initialize',{protocolVersion:'2024-11-05'}).serverInfo.name,'context_dock')
  const tools=rpc('tools/list',{}).tools
  for (const name of ['get_active_context','record_task_output']) assert.ok(tools.some(x=>x.name===name))
  const call=(name,data={})=>rpc('tools/call',{name,arguments:{cwd,...data}}).content[0].text
  assert.match(call('get_active_context'),/0 项 Markdown/)
  assert.match(call('record_task_output',{title:'示例',summary:'首轮完成',files:['demo.txt']}),/已归档/)
  const outputs=path.join(dir,'ContextVault/sessions/structured-agent-session-demo/outputs')
  const folders=fs.readdirSync(outputs)
  assert.equal(folders.length,1)
  const archived=name=>fs.readFileSync(path.join(outputs,folders[0],name),'utf8')
  assert.ok(archived('brief.md'))
  assert.match(archived('result.md'),/首轮完成/)
  assert.equal(JSON.parse(archived('run.json')).files[0].path,path.join(cwd,'demo.txt'))
  assert.equal(git('status','--porcelain'),'')
})

test('preflight rejects missing prerequisites and conflicts before changing the checkout',t=>{
  const {home,run,git,manifest,plist,actions}=sandbox(t)
  for (const fault of ['git','curl','python3','plutil','lsof','gui','port','foreign']) run('--check',1,fault)
  fs.writeFileSync(path.join(home,'pending'),'fixture')
  assert.match(run('',3,'unknown'),/未提供 MCP 路径/)
  assert.equal(git('branch','--show-current'),'main')
  assert.equal(fs.existsSync(manifest),false)
  assert.equal(fs.existsSync(plist),false)
  assert.deepEqual(actions(),[])
})

test('standalone preserves mounted data, remote mode, old history and the original launch job',t=>{
  const {home,dir,env,run,git,actions,manifest,plist}=sandbox(t)
  fs.unlinkSync(env.ORCA_CLI_COMMAND)
  fs.unlinkSync(path.join(env.PATH,'node'))
  fs.symlinkSync(process.execPath,path.join(env.PATH,'node'))
  fs.writeFileSync(path.join(env.PATH,'agy'),'#!/bin/bash\nexit 1\n',{mode:0o700})
  const mount=path.join(dir,'.contextdock-mount.json')
  const vault=path.join(home,'外部 Vault')
  const history=path.join(env.ORCA_USER_DATA_PATH,'agent-session-domain.db')
  const standalone=(args=[],code=0,fault)=>run(['--standalone',...args],code,fault)
  assert.match(standalone(['--check']),/Antigravity 可用/)
  assert.equal(fs.existsSync(path.join(dir,'ContextVault')),false)
  assert.equal(fs.existsSync(plist),false)
  fs.writeFileSync(mount,'{')
  assert.match(standalone([],1),/mount/)
  fs.writeFileSync(mount,JSON.stringify({vaultDir:vault}))
  assert.match(standalone([],1),/vault.json/)
  assert.equal(fs.existsSync(vault),false)
  assert.deepEqual(actions(),[])
  fs.mkdirSync(vault)
  fs.mkdirSync(env.ORCA_USER_DATA_PATH)
  fs.writeFileSync(history,'old')
  fs.writeFileSync(manifest,'original')
  const data=path.join(vault,'vault.json'),remote=path.join(vault,'remote-hub.json')
  fs.writeFileSync(data,JSON.stringify({workspaceNodeMap:{demo:'/original'}}))
  fs.writeFileSync(remote,JSON.stringify({enabled:true,hubUrl:'https://example.invalid',token:'fixture-only'}))
  const saved=[mount,history,manifest,data,remote].map(file=>[file,fs.readFileSync(file)])
  assert.doesNotMatch(standalone(),/fixture-only/)
  const job=fs.readFileSync(plist,'utf8')
  assert.ok(job.includes(env.PATH))
  assert.doesNotMatch(job,/ORCA_CLI_COMMAND|fixture-only/)
  standalone()
  standalone(['--doctor'])
  assert.match(run('--doctor'),/独立模式/) // uninstalled Orca left a stale manifest
  assert.match(run('open'),/画布已打开/)
  if (process.platform==='darwin') {
    // Existing launchd PATH predates standalone and lacks ~/.local/bin.
    const local=path.join(home,'.local/bin')
    fs.mkdirSync(local,{recursive:true})
    fs.renameSync(path.join(env.PATH,'agy'),path.join(local,'agy'))
    assert.match(standalone(['--doctor']),/Antigravity 可用/)
  }
  for (const fault of ['health','other-job','port']) standalone(['--doctor'],1,fault)
  fs.unlinkSync(path.join(home,'active'))
  standalone()
  assert.deepEqual(actions(),['bootstrap','browser','bootstrap'])
  assert.equal(fs.readFileSync(plist,'utf8'),job)
  assert.equal(git('branch','--show-current'),'main')
  assert.equal(fs.existsSync(path.join(dir,'ContextVault')),false)
  for (const [file,bytes] of saved) assert.deepEqual(fs.readFileSync(file),bytes)
  fs.writeFileSync(plist,job.replace(/(<key>KeepAlive<\/key>\s*)<true\/>/,'$1<false/>'))
  assert.match(standalone([],1),/守护/)
})

test('Dashboard starts without Orca on isolated loopback and initializes a fresh vault', {timeout:20000},async t=>{
  const {dir,env,manifest}=sandbox(t)
  fs.unlinkSync(env.ORCA_CLI_COMMAND)
  const child=spawn(process.execPath,['context-dock-plugin/src/dashboard-server.mjs'],{
    cwd:dir,env:{...env,PORT:'0',MINDFLOW_FIXED_PORT:'1'},stdio:['ignore','pipe','pipe'],timeout:15000})
  // Subscribe before reading stdout so even an early exit drains both pipes
  // before the sandbox cleanup hook runs.
  const closed=once(child,'close')
  try {
    let log=''
    for await (const chunk of child.stdout) {
      log+=chunk
      const url=log.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0]
      if (!url) continue
      const health=await (await fetch(url+'/api/health')).json()
      assert.equal(health.ok,true)
      assert.equal(health.service,'context-dock-local')
      assert.ok(fs.existsSync(path.join(dir,'ContextVault/vault.json')))
      assert.equal(fs.existsSync(manifest),false)
      return
    }
    assert.fail('Dashboard exited before reporting the loopback URL')
  } finally {
    if (child.exitCode===null && !child.signalCode) child.kill()
    await closed
  }
})

test('fresh standalone checkout enables personal updates and automatic diagnostics without Orca',t=>{
  const {env,run,git,actions,manifest,plist,dir}=sandbox(t)
  fs.unlinkSync(env.ORCA_CLI_COMMAND)
  fs.unlinkSync(path.join(env.PATH,'node'))
  fs.symlinkSync(process.execPath,path.join(env.PATH,'node'))
  fs.writeFileSync(path.join(env.PATH,'codex'),'#!/bin/bash\nexit 1\n',{mode:0o700})
  const before=git('rev-parse','HEAD')
  run(['--check','--standalone'])
  assert.equal(git('branch','--show-current'),'main')
  run('--standalone',0,'fresh')
  assert.equal(git('branch','--show-current'),'personal')
  assert.equal(git('rev-parse','HEAD'),before)
  assert.equal(fs.existsSync(manifest),false)
  assert.ok(fs.readFileSync(plist,'utf8').includes(env.ORCA_USER_DATA_PATH))
  assert.match(run('--doctor'),/独立模式/)
  fs.writeFileSync(env.ORCA_CLI_COMMAND,'#!/bin/bash\nexit 9\n',{mode:0o700})
  assert.match(run('--doctor'),/独立模式/)
  run('open')
  run('--standalone')
  assert.deepEqual(actions(),['bootstrap','browser'])
  assert.equal(git('status','--porcelain'),'')
  assert.ok(fs.existsSync(path.join(dir,'ContextVault/vault.json')))
})
