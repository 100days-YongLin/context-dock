import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {resolveCodexBin} from './direct-codex-path.mjs'

const macSystemBins=new Set(['/usr/local/bin','/opt/homebrew/bin','/usr/bin','/bin','/usr/sbin','/sbin'])

function searchPath() {
  const dirs=(process.env.PATH || '').split(path.delimiter).filter(dir=>path.isAbsolute(dir))
  if (process.platform==='darwin') {
    const home=process.env.HOME || os.homedir()
    const userBins=['.local/bin','.npm-global/bin'].map(bin=>path.join(home,bin)).filter(dir=>path.isAbsolute(dir))
    // launchd's system-only PATH can hide the user's working npm install
    // behind a stale /usr/local/bin/codex. Preserve explicitly configured
    // search orders, including custom worker wrappers and version managers.
    if (dirs.every(dir=>macSystemBins.has(dir))) dirs.unshift(...userBins)
    else dirs.push(...userBins)
  }
  return [...new Set(dirs)]
}

export function executable(name) {
  if (name==='codex') return resolveCodexBin()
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
  delete env.MINDFLOW_WORKER_PROJECTS
  delete env.MINDFLOW_TOKEN
  delete env.MINDFLOW_MCP_SOCKET
  for (const key of Object.keys(env)) {
    if (/^(ORCA_|CODEX_(THREAD|TURN|SESSION|INTERNAL|MANAGED|SANDBOX|SHELL|APP_SERVER|ORIGINATOR)|ANTIGRAVITY_(SOURCE|CONVERSATION|SESSION)|CONTEXT_DOCK_(NODE|WORKSPACE|TAB|SESSION))/.test(key)) delete env[key]
  }
  return env
}
