#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {fileURLToPath} from 'node:url'
import {createHash,randomUUID} from 'node:crypto'
import {spawnSync} from 'node:child_process'
import {privateDir,version} from './browser-mcp.mjs'

const name='mindflow_browser'
// Match the current per-user Codex installation even when a LaunchAgent
// puts an older global binary first. Never search outside the supplied PATH.
const userBin=path.join(os.homedir(),'.npm-global/bin')
const userCodex=path.join(userBin,'codex')
const codex=(process.env.PATH || '').split(path.delimiter).includes(userBin) && fs.existsSync(userCodex)?userCodex:'codex'
const root=path.join(os.homedir(),'.local/share/mindflow-browser')
const base=path.join(root,'v'+version)
const launcher=path.join(base,'browser-mcp.mjs')
const source=fileURLToPath(new URL('./browser-mcp.mjs',import.meta.url))
const browsers=path.join(base,'browsers')
const cli=path.join(base,'node_modules/playwright/cli.js')

function run(command,args,env=process.env,cwd=base) {
  const r=spawnSync(command,args,{cwd,env,encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout:600000})
  if (r.status!==0) throw Error(command+' '+args[0]+' 执行失败，检查安装及网络。')
  return r.stdout
}
function registration(){
  const r=spawnSync(codex,['mcp','get',name,'--json'],{cwd:os.homedir(),encoding:'utf8',timeout:15000})
  if (r.status!==0) {
    if (r.stderr?.includes("No MCP server named 'mindflow_browser'")) return 'missing'
    throw Error('无法核实 Codex MCP 配置，未修改注册')
  }
  const {transport:t,enabled,enabled_tools,disabled_tools,startup_timeout_sec,tool_timeout_sec}=JSON.parse(r.stdout)
  return enabled && !enabled_tools && !disabled_tools && startup_timeout_sec==null && tool_timeout_sec==null &&
    t?.command===process.execPath && JSON.stringify(t.args)===JSON.stringify([launcher,'--serve']) &&
    !t.env && !t.cwd && !t.env_vars?.length?'ours':'conflict'
}
export function installArgs(dir){
  return ['install','--prefix',dir,'--registry=https://registry.npmjs.org','--ignore-scripts','--no-audit','--no-fund','--save-exact','@playwright/mcp@'+version]
}
const cache=path.join(base,'verified.sha256')
const modules=path.join(base,'node_modules')
const packageFiles=['@playwright/mcp/package.json','@playwright/mcp/cli.js','playwright/index.js',
  'playwright/cli.js','playwright-core/browsers.json','playwright-core/lib/coreBundle.js'].map(f=>path.join(modules,f))
const env={HOME:path.join(base,'installer'),PATH:process.env.PATH,PLAYWRIGHT_BROWSERS_PATH:browsers}

