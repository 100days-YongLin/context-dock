import fs from 'node:fs'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {spawn} from 'node:child_process'
import {createInterface} from 'node:readline'
import {createRequire} from 'node:module'

const here=fileURLToPath(import.meta.url)
export const version='0.0.87'
export function privateDir(dir) {
  fs.mkdirSync(dir,{recursive:true,mode:0o700})
  const s=fs.lstatSync(dir)
  if (!s.isDirectory() || s.uid!==process.getuid() || (s.mode&0o777)!==0o700)
    throw Error('请使用自己拥有的独立 0700 目录，禁止符号链接')
  return dir
}

const tools=new Set(('navigate navigate_back navigate_forward reload snapshot click type press_key press_sequentially fill_form select_option hover drag check uncheck handle_dialog take_screenshot tabs wait_for close resize').split(' ').map(t=>'browser_'+t))
export function allowed(msg) {
  if (!msg || Array.isArray(msg) || msg.jsonrpc!=='2.0') return false
  if (msg.method!=='tools/call') return !msg.method || ['initialize','ping','tools/list','resources/list','resources/templates/list','prompts/list'].includes(msg.method) || String(msg.method).startsWith('notifications/')
  const {name,arguments:a}=msg.params || {}
  if (!tools.has(name) || a?.filename!==undefined) return false
  if (name!=='browser_navigate') return true
  try {const url=new URL(a.url);return ['https:','http:'].includes(url.protocol) && !url.username && !url.password} catch {return false}
}
export function browserEnv(base,dir) {
  return {PATH:'/usr/bin:/bin:/usr/sbin:/sbin',HOME:path.join(dir,'home'),TMPDIR:path.join(dir,'tmp'),
    PLAYWRIGHT_BROWSERS_PATH:path.join(base,'browsers'),LANG:'en_US.UTF-8'}
}

async function main() {
  process.umask(0o077)
  const base=privateDir(path.dirname(here))
  const mode=process.argv[2]
  if (!['--serve','--login','--dashboard-login','--probe'].includes(mode) || process.argv.length!==3) throw Error('无效启动方式')
  const dir=privateDir(path.join(base,mode==='--probe'?'probe':'session'))
  for (const name of ['home','tmp','output','profile']) privateDir(path.join(dir,name))
  const env=browserEnv(base,dir)
  const profile=path.join(dir,'profile')
  // MCP removes the exact default switch from persistent Chromium launches.
  const args=['--disable-extensions=true','--disable-sync','--disable-background-networking']
  if (mode==='--login' || mode==='--dashboard-login') {
    if (mode==='--login' && !process.stdin.isTTY) throw Error('仅可在本机终端主动登录')
    if (fs.lstatSync(path.join(profile,'SingletonLock'),{throwIfNoEntry:false})) {
      throw Error('专用配置已被占用，请先在原会话调用 browser_close')
    }
    process.env=env
    const {chromium}=createRequire(import.meta.url)('playwright')
    const context=await chromium.launchPersistentContext(profile,{channel:'chromium',headless:false,viewport:null,chromiumSandbox:true,args})
    // Only acknowledge a live, blank page in this newly launched persistent context.
    // No navigation, automation of login, or access to the user's regular Chrome.
    try {
      const pages=context.pages()
      if (pages.length!==1 || pages[0].isClosed() || pages[0].url()!=='about:blank') {
        throw Error('未能确认专用空白窗口')
      }
      const closed=context.waitForEvent('close',{timeout:0})
      console.log(mode==='--dashboard-login'?'LOGIN_READY':'仅在新建的专用浏览器中手动登录，完成后关闭专用窗口。')
      await closed
    } catch (error) {
      await context.close().catch(()=>{})
      throw error
    }
    return
  }
  const config=path.join(dir,'launch.json')
  const tmp=path.join(dir,'launch-'+process.pid+'-'+Date.now()+'.json')
  fs.writeFileSync(tmp,JSON.stringify({browser:{launchOptions:{args}}}),{flag:'wx',mode:0o600})
  fs.renameSync(tmp,config)
  const cli=path.join(base,'node_modules/@playwright/mcp/cli.js')
  const child=spawn(process.execPath,[cli,'--browser','chromium','--headless','--sandbox','--ignore-roots','--no-webmcp',
    '--user-data-dir',profile,'--output-dir',path.join(dir,'output'),'--idle-timeout','300000','--config',config],
    {env,cwd:path.join(dir,'output'),stdio:['pipe','pipe','inherit']})
  const write=(stream,msg)=>stream.write(JSON.stringify(msg)+'\n')
  const input=createInterface({input:process.stdin})
  input.on('line',line=>{
    let msg
    try {msg=JSON.parse(line)} catch {return}
    if (allowed(msg)) write(child.stdin,msg)
    else if (msg?.id!=null) write(process.stdout,{jsonrpc:'2.0',id:msg.id,error:{code:-32602,message:'Unsupported in the dedicated MindFlow browser'}})
  })
  createInterface({input:child.stdout}).on('line',line=>{
    const msg=JSON.parse(line)
    if (Array.isArray(msg.result?.tools)) msg.result.tools=msg.result.tools.filter(t=>tools.has(t.name))
    if (msg.result?.serverInfo) msg.result.instructions='仅用于用户明确指定的独立无头浏览器任务。遇权限拒绝或配置占用时停止，任务结束调用 browser_close 释放专用配置。'
    write(process.stdout,msg)
  })
  child.stdin.on('error',err=>{if (err.code!=='EPIPE') throw err})
  input.on('close',()=>child.stdin.end())
  for (const sig of ['SIGTERM','SIGINT']) process.once(sig,()=>child.stdin.end())
  child.on('close',code=>{input.close();process.stdin.unref?.();process.exitCode=code??1})
}
if (process.argv[1]===here) main().catch(e=>{console.error(e.message);process.exitCode=1})
