#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {isDeepStrictEqual} from 'node:util'

export const root=fileURLToPath(new URL('../',import.meta.url))
export const plugin=path.join(root,'context-dock-plugin')
export const manifestPath=path.join(plugin,'orca-plugin.json')
export const script=path.join(plugin,'src','mcp-server.mjs')
export const template=JSON.parse(fs.readFileSync(new URL('./orca-plugin.template.json',import.meta.url),'utf8'))

// Keep the source directory and hence the vault/mount root stable. Never rewrite
// an approved manifest just because the user's current shell picked another Node.
export function manifestFor(node=process.execPath) {
  const m=structuredClone(template)
  Object.assign(m.contributes.mcpServers[0],{command:node,args:[script]})
  return m
}

export function currentManifest() {
  const stat=fs.lstatSync(manifestPath,{throwIfNoEntry:false})
  if (!stat) return null
  let m
  if (stat.isFile()) {
    try { m=JSON.parse(fs.readFileSync(manifestPath,'utf8')) } catch {}
  }
  const node=m?.contributes?.mcpServers?.[0]?.command
  if (typeof node!=='string' || !path.isAbsolute(node) || !isDeepStrictEqual(m,manifestFor(node))) {
    throw Error('已有本机清单属于其他路径、已定制或损坏。请先核对、备份并移走 '+manifestPath+' 后重试，不会自动覆盖。')
  }
  try {fs.accessSync(node,fs.constants.X_OK)} catch {
    throw Error('清单中的 Node 已不可用。请恢复原 Node 或备份并移走 '+manifestPath+' 后重试。')
  }
  return m
}

export function configure() {
  const existing=currentManifest()
  if (existing) return existing
  const m=manifestFor()
  fs.accessSync(script)
  fs.writeFileSync(manifestPath,JSON.stringify(m,null,2)+'\n',{flag:'wx',mode:0o600})
  return m
}

if (process.argv[1] && fs.realpathSync(process.argv[1])===fileURLToPath(import.meta.url)) {
  configure()
  console.log('ContextDock MCP 已配置于 '+manifestPath)
}
