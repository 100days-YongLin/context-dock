export const nativeCommands=['goal','status','compact','skills','model','usage','help']

export const codexCommands=[...nativeCommands,'mcp','hooks','plugins']

export function unsupported() {
  return Object.assign(Error('当前引擎未提供该原生指令或参数，未发送给模型。'),{code:'DIRECT_COMMAND_UNSUPPORTED'})
}

export function parseCommand(raw) {
  if (raw==null || raw==='') return
  if (typeof raw!=='string' || /[\r\n\0]/.test(raw)) throw unsupported()
  const match=/^\/([a-z]+)(?:[ \t]+(.*))?$/.exec(raw)
  if (!match || !codexCommands.includes(match[1])) throw unsupported()
  const arg=match[2]?.trim() || ''
  if (arg && match[1]!=='goal') throw unsupported()
  return {name:match[1],arg,raw}
}
