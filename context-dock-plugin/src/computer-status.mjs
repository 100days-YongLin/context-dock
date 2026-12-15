import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {homedir} from 'node:os'
import path from 'node:path'
import {resolveOrcaBin} from './macos-bridge.mjs'

export const computerAction='mindflow.computerStatus'
const execute=promisify(execFile)
const unavailable=reason=>({ready:false,accessibility:'unknown',screenshots:'unknown',reason})

function permission(permissions,id) {
  const status=Array.isArray(permissions) ? permissions.find(p=>p?.id===id)?.status : permissions?.[id]
  return ['granted','denied','restricted','unsupported'].includes(status) ? status : 'unknown'
}

function localCapabilities(args,options) {
  // Bare orca on Linux can be the GNOME screen reader.
  const bin=process.env.ORCA_CLI_COMMAND || (process.platform==='linux' ? 'orca-ide' : resolveOrcaBin())
  if (bin!=='orca-ide' && (!path.isAbsolute(bin) || !/^orca(?:-ide|-dev)?$/.test(path.basename(bin)))) {
    throw Error('Orca CLI unavailable')
  }
  return execute(bin,args,options)
}

// Orca 1.4.309 "computer permissions" may launch the setup helper when access is
// missing. Only use passive evidence from capabilities. Support is not consent.
export async function computerStatus(req,run=localCapabilities) {
  const {remoteAddress,localPort}=req.socket
  const {host,origin,'sec-fetch-site':site}=req.headers
  if (remoteAddress!=='127.0.0.1' || !['127.0.0.1:'+localPort,'localhost:'+localPort].includes(host) ||
      origin!=='http://'+host || site && site!=='same-origin' ||
      Object.keys(req.headers).some(k=>k==='forwarded' || k.startsWith('x-forwarded-'))) {
    throw Object.assign(Error('仅限本机 Dashboard 检查电脑操作能力'),{statusCode:403})
  }

  const env={...process.env}
  for (const k of Object.keys(env)) if (/^(ORCA_|MINDFLOW_|CODEX_THREAD_ID$)/.test(k)) delete env[k]
  try {
    const {stdout}=await run(['computer','capabilities','--environment','local','--json'],
      {cwd:homedir(),env,timeout:5000,maxBuffer:65536})
    const {ok,result}=JSON.parse(stdout)
    if (ok!==true || result?.supports?.actions?.click!==true) return unavailable('本机 Orca 未报告可用的电脑操作能力。')
    const accessibility=permission(result.permissions,'accessibility')
    const screenshots=permission(result.permissions,'screenshots')
    const states=[accessibility,screenshots]
    const ready=!states.some(s=>s==='denied' || s==='restricted')
    const reason=!ready ? '本机辅助功能或屏幕录制权限受限，请手动核对。'
      : states.includes('unknown') ? '本机 Orca 提供电脑操作工具，权限仍需在运行时确认。未检查浏览器连接。'
      : '本机 Orca 提供电脑操作工具。未检查浏览器连接。'
    return {ready,accessibility,screenshots,reason}
  } catch (e) {
    if (e.killed || e.code==='ETIMEDOUT') return unavailable('本机 Orca 能力检查超时，请稍后重试。')
    return unavailable('无法检查本机电脑操作能力，请确认 Orca 已运行且支持该功能。')
  }
}
