// Explicit process policy, never selected by an untrusted request or by the Hub's hubMode.
if (/\/(dashboard-server|mcp-server)\.mjs$/.test(process.argv[1] || '') && process.argv.includes('--standalone'))
  process.env.MINDFLOW_STANDALONE='1'
export const standalone=process.env.MINDFLOW_STANDALONE==='1'

export const legacyReadOnly='独立模式下旧 Orca 任务仅供查阅，请新建 Codex 直连任务或接力。'

// Apply before choosing local or remote dispatch. Do not retarget an existing session.
export function standaloneInput(action,input) {
  if (!standalone || !input) return input
  const create=action==='mindflow.mutate' && ['addPage','addNode'].includes(input.op)
  const spawn=action==='mindflow.spawnSubagent'
  const run=action==='mindflow.runNode'
  if (!create && !spawn && !run) return input
  const nested=create && input.payload && typeof input.payload==='object'
  const args=nested?input.payload:input
  if (args.runtime && args.runtime!=='direct') throw Error(legacyReadOnly)
  const next={...args,runtime:'direct'}
  // An explicit engine/model query is resolved by the destination's model catalog.
  if (!run && !args.agent && !(spawn && args.modelQuery && args.modelQuery!=='default')) next.agent='codex'
  return nested?{...input,payload:next}:next
}
