import fs from 'node:fs'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {accessFile,readAccessMode} from './direct-access.mjs'

const execute=promisify(execFile)
const denied=()=>Object.assign(Error('未获本机用户确认，直连权限未更改'),{statusCode:403})
let changing=false

// Loopback headers and a JSON boolean are forgeable by local programs. Require
// a separate OS interaction for elevation, with no caller-supplied text or command.
async function confirmFull(signal) {
  const script=`set reply to display dialog "完整权限将用于本机当前用户的所有直连任务，包括远端派发的任务。任务可能读写工作区以外的文件并执行命令。仅在你刚刚主动申请开启时允许。" with title "MindFlow · 开启完整权限" buttons {"取消", "允许完整权限"} default button "取消" cancel button "取消" with icon caution giving up after 50
if not (gave up of reply) and button returned of reply is "允许完整权限" then return "approved"`
  try {
    const {stdout}=await execute('/usr/bin/osascript',['-e',script],{
      env:{PATH:'/usr/bin:/bin'},cwd:'/',timeout:55000,signal,maxBuffer:1024
    })
    if (stdout.trim()==='approved') return
  } catch { /* Cancellation, timeout and unavailable system UI all deny. */ }
  throw denied()
}

function persist(mode) {
  const file=accessFile(true)
  const tmp=path.join(path.dirname(file),randomUUID()+'.tmp')
  let fd
  try {
    fd=fs.openSync(tmp,'wx',0o600)
    fs.writeFileSync(fd,JSON.stringify({version:1,mode})+'\n')
    fs.fsyncSync(fd)
    if (accessFile()!==file) throw Error()
    fs.renameSync(tmp,file)
  } finally {
    if (fd!==undefined) {
      fs.closeSync(fd)
      fs.rmSync(tmp,{force:true})
    }
  }
}

export async function dashboardAccess(body,signal) {
  const {name,input}=body
  if (!input || typeof input!=='object' || Array.isArray(input) ||
      Object.keys(body).length!==2) throw Error('无效的直连权限请求')
  if (name==='mindflow.getAccessMode' && !Object.keys(input).length) return {mode:readAccessMode()}
  if (name!=='mindflow.setAccessMode' || Object.keys(input).length!==2 ||
      !Object.hasOwn(input,'mode') || !Object.hasOwn(input,'confirmed') ||
      !['default','full'].includes(input.mode) || input.confirmed!==true) throw Error('无效的直连权限设置')
  if (changing) throw Object.assign(Error('正在确认本机直连权限'),{statusCode:409})
  changing=true
  try {
    const {mode}=input
    if (mode==='full') await confirmFull(signal)
    if (signal.aborted) throw denied()
    try {persist(mode)}
    catch {throw Error('无法安全保存本机直连权限，请检查私有目录和文件权限')}
    return {mode}
  } finally {changing=false}
}
