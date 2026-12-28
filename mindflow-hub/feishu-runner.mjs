// The administrator installs one fixed adapter. Neither group input nor the
// published duty can supply a command, a destination or a process environment.
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'

const execute=promisify(execFile)
const refuse=()=>Object.assign(Error('Runner 专用入口不可用，请联系管理员。'),{notSent:true})
const denied='仅支持查询 Runner 状态、诊断、脱敏日志摘要和故障恢复。其他操作请联系管理员。'
const uncertain='Runner 结果未确认，未自动重试。请联系管理员核对。'
const states={active:'运行中',failed:'故障',inactive:'未运行',unknown:'状态未知'}
const cooldown='Runner 恢复操作处于冷却期，请稍后再查。'

function adapter() {
  const file=process.env.MINDFLOW_RUNNER_ADAPTER
  if (!file || !path.isAbsolute(file) || /[\x00-\x1f\x7f]/.test(file)) return
  try {
    const parent=fs.statSync(path.dirname(file))
    if (parent.mode & 0o022 || ![0,process.getuid()].includes(parent.uid)) return
    const st=fs.lstatSync(file)
    if (!st.isFile() || st.nlink!==1 || st.mode & 0o6022 || ![0,process.getuid()].includes(st.uid)) return
    fs.accessSync(file,fs.constants.X_OK)
    return file
  } catch { return }
}
export const feishuRunnerAvailable=()=>!!adapter()

// Match the entire request, never a keyword within an instruction. Only
// optional conversational framing and the single fixed service are allowed.
const service='(?:(?:ubuntu)?runner(?:-manager(?:\\.service)?)?(?:服务)?)'
const query='(?:(?:查询|查|查看|看看|看|检查|确认|获取)(?:一下|下)?)?'
const when='(?:当前|现在|目前)?'
const entire=pattern=>new RegExp('^(?:'+pattern+')$')
// Network wording scopes the request to Runner diagnostics, never host networking.
const networkCheck='(?:诊断|排查|检查|检测)(?:一下|下)?'+service+'的?网络(?:问题|故障|异常|连接问题)?'
const intents=[
  ['diagnose',entire(networkCheck)],
  ['diagnoseRepair',entire(networkCheck+'(?:并|并且|然后|后)(?:修复|恢复)')],
  ['status',entire(query+when+service+'?的?'+when+'(?:运行|服务|健康)?'+
    '(?:状态|情况|怎么样了?|正常吗|还好吗|在线吗|在运行吗|是否正常|是否在线|是否在运行|是不是正常的?|有问题吗|有没有问题|有没有异常|有异常吗|在跑吗|还在跑吗|挂了吗|status)')],
  ['diagnose',entire('(?:诊断|排查|检查|检测|自检|健康检查|故障排查|故障诊断|diagnose)(?:一下|下)?'+
    service+'?的?(?:问题|故障|异常|运行情况)?|'+service+'的?(?:诊断|故障诊断|健康检查|自检|怎么了|为什么挂了|有什么问题)')],
  ['logs',entire(query+service+'?的?(?:最近|近期|最新)?的?(?:脱敏|错误|异常)?日志(?:统计|摘要|汇总|情况)?|'+service+'?logs|'+service+'?(?:最近)?(?:有没有报错|有报错吗|有错误吗)')],
  ['repair',entire('(?:恢复|修复|重启)(?:一下|下)?'+service+'?(?:故障)?|'+service+'?(?:故障恢复|故障修复|恢复|修复|重启|repair)')]
]
function intent(text) {
  if (text.length>100 || /[\p{Cc}\p{Cf}]/u.test(text)) return
  const phrase=text.trim().toLowerCase().replaceAll(' ','').replace(/[。！？!?]$/,'')
    .replace(/^(?:麻烦|请问|请|能否|可以)?(?:帮我|帮忙)?/,'')
  const op=intents.find(([,pattern])=>pattern.test(phrase))?.[0]
  // A question about permission to restart is not a request to start.
  if ((op==='repair' || op==='diagnoseRepair') && /[?？]|请问|能否|可以/.test(text)) return
  return op
}

function exact(row,keys) {
  return row && typeof row==='object' && !Array.isArray(row) &&
    Object.keys(row).length===keys.length && keys.every(key=>Object.hasOwn(row,key))
}

