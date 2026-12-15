#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {fileURLToPath} from 'node:url'
import {spawnSync} from 'node:child_process'
import {privateDir,version} from './browser-mcp.mjs'

const name='mindflow_browser'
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
  const r=spawnSync('codex',['mcp','get',name,'--json'],{cwd:os.homedir(),encoding:'utf8',timeout:15000})
  if (r.status!==0) {
    if (r.stderr?.includes("No MCP server named 'mindflow_browser'")) return 'missing'
    throw Error('无法核实 Codex MCP 配置，未修改注册')
  }
  const {transport:t,enabled,enabled_tools,disabled_tools,startup_timeout_sec,tool_timeout_sec}=JSON.parse(r.stdout)
  return enabled && !enabled_tools && !disabled_tools && startup_timeout_sec==null && tool_timeout_sec==null &&
    t?.command===process.execPath && JSON.stringify(t.args)===JSON.stringify([launcher,'--serve']) &&
    !t.env && !t.cwd && !t.env_vars?.length?'ours':'conflict'
}
function installed() {
  try {
    return fs.readFileSync(source).equals(fs.readFileSync(launcher)) &&
      JSON.parse(fs.readFileSync(path.join(base,'node_modules/@playwright/mcp/package.json'))).version===version &&
      fs.readdirSync(browsers).some(f=>/^chromium-\d+$/.test(f) && fs.existsSync(path.join(browsers,f,'INSTALLATION_COMPLETE')))
  } catch {return false}
}
export function installArgs(dir){
  return ['install','--prefix',dir,'--registry=https://registry.npmjs.org','--ignore-scripts','--no-audit','--no-fund','--save-exact','@playwright/mcp@'+version]
}
async function main(mode) {
  process.umask(0o077)
  if (process.argv.length>3 || !['--check','--doctor','--login','--remove',undefined].includes(mode)) throw Error('用法 node scripts/setup-browser.mjs [--check|--doctor|--login|--remove]')
  if (mode==='--login' && !process.stdin.isTTY) throw Error('请在本机终端主动执行登录')
  const reg=registration()
  if (mode==='--check') {
    console.log({name,version,installed:installed(),registration:reg})
    if (!installed() || reg!=='ours') process.exitCode=1
    return
  }
  if (reg==='conflict') throw Error('同名配置已存在或已修改，请自行核对，未覆盖')
  if (mode==='--remove') {
    if (reg==='ours') run('codex',['mcp','remove',name],process.env,os.homedir())
    if (registration()!=='missing') throw Error('未能确认撤销')
    console.log('已撤销注册，保留专用配置和登录数据')
    return
  }
  if (mode && (!installed() || reg!=='ours')) throw Error('请先执行 node scripts/setup-browser.mjs 完成安装')
  privateDir(root)
  privateDir(base)
  if (mode==='--doctor') {
    const {doctor}=await import('./browser-doctor.mjs')
    return doctor(launcher)
  }
  if (mode==='--login') {
    const r=spawnSync(process.execPath,[launcher,mode],{cwd:base,stdio:'inherit'})
    if (r.status!==0) throw Error('专用窗口未能启动，请检查浏览器是否仍被占用')
    return
  }
  if (!installed()) {
    const home=privateDir(path.join(base,'installer'))
    const env={HOME:home,PATH:process.env.PATH,PLAYWRIGHT_BROWSERS_PATH:browsers}
    if (!fs.existsSync(path.join(base,'package.json'))) {
      fs.writeFileSync(path.join(base,'package.json'),'{"private":true}\n',{flag:'wx',mode:0o600})
    }
    run('npm',installArgs(base),env)
    run(process.execPath,[cli,'install','chromium','--no-shell'],env)
    const tmp=launcher+'.'+process.pid
    fs.copyFileSync(source,tmp,fs.constants.COPYFILE_EXCL)
    fs.renameSync(tmp,launcher)
    if (!installed()) throw Error('安装校验失败')
  }
  if (reg==='missing') {
    if (registration()!=='missing') throw Error('同名配置已变更')
    run('codex',['mcp','add',name,'--',process.execPath,launcher,'--serve'],process.env,os.homedir())
  }
  if (registration()!=='ours') throw Error('注册不匹配，请核查 Codex 配置')
  console.log('mindflow_browser 已注册，新建 Codex 会话可发现。仅在明确指定时使用，任务完成调用 browser_close。')
}
if (process.argv[1]===fileURLToPath(import.meta.url)) main(process.argv[2]).catch(e=>{console.error(e.message);process.exitCode=1})