function sameLauncher() {
  return fs.lstatSync(launcher,{throwIfNoEntry:false})?.isFile() && fs.readFileSync(source).equals(fs.readFileSync(launcher))
}
function runtime() {
  try {
    if (!packageFiles.every(f=>fs.statSync(f).isFile()) ||
        JSON.parse(fs.readFileSync(packageFiles[0])).version!==version) return {}
    // Query this private Playwright build for the exact executable. A marker
    // from another revision or a half-deleted browser is not enough.
    const exe=run(process.execPath,['-e',"process.stdout.write(require('./node_modules/playwright').chromium.executablePath())"],env)
    const folder=path.relative(browsers,exe).split(path.sep)[0]
    if (!/^chromium-\d+$/.test(folder) || !path.isAbsolute(exe)) return {}
    const revision=path.join(browsers,folder)
    const stat=fs.statSync(exe,{throwIfNoEntry:false})
    const ready=stat?.isFile() && (stat.mode&0o111) && fs.existsSync(path.join(revision,'INSTALLATION_COMPLETE'))
    return {revision,exe:ready?exe:null}
  } catch {return {}}
}
function writeAtomic(file,data) {
  const tmp=file+'.'+randomUUID()
  fs.writeFileSync(tmp,data,{mode:0o600,flag:'wx'})
  fs.renameSync(tmp,file)
}
function checkInstallPaths() {
  for (const file of [modules,launcher,browsers,cache]) {
    if (fs.lstatSync(file,{throwIfNoEntry:false})?.isSymbolicLink()) throw Error('专用安装路径不能是符号链接')
  }
}
function prepare() {
  checkInstallPaths()
  if (fs.existsSync(packageFiles[0]) && JSON.parse(fs.readFileSync(packageFiles[0])).version!==version)
    throw Error('专用目录中已有其他版本的 MCP，未覆盖')
  let current=runtime()
  if (!current.revision || !current.exe) privateDir(env.HOME)
  if (!current.revision) {
    // Build in an empty directory so npm cannot adopt an ancestor manifest
    // or decide that a partially deleted dependency is already installed.
    const stage=fs.mkdtempSync(path.join(base,'.npm-'))
    try {
      fs.writeFileSync(path.join(stage,'package.json'),'{"private":true}\n',{flag:'wx',mode:0o600})
      run('npm',installArgs(stage),env,stage)
      // Keep an incomplete installation recoverable outside npm's staging area.
      const backup=path.join(base,'.previous-'+randomUUID())
      if (fs.existsSync(modules)) fs.renameSync(modules,backup)
      try {
        fs.renameSync(path.join(stage,'node_modules'),modules)
        current=runtime()
        if (!current.revision) throw Error('Playwright MCP 安装校验失败')
      } catch (error) {
        if (fs.existsSync(modules)) fs.renameSync(modules,path.join(stage,'failed'))
        if (fs.existsSync(backup)) fs.renameSync(backup,modules)
        throw error
      }
    } finally {fs.rmSync(stage,{recursive:true,force:true})}
  }
  if (!current.exe) {
    privateDir(browsers)
    if (fs.lstatSync(current.revision,{throwIfNoEntry:false})?.isSymbolicLink()) throw Error('浏览器版本目录不能是符号链接')
    const marker=path.join(current.revision,'INSTALLATION_COMPLETE')
    if (fs.existsSync(marker)) fs.unlinkSync(marker)
    run(process.execPath,[cli,'install','chromium','--no-shell'],env)
    current=runtime()
    if (!current.exe) throw Error('独立 Chromium 安装校验失败')
  }
  if (!sameLauncher()) writeAtomic(launcher,fs.readFileSync(source))
  return current.exe
}
function fingerprint(exe) {
  const hash=createHash('sha256')
  for (const f of [launcher,new URL('./browser-doctor.mjs',import.meta.url),new URL(import.meta.url)]) hash.update(fs.readFileSync(f))
  hash.update(JSON.stringify([process.version,process.execPath,process.arch,version]))
  for (const file of [...packageFiles,exe]) {
    const {ino,size,mtimeMs,mode}=fs.statSync(file)
    hash.update(JSON.stringify([file,ino,size,mtimeMs,mode]))
  }
  return hash.digest('hex')
}
// The previous verifier hashed setup-browser.mjs too, so its cache cannot
// authenticate the bundled pre-resize launcher after this upgrade.
const previousLauncherSha256='a9adab09b346297bb8e1970ab66694625250c0a6422dd44810673b74533bd790'
function refreshLoginLauncher(exe) {
  const stat=fs.lstatSync(launcher,{throwIfNoEntry:false})
  if (!stat?.isFile() || stat.uid!==process.getuid()) throw Error('请先执行 node scripts/setup-browser.mjs --ensure')
  const installed=createHash('sha256').update(fs.readFileSync(launcher)).digest('hex')
  if (installed!==previousLauncherSha256 &&
      !(fs.lstatSync(cache,{throwIfNoEntry:false})?.isFile() && fs.readFileSync(cache,'utf8')===fingerprint(exe)))
    throw Error('无法确认专用启动脚本来源，未覆盖')
  writeAtomic(launcher,fs.readFileSync(source))
}
async function verify(exe,force=false) {
  const key=fingerprint(exe)
  if (!force && fs.existsSync(cache) && fs.readFileSync(cache,'utf8')===key) return
  fs.rmSync(cache,{force:true})
  const {doctor}=await import('./browser-doctor.mjs')
  await doctor(launcher,{quiet:!force})
  if (key!==fingerprint(exe)) throw Error('自检期间运行环境发生变化，请重试')
  writeAtomic(cache,key)
}
function lockSetup() {
  const lock=path.join(root,'setup.lock')
  try {fs.symlinkSync(String(process.pid),lock)}
  catch (error) {
    if (error.code!=='EEXIST') throw error
    const pid=Number(fs.readlinkSync(lock))
    if (!Number.isSafeInteger(pid) || pid<=0) throw Error('无效的准备锁')
    try {process.kill(pid,0);throw Error('专用浏览器正在准备或登录，请稍后重试')}
    catch (e) {if (e.code!=='ESRCH') throw e}
    fs.unlinkSync(lock)
    fs.symlinkSync(String(process.pid),lock)
  }
  return ()=>fs.unlinkSync(lock)
}
async function main(mode) {
  process.umask(0o077)
  if (process.argv.length>3 || !['--direct-ensure','--direct-login','--ensure','--check','--doctor','--login','--dashboard-login','--remove',undefined].includes(mode))
    throw Error('用法 node scripts/setup-browser.mjs [--ensure|--check|--doctor|--login|--dashboard-login|--remove]')
  if (mode==='--login' && !process.stdin.isTTY) throw Error('请在本机终端主动执行登录')
  if (mode==='--check') {
    const reg=registration(), installed=Boolean(sameLauncher() && runtime().exe)
    console.log({name,version,installed,registration:reg})
    if (!installed || reg!=='ours') process.exitCode=1
    return
  }
  privateDir(root)
  const unlock=lockSetup()
  try {await execute(mode)} finally {unlock()}
}
async function execute(mode) {
  const reg=registration()
  if (reg==='conflict') throw Error('同名配置已存在或已修改，请自行核对，未覆盖')
  if (mode==='--remove') {
    if (reg==='ours') run(codex,['mcp','remove',name],process.env,os.homedir())
    if (registration()!=='missing') throw Error('未能确认撤销')
    console.log('已撤销注册，保留专用配置和登录数据')
    return
  }
  privateDir(base)
  // Direct threads receive a per-turn stdio server. Do not persist it in Codex.
  if (mode==='--direct-ensure') {
    await verify(prepare())
    console.log(JSON.stringify({ready:true,registeredNow:false}))
    return
  }
  if (mode && mode!=='--ensure') {
    checkInstallPaths()
    const {exe}=reg==='ours' || mode==='--direct-login'?runtime():{}
    if (!exe || (mode==='--doctor' && !sameLauncher())) throw Error('请先执行 node scripts/setup-browser.mjs --ensure')
    if (mode==='--doctor') return verify(exe,true)
    if (!sameLauncher()) refreshLoginLauncher(exe)
    const r=spawnSync(process.execPath,[launcher,mode==='--direct-login'?'--dashboard-login':mode],{cwd:base,stdio:'inherit'})
    if (r.status!==0) throw Error('专用窗口未能启动，请检查浏览器是否仍被占用')
    return
  }
  const exe=prepare()
  if (mode==='--ensure') await verify(exe)
  const registeredNow=reg==='missing'
  if (registeredNow) {
    if (registration()!=='missing') throw Error('同名配置已变更')
    run(codex,['mcp','add',name,'--',process.execPath,launcher,'--serve'],process.env,os.homedir())
  }
  if (registration()!=='ours') throw Error('注册不匹配，请核查 Codex 配置')
  if (mode==='--ensure') console.log(JSON.stringify({ready:true,registeredNow}))
  else console.log('mindflow_browser 已注册，新建 Codex 会话可发现。仅在明确指定时使用，任务完成调用 browser_close。')
}
if (process.argv[1]===fileURLToPath(import.meta.url)) main(process.argv[2]).catch(e=>{console.error(e.message);process.exitCode=1})
