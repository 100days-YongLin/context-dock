#!/usr/bin/env node
// Configures context-dock-plugin/orca-plugin.json MCP server path for the current machine checkout.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '..')
const manifestPath = path.join(repoRoot, 'context-dock-plugin', 'orca-plugin.json')
const mcpScriptPath = path.join(repoRoot, 'context-dock-plugin', 'src', 'mcp-server.mjs')
const nodePath = process.execPath

const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
manifest.contributes.mcpServers = [
  {
    name: 'context_dock',
    command: nodePath,
    args: [mcpScriptPath]
  }
]
fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8')
console.log(`Configured ContextDock MCP server: ${nodePath} ${mcpScriptPath}`)
