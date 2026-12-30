#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {fileURLToPath} from 'node:url'
import {spawnSync} from 'node:child_process'
import {configure,currentManifest,manifestPath,plugin,root,script,template} from './configure-mcp-path.mjs'

import {resolveCodexBin} from '../mindflow-hub/direct-codex-path.mjs'
import {initializePersonal} from '../context-dock-plugin/src/client-git.mjs'

const usage='node scripts/setup.mjs [--standalone] [--check | --doctor]'
const url='http://127.0.0.1:18960'
const label='local.context-dock.dashboard'
const dashboard=path.join(plugin,'src/dashboard-server.mjs')
const approval='请在 Orca → Settings → Plugins 核对本目录的 ContextDock 和 context_dock MCP，手动批准或启用后重跑 node scripts/setup.mjs。未自动授权。'
function fail(message,exitCode=1) {
  throw Object.assign(Error(message),{exitCode})
}
function parse(text) {
  try {return JSON.parse(text)} catch {return null}
}
function versionNumber(value) {
  const v=String(value).match(/(\d+)\.(\d+)\.(\d+)/)
  return v ? Number(v[1])*1e6+Number(v[2])*1e3+Number(v[3]) : 0
}

// Do not call ensureVault or fallback readers during preflight. A detached
// volume or broken pointer must not look like a brand new installation.
function verifyVault(home,job,existing) {
  const mount=path.join(root,'.contextdock-mount.json')
  const exists=file=>fs.lstatSync(file,{throwIfNoEntry:false})
  function read(file) {
    try {
      const value=JSON.parse(fs.readFileSync(file,'utf8'))
      if (value && typeof value==='object' && !Array.isArray(value)) return value
    } catch {}
    fail('无法核对 '+path.basename(file)+'，请恢复原资料库或配置后重试。')
  }
  const resolve=p=>path.resolve(root,p==='~'?home:p.startsWith('~/')?path.join(home,p.slice(2)):p)
  const override=job?.EnvironmentVariables?.CONTEXT_DOCK_VAULT
  let target=override || (!job && process.env.CONTEXT_DOCK_VAULT)
  if (!target && exists(mount)) {
    const value=read(mount).vaultDir
    if (typeof value!=='string' || !value.trim()) fail('无效的资料库挂载配置。')
    target=value.trim()
  }
  const dir=resolve(target || 'ContextVault')
  if (process.env.CONTEXT_DOCK_VAULT && resolve(process.env.CONTEXT_DOCK_VAULT)!==dir)
    fail('终端与 Dashboard 资料库路径不同，请先核对 CONTEXT_DOCK_VAULT。')
  if (!target && !existing && !exists(manifestPath) && !exists(dir)) return true
  read(path.join(dir,'vault.json'))
  const remote=path.join(dir,'remote-hub.json')
  if (exists(remote)) read(remote)
}

function enginePath(env) {
  const dirs=[path.dirname(process.execPath),'/usr/local/bin','/opt/homebrew/bin','/usr/bin','/bin','/usr/sbin','/sbin']
  const codex=resolveCodexBin(env)
  if (codex) dirs.unshift(path.dirname(codex))
  if (env.CODEX_BIN) {
    if (!codex) fail('请核对 CODEX_BIN 配置。')
    env.CODEX_BIN=codex
  }
  for (const dir of env.PATH.split(path.delimiter)) {
    if (!path.isAbsolute(dir)) continue
    try {
      const file=path.join(dir,'agy')
      fs.accessSync(file,fs.constants.X_OK)
      if (fs.statSync(file).isFile()) { dirs.push(dir);break }
    } catch {}
  }
  return [...new Set(dirs)].join(':')
}

