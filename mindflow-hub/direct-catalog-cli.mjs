import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
function searchPath() {
  const dirs=(process.env.PATH || '').split(path.delimiter)
  if (process.platform==='darwin') {
    for (const bin of ['.local/bin','.npm-global/bin']) dirs.push(path.join(process.env.HOME || os.homedir(),bin))
  }
  return [...new Set(dirs.filter(dir=>path.isAbsolute(dir)))]
}

export function executable(name) {
  for (const dir of searchPath()) {
    const file=path.join(dir,name)
    try {
      fs.accessSync(file,fs.constants.X_OK)
      if (fs.statSync(file).isFile()) return file
    } catch {}
  }
}

export function cliEnvironment(cwd) {
  // A Worker can itself be running inside an unrelated provider session.
  const env={...process.env,PWD:cwd,PATH:[...searchPath(),path.dirname(process.execPath)].join(path.delimiter)}
  for (const key of Object.keys(env)) {
    if (/^(ORCA_|CODEX_(THREAD|TURN|SESSION|INTERNAL|MANAGED|SANDBOX|SHELL|APP_SERVER|ORIGINATOR)|ANTIGRAVITY_(SOURCE|CONVERSATION|SESSION)|CONTEXT_DOCK_(NODE|WORKSPACE|TAB|SESSION))/.test(key)) delete env[key]
  }
  return env
}
