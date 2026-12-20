import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {fileURLToPath} from 'node:url'

// Match only the current Dashboard header on a raw user turn. Context,
// previous turns, pasted fragments and slash commands never opt in.
const header='【后台浏览器 · 仅本轮】\n仅使用 mindflow_browser Playwright MCP 的独立无头浏览器，不接管现有窗口。工具不可用时停止，禁止回退到日常 Chrome、现有浏览器窗口或 Orca 电脑操控。未登录时停止并提示我。如已成功打开浏览器，任务结束时调用 browser_close 释放配置。\n'

function checkedLauncher() {
  const bundled=path.basename(path.dirname(fileURLToPath(import.meta.url)))==='src'
  const source=fileURLToPath(new URL(bundled?'../../scripts/browser-mcp.mjs':'../scripts/browser-mcp.mjs',import.meta.url))
  const root=path.join(os.homedir(),'.local/share/mindflow-browser')
  // Pin the same release as scripts/browser-mcp.mjs. Never pick an older installed version.
  const base=path.join(root,'v0.0.87')
  for (const dir of [root,base]) {
    const st=fs.lstatSync(dir)
    if (!st.isDirectory() || st.uid!==process.getuid() || (st.mode&0o777)!==0o700) throw Error()
  }
  const launcher=path.join(base,'browser-mcp.mjs')
  for (const name of [launcher,path.join(base,'verified.sha256')]) {
    const st=fs.lstatSync(name)
    if (!st.isFile() || st.uid!==process.getuid() || (st.mode&0o077)) throw Error()
  }
  if (!/^[a-f0-9]{64}$/.test(fs.readFileSync(path.join(base,'verified.sha256'),'utf8')) ||
      !fs.readFileSync(source).equals(fs.readFileSync(launcher)) ||
      fs.lstatSync(path.join(base,'session/profile/SingletonLock'),{throwIfNoEntry:false})) throw Error()
  return launcher
}

export function backgroundBrowserReady() {
  try { checkedLauncher(); return true } catch { return false }
}

// The Worker receives an explicit one-turn choice, never a prompt inferred
// from a transferred session. Reuse the Dashboard policy and launcher checks.
export function backgroundBrowserTurn(text) {
  const raw=header+text
  if (!browserConfig(raw).mindflow_browser.enabled) throw Error('请提供后台浏览器任务')
  return raw
}

export function browserConfig(rawPrompt) {
  if (typeof rawPrompt!=='string' || !rawPrompt.startsWith(header) ||
      !rawPrompt.slice(header.length).replace(/^[ \t]*>.*$/gm,'').trim()) {
    // A previous Orca installation may have registered this server globally.
    return {mindflow_browser:{enabled:false,command:process.execPath,args:[]}}
  }
  try {
    return {mindflow_browser:{enabled:true,required:true,command:process.execPath,args:[checkedLauncher(),'--serve']}}
  } catch {
    throw Error('专用后台浏览器未就绪或被占用，请在本机重新准备并关闭登录窗口')
  }
}