export function setup(args,{platform=process.platform,spawn=spawnSync,home=os.homedir()}={}) {
  if (args.length===1 && args[0]==='--help') {
    console.log(usage+'\n--standalone 跳过 Orca，检查直连引擎；默认安装 Orca 插件，诊断自动识别独立安装；--check 只读预检；--doctor 只读验收。退出码 0 成功，1 环境或冲突，2 参数错误，3 待授权。')
    return
  }
  let standalone=args.includes('--standalone')
  if (standalone) args=args.toSpliced(args.indexOf('--standalone'),1)
  if (args.length>1 || (args.length && !['--check','--doctor'].includes(args[0]))) fail(usage,2)
  const install=!args.length, check=args[0]==='--check'
  if (platform!=='darwin') fail('仅支持 macOS，请在 Mac 本机运行。')
  if (versionNumber(process.versions.node)<22000000) fail('请使用 Node.js 22 或更新版本。')
  const orca=process.env.ORCA_CLI_COMMAND || '/Applications/Orca.app/Contents/Resources/bin/orca'
  const domain='gui/'+process.getuid(),job=domain+'/'+label
  const plist=path.join(home,'Library/LaunchAgents',label+'.plist')
  const env={...process.env,PATH:path.dirname(process.execPath)+':'+process.env.PATH}
  for (const k of ['ORCA_PAIRING_CODE','ORCA_ENVIRONMENT','ORCA_SHARED_TOOL_PROCESS_PROVIDER','ORCA_STRUCTURED_SESSION','ORCA_PROVIDER_TREE']) delete env[k]
  function run(cmd,argv,options={},allowMissing=false) {
    const r=spawn(cmd,argv,{cwd:root,env,encoding:'utf8',timeout:15000,maxBuffer:8*1024*1024,...options})
    if (allowMissing && r.error?.code==='ENOENT') return null
    if (r.error || r.status==null) fail(cmd+' 无法运行，请检查安装、执行权限或超时。')
    return r
  }
  function cli(...argv) {
    const r=run(orca,['plugin',...argv,'--json'])
    const out=parse(r.stdout) || parse(r.stderr)
    const code=out?.error?.code
    if (r.status===3 || ['approval_required','approval_stale'].includes(code)) fail(approval,3)
    if (r.status || !out?.ok || !out.result || out.result.valid===false || out.result.errors?.length) {
      fail('Orca plugin '+argv.slice(0,1).join(' ')+' 检查失败 '+(code || '')+'。请打开本机 Orca，确认插件功能已开启后重试。')
    }
    return out.result
  }
  function pluginState(manifest) {
    const {plugins}=cli('list','--environment','local')
    if (!Array.isArray(plugins)) fail('无法确认本机插件列表，未尝试加载。')
    const matches=plugins.filter(p=>p.pluginKey==='local.context-dock' ||
      p.pluginKey?.endsWith('.context-dock') || p.mcpServers?.some(m=>m.name==='context_dock'))
    if (!matches.length) return 'missing'
    const p=matches[0]
    const mcp=p.mcpServers?.find(m=>m.name==='context_dock')
    const detail=mcp?.detail || ''
    const location=detail.match(/node (\/[^\n]*\/src\/mcp-server\.mjs)$/)?.[1]
    const conflict='已有其他目录或来源的 ContextDock'+(location?'（'+location+'）':'')+'。请回原目录运行，或先在 Orca 设置中核对开发目录和 Vault 归属，未自动替换。'
    if (matches.length!==1 || p.pluginKey!=='local.context-dock' || !p.isDev) fail(conflict)
    const pending=p.needsReconsent || ['pending','disabled'].includes(p.status)
    if (pending && !detail) fail('Orca 中有待批准或停用的 ContextDock，但未提供 MCP 路径。请在 Settings → Plugins 核对开发目录是否为 '+plugin+'，确认来源前不要批准，未自动替换。',3)
    if (!detail.endsWith(' '+script)) fail(conflict)
    const command=manifest?.contributes.mcpServers[0].command || process.execPath
    if (detail!==command+' '+script) {
      fail('Orca 已加载的 Node 命令与本机清单或当前 Node 不符，请切回原 Node，或核对后手动重新加载此开发目录。')
    }
    if (pending) return 'pending'
    if (!['running','idle'].includes(p.status)) fail('ContextDock 状态异常，请在 Orca 设置中检查开发目录后重试。')
    return 'ready'
  }
  let jobConfig,freshVault,reloadTicket
  function serviceState() {
    jobConfig=null
    const loaded=run('launchctl',['print',job])
    const active=loaded.status===0
    // Only a missing service permits creation. In particular, a missing GUI
    // domain cannot be fixed by generating a plist or loading the plugin.
    if (!active && loaded.status!==113 && !/could not find service/i.test(loaded.stderr || '')) {
      fail('无法核对 launchd 服务，请在已登录 macOS 图形桌面的用户会话中重试。')
    }
    const present=fs.lstatSync(plist,{throwIfNoEntry:false})
    const conflict='已有其他目录或无法识别的 Dashboard，请核对 '+plist+'，不会停止或覆盖原服务。'
    if (present) {
      if (!present.isFile()) fail(conflict)
      const config=run('plutil',['-convert','json','-o','-',plist])
      jobConfig=parse(config.stdout)
      const args=jobConfig?.ProgramArguments
      if (config.status || jobConfig?.Label!==label || jobConfig.Program || !Array.isArray(args) ||
          args.length!==2 || args[1]!==dashboard || !path.isAbsolute(args[0]) || path.basename(args[0])!=='node') fail(conflict)
    }
    if (standalone) {
      if (jobConfig && (jobConfig.WorkingDirectory!==path.resolve(root) || jobConfig.RunAtLoad!==true ||
          jobConfig.KeepAlive!==true || jobConfig.EnvironmentVariables?.MINDFLOW_FIXED_PORT!=='1'))
        fail('请核对原 Dashboard 工作目录、登录启动、守护和固定端口配置，未修改原服务。')
      freshVault=verifyVault(home,jobConfig,active || present)
    }
    if (active && !loaded.stdout.split('\n').some(line=>line.trim()===dashboard)) fail(conflict)
    const pid=active && loaded.stdout.match(/^\s*pid = (\d+)\s*$/m)?.[1]
    const listeners=run('lsof',['-nP','-a','-iTCP:18960','-sTCP:LISTEN','-t'])
    if (listeners.status>1 || (listeners.status===1 && listeners.stderr?.trim())) fail('无法检查 18960 端口归属。')
    const ids=listeners.stdout.trim().split(/\s+/).filter(Boolean)
    if (ids.some(id=>id!==pid)) fail('18960 端口已被其他进程占用。请核对 lsof -nP -iTCP:18960 后重试，未终止任何进程。')
    if (!active) return present?'unloaded':'missing'
    if (!present || !pid || !ids.length) fail('已有 Dashboard 未就绪，请稍后重试或检查 ~/Library/Logs/'+label+'.log，未停止原进程。')
    const health=run('curl',['-q','--noproxy','*','--max-time','3','-fsS',url+'/api/health'])
    const data=parse(health.stdout)
    if (health.status || !data?.ok || data.service!=='context-dock-local') fail('18960 服务健康检查失败，未重启现有服务。')
    reloadTicket=data.reloadTicket
    return 'ready'
  }
  function handshake(manifest) {
    const m=manifest.contributes.mcpServers[0]
    const input=['initialize','tools/list'].map((method,i)=>JSON.stringify({jsonrpc:'2.0',id:i+1,method,
      params:i?{}:{protocolVersion:'2024-11-05',capabilities:{},clientInfo:{name:'setup',version:'1'}}})).join('\n')+'\n'
    const r=run(m.command,[script],{input})
    const replies=r.stdout.trim().split('\n').map(parse)
    if (r.status || replies.find(x=>x?.id===1)?.result?.serverInfo?.name!=='context_dock' ||
        !replies.find(x=>x?.id===2)?.result?.tools?.some(x=>x.name==='get_active_context')) fail('MCP 握手失败，请检查 Node 和 src/mcp-server.mjs。')
  }

  // Preserve Orca installation and consent handling. An existing standalone
  // checkout has no plugin manifest. Uninstalling Orca can leave one behind.
  if (!install && fs.existsSync(plist) && !fs.existsSync(manifestPath)) standalone=true
  const version=standalone?null:run(orca,['--version'],{},!install)
  if (!version) standalone=true
  const command='node scripts/setup.mjs'+(standalone?' --standalone':'')
  if (version && (version.status || versionNumber(version.stdout)<versionNumber(template.engines.orca))) fail('请安装并打开 Orca '+template.engines.orca+'。')
  if (run(process.execPath,['scripts/build-mindflow.mjs','--check']).status) fail('构建产物不一致，请先运行 node scripts/build-mindflow.mjs。')
  if (process.getuid()===0 && process.platform==='darwin') fail('请以登录 macOS 桌面的普通用户运行，不要用 sudo。')
  let manifest=standalone?null:currentManifest()
  let service=serviceState()
  if (service!=='ready' && (check || install)) {
    if (run('curl',['-q','--version']).status) fail('请检查 curl，无法验证 Dashboard 健康状态。')
    if (service==='missing') {
      if (run('python3',['-c','import plistlib']).status) fail('请安装 Python 3 以生成 LaunchAgent。')
      if (run('plutil',['-help']).status) fail('请检查 plutil，无法核对 LaunchAgent。')
    }
  }
  if (standalone) {
    const PATH=jobConfig?.EnvironmentVariables?.PATH || enginePath(env)
    if (!jobConfig) env.MINDFLOW_INSTALL_PATH=PATH
    const probe=run(jobConfig?.ProgramArguments[0] || process.execPath,['--input-type=module','-e',
      "import {directCapabilities} from './mindflow-hub/direct-runtime.mjs'; console.log(JSON.stringify(directCapabilities()))"],
      {env:{HOME:home,PATH,...(!jobConfig && env.CODEX_BIN && {CODEX_BIN:env.CODEX_BIN}),...jobConfig?.EnvironmentVariables}})
    const caps=parse(probe.stdout)
    if (probe.status || !caps) fail('无法加载直连模块，请核对仓库版本和 Dashboard 使用的 Node。')
    console.log('独立模式 · Dashboard '+service+' · Codex '+(caps.codex?'可用':'未找到')+' · Antigravity '+(caps.antigravity?'可用':'未找到'))
    if (!caps.codex && !caps.antigravity) fail('Dashboard 未找到 codex 或 agy，请核对 CLI 安装和 LaunchAgent 的 PATH。')
    if (freshVault && (install || check) && run('git',['--version']).status) fail('首次安装需要 Git。')
    if (check) {
      console.log('只读预检通过。安装或续装请运行 '+command)
      return {ready:service==='ready'}
    }
  } else {
    let state=pluginState(manifest)
    if ((check || install) && !manifest && state==='missing' && service==='missing' && run('git',['--version']).status) {
      fail('未找到可用的 Git，请先安装 Git 再进行首次安装。')
    }
    console.log('Orca '+version.stdout.trim()+' · Node '+process.versions.node+' · '+plugin)
    console.log('本机清单 '+(manifest?'已存在':'待生成')+' · 插件 '+state+' · Dashboard '+service)
    console.log('本机 MCP context_dock · '+(manifest?.contributes.mcpServers[0].command || process.execPath)+' '+script)
    if (manifest) cli('validate',plugin)
    if (state==='pending') {
      if (install && !manifest) configure()
      fail(approval,3)
    }
    if (check) {
      console.log('只读预检通过。安装或续装请运行 node scripts/setup.mjs')
      return {ready:Boolean(manifest && state==='ready' && service==='ready')}
    }
    if (install) {
      if (!manifest && state==='missing' && service==='missing') {
        console.log(initializePersonal()?'已创建本机 personal 分支。':'保留当前版本。仅干净的官方 main 首装自动建立 personal 分支。')
      }
      manifest=configure()
      cli('check',plugin)
      if (state==='missing') cli('dev','load',plugin,'--environment','local')
      state=pluginState(manifest)
    }
    if (state==='pending') fail(approval,3)
    if (!manifest || state!=='ready') fail('插件尚未就绪，请运行 node scripts/setup.mjs。')
    handshake(manifest)
  }
  if (install && service!=='ready') {
    service=serviceState()
    if (service==='missing') {
      if (standalone && freshVault) {
        console.log(initializePersonal()?'已创建本机 personal 分支。':'保留现有分支。界面应用和升级需使用干净的 personal 分支。')
      }
      const r=run('/bin/bash',['scripts/install-dashboard.sh','--if-absent',...(standalone?['--standalone']:[])],{timeout:35000})
      if (r.status) fail('Dashboard 启动失败，请检查 '+plist+' 和日志后重新运行 '+command+'。')
    } else if (service==='unloaded') {
      if (run('launchctl',['bootstrap',domain,plist]).status) fail('原 LaunchAgent 恢复失败，请检查 '+plist+'。')
      for (let i=0;i<40;i++) {
        const listener=run('lsof',['-nP','-a','-iTCP:18960','-sTCP:LISTEN','-t'])
        if (listener.stdout.trim()) break
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,250)
      }
    }
    service=serviceState()
  }
  if (service!=='ready') fail('Dashboard 尚未启动，请运行 '+command+'。')
  // Only an explicit install may notify this exact verified launchd instance.
  function notifyUpdate() {
    if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(reloadTicket)) {
      console.log('现有后台未声明自动重载能力。请等任务完成后再手动重载。')
      return
    }
    fs.mkdirSync(path.join(home,'Library/Caches','mindflow-reload-'+reloadTicket),{recursive:true,mode:0o700})
    console.log('已通知 Dashboard 检查版本。有变更时将在任务结束后自动重载。')
  }
  if (install) notifyUpdate()
  console.log((standalone?'独立模式，':'ContextDock MCP 握手及工具列表正常，')+'Dashboard 已就绪 '+url)
  return {notifyUpdate}
}

if (process.argv[1] && fs.realpathSync(process.argv[1])===fileURLToPath(import.meta.url)) {
  try {setup(process.argv.slice(2))} catch (e) {console.error(e.message);process.exitCode=e.exitCode || 1}
}
