import {execFile} from 'node:child_process'
import {mkdtemp,readFile,rm,lstat} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {codexVersion} from './direct-catalog-guard.mjs'
import {codexCommands} from './direct-command.mjs'

// The CLI exports an RPC schema, not a slash menu. Only advertise operations
// with a dedicated handler and all required non-experimental methods.
const required={
  goal:['thread/goal/get','thread/goal/set','thread/goal/clear','thread/start','thread/resume','turn/interrupt'],
  status:['thread/read'],compact:['thread/compact/start','thread/resume','turn/interrupt'],
  skills:['skills/list'],model:['model/list','thread/read'],usage:['account/usage/read'],
  mcp:['mcpServerStatus/list'],hooks:['hooks/list'],plugins:['plugin/installed'],help:[]
}

export function schemaCommands(schema) {
  const methods=new Set()
  if (Array.isArray(schema?.oneOf)) for (const variant of schema.oneOf) {
    const method=variant?.properties?.method
    if (typeof method?.const==='string') methods.add(method.const)
    else if (Array.isArray(method?.enum) && method.enum.length===1) methods.add(method.enum[0])
  }
  return codexCommands.filter(name=>required[name]?.every(method=>methods.has(method)))
}

async function generate(file,env,version) {
  const cwd=await mkdtemp(path.join(os.tmpdir(),'mindflow-command-schema-'))
  try {
    await new Promise((resolve,reject)=>{
      const child=execFile(file,['app-server','generate-json-schema','--out',cwd],
        {cwd,timeout:5000,killSignal:'SIGKILL',maxBuffer:65536,
          env:{PATH:env.PATH,HOME:cwd,CODEX_HOME:cwd,PWD:cwd}},
        error=>error?reject(error):resolve())
      child.stdin?.end()
    })
    const json=path.join(cwd,'ClientRequest.json')
    const stat=await lstat(json)
    if (!stat.isFile() || stat.size>4*1024*1024 || codexVersion(file)!==version) return ['help']
    return schemaCommands(JSON.parse(await readFile(json,'utf8')))
  } finally { await rm(cwd,{recursive:true,force:true}) }
}

let cached
// Ordinary turns may reuse the device probe but must never wait on schema generation.
export function cachedCodexCommands(file) {
  if (cached?.file===file && cached.names && cached.until>Date.now() && cached.version===codexVersion(file))
    return [...cached.names]
}

export async function discoverCodexCommands(file,env) {
  const version=codexVersion(file)
  if (!version) return ['help']
  if (cached?.version!==version || cached.file!==file || cached.until<=Date.now()) {
    const entry=cached={version,file,until:Infinity}
    entry.pending=generate(file,env,version).catch(()=>['help']).then(names=>{
      entry.names=names
      entry.until=Date.now()+(names.length===1?30000:300000)
      return names
    })
  }
  return [...await cached.pending]
}