async function call(file,op) {
  if (adapter()!==file) throw refuse()
  const {stdout,stderr}=await execute(file,[op],{
    cwd:'/',shell:false,timeout:op==='repair'?80000:30000,killSignal:'SIGKILL',maxBuffer:1024,
    env:{HOME:os.homedir(),PATH:'/usr/bin:/bin',LC_ALL:'C'}
  })
  if (stderr || !/^\{[^\r\n]*\}\r?\n?$/.test(stdout) || stdout.includes('\\') ||
      (stdout.match(/:/g) || []).length!==4) throw Error()
  const row=JSON.parse(stdout)
  if (!exact(row,['state','busy','errorCount','action']) || typeof row.state!=='string' ||
      !Object.hasOwn(states,row.state) || ![true,false,null].includes(row.busy) ||
      !(row.errorCount===null || Number.isSafeInteger(row.errorCount) && row.errorCount>=0 && row.errorCount<=200) ||
      !(op==='repair'?['none','started','denied','cooldown']:['none']).includes(row.action)) throw Error()
  return row
}

function summary(row,op) {
  const busy=row.busy===null?'任务状态未知':row.busy?'有任务或操作进行中':'无在途任务'
  const errors=row.errorCount===null?'暂无可靠错误统计':'错误记录 '+row.errorCount+' 条'
  return 'Runner '+states[row.state]+'，'+busy+'。'+(op==='status'?'':errors+'。')
}

// The fixed endpoint owns the cross-process lock, cooldown and final idle
// check. Reserve locally before awaiting I/O, including lost repair receipts.
let repairing=false,nextRepair=0
export function runnerCard(result) {
  if (result.includes('未执行恢复。')) return {status:'done',title:'Runner 检查结束，未执行恢复'}
  if (result===denied) return {status:'failed',title:'Runner 请求未受理'}
  if (result.endsWith(uncertain)) return {status:'failed',title:'Runner 结果未确认'}
  if (result.endsWith(cooldown) || result.includes('未获许可') || result.includes('正在进行，请勿重复'))
    return {status:'failed',title:'Runner 恢复未执行'}
  return {status:'done',title:'Runner 处理结果'}
}

async function repair(file,probe='status') {
  if (repairing) return '已有 Runner 恢复检查正在进行，请勿重复操作。'
  if (Date.now()<nextRepair) return cooldown
  repairing=true
  try {
    // Both probes call observe(). The endpoint rechecks state under its repair lock.
    const before=await call(file,probe)
    const report=probe==='diagnose'?summary(before,probe):''
    if (before.state!=='failed' || before.busy!==false)
      return summary(before,probe)+'未执行恢复。仅在确认故障且无任务时允许恢复。'
    nextRepair=Date.now()+300000
    return report+await recover(file)
  } finally { repairing=false }
}

async function recover(file) {
  const after=await call(file,'repair')
  if (after.action==='cooldown') return cooldown
  if (after.action==='none' && after.state==='active') return 'Runner 已在运行，未执行恢复。'
  if (after.action==='denied') return 'Runner 恢复未获许可，请联系管理员。'
  if (after.action==='started' && after.state==='active' && after.busy===false)
    return 'Runner 已恢复，服务运行中。'
  return uncertain
}

export async function runFeishuRunner(payload) {
  if (!exact(payload,['requestId','presetPrompt','text'])) throw refuse()
  const {requestId,presetPrompt,text}=payload
  if (typeof requestId!=='string' || !/^[a-f0-9]{64}$/.test(requestId) ||
      typeof presetPrompt!=='string' || !presetPrompt.trim() || presetPrompt.length>400 || presetPrompt.includes('\0') ||
      typeof text!=='string' || !text.trim() || text.length>4000) throw refuse()
  const file=adapter()
  if (!file) throw refuse()
  const op=intent(text)
  if (!op) return {requestId,text:denied}
  try {
    if (op==='diagnoseRepair') return {requestId,text:await repair(file,'diagnose')}
    return {requestId,text:op==='repair'?await repair(file):summary(await call(file,op),op)}
  } catch { return {requestId,text:uncertain} }
}
