import {resolveCodexBin} from './direct-codex-path.mjs'
import {spawn} from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import {fileURLToPath} from 'node:url'

export const browserAction='mindflow.browser'
const script=fileURLToPath(new URL('../../scripts/setup-browser.mjs',import.meta.url))

function start(login,direct) {
  const home=os.homedir()
  const env={
    HOME:home,
    // Match setup-browser's Codex preference while pinning Node to the Dashboard binary.
    PATH:[path.join(home,'.npm-global/bin'),path.dirname(process.execPath),
      '/usr/local/bin','/opt/homebrew/bin','/usr/bin','/bin','/usr/sbin','/sbin'].join(path.delimiter),
    LANG:'en_US.UTF-8',TMPDIR:os.tmpdir()
  }
  const codex=resolveCodexBin()
  if (!codex) throw Error('未找到 Codex')
  env.CODEX_BIN=codex
  if (process.env.CODEX_HOME) env.CODEX_HOME=process.env.CODEX_HOME
  const mode=direct ? (login?'--direct-login':'--direct-ensure') : (login?'--dashboard-login':'--ensure')
  return spawn(process.execPath,[script,mode],{
    cwd:path.dirname(script),env,detached:true,stdio:['ignore','pipe','ignore']
  })
}

// One job for all Dashboard tabs. A status request never triggers setup or login.
export function createBrowserDashboard({prepareMs=22*60_000,openMs=45_000,cacheMs=60_000}={}) {
  let current={state:'idle',message:'尚未检查本机后台浏览器'}
  let registeredNow,checkedAt,directOnly=false
  const ready=()=>({state:'ready',message:'后台浏览器已就绪',registeredNow,...(directOnly && {directOnly:true})})
  const failure=login=>({state:'error',message:login
    ? '专用窗口未正常打开或退出，请确认专用浏览器未被占用后重试'
    : '后台浏览器准备失败，请检查网络、npm、Codex 和同名 MCP 注册冲突后重试'})

  function launch(login) {
    let child
    try {child=start(login,directOnly)} catch {current=failure(login);return}
    current=login?{state:'opening',message:'正在打开专用登录窗口'}
      :{state:'preparing',message:'正在准备后台浏览器并检查本机注册'}
    let buffer='',opened=false,finished=false,timedOut=false
    const timer=setTimeout(()=>{
      timedOut=true
      // The isolated process group includes any npm/Chromium setup subprocess.
      try {process.kill(-child.pid,'SIGKILL')} catch {child.kill('SIGKILL')}
    },login?openMs:prepareMs)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data',chunk=>{
      if (finished || timedOut || opened) return
      buffer+=chunk
      if (login && /(?:^|\n)LOGIN_READY\r?\n/.test(buffer)) {
        clearTimeout(timer)
        opened=true
        current={state:'login',message:'请在专用空白窗口自行输入网址并登录，完成后关闭窗口'}
      }
      // Keep only a bounded tail for the final JSON or a split readiness line.
      if (buffer.length>8192) buffer=buffer.slice(-8192)
    })
    function finish(code) {
      if (finished) return
      finished=true
      clearTimeout(timer)
      if (timedOut) {
        current={state:'error',message:login?'专用窗口打开超时，请重试':'后台浏览器准备超时，请重试'}
        return
      }
      current=failure(login)
      if (code!==0) return
      if (login) {
        if (opened) current=ready()
        return
      }
      try {
        const result=JSON.parse(buffer.trimEnd().split('\n').at(-1))
        if (result?.ready!==true || typeof result.registeredNow!=='boolean') return
        registeredNow=result.registeredNow
        checkedAt=performance.now()
        current=ready()
      } catch { /* Never expose script output, paths or exception text. */ }
    }
    child.once('error',()=>finish(null))
    child.stdout.once('error',()=>child.kill('SIGKILL'))
    child.once('close',finish)
  }

  return input=>{
    if (!input || typeof input!=='object' || Array.isArray(input) ||
        Object.keys(input).length!==1 || !Object.hasOwn(input,'op') ||
        !['ensure','ensureDirect','status','login'].includes(input.op)) throw Error('后台浏览器操作参数无效')
    if (input.op==='status' || ['preparing','opening','login'].includes(current.state)) return {...current}
    if (input.op==='login') {
      if (registeredNow===undefined) return {state:'error',message:'请先完成后台浏览器准备'}
      launch(true)
    } else if (current.state!=='ready' || (directOnly && input.op==='ensure') || performance.now()-checkedAt>=cacheMs) {
      directOnly=input.op==='ensureDirect'
      registeredNow=undefined
      launch(false)
    }
    return {...current}
  }
}

export const browserDashboard=createBrowserDashboard()
