import {AsyncLocalStorage} from 'node:async_hooks'
import {fork} from 'node:child_process'
import {once} from 'node:events'
import {mkdtempSync,rmdirSync} from 'node:fs'
import {createServer,connect} from 'node:net'
import os from 'node:os'
import path from 'node:path'
import {fileURLToPath} from 'node:url'

// directSend returns before the provider finishes. Scope credentials to its
// asynchronous turn, never a process-global route or a serialized job.
const workerHub=new AsyncLocalStorage()
export const nativeWorker=()=>workerHub.getStore()?.nativeCodex===true
export const withWorkerHub=(config,run)=>workerHub.run(config,run)
const entry=fileURLToPath(import.meta.url)

// The provider starts only a stdio forwarder. The actual MCP process is
// forked by the Worker and receives its pinned Hub over private Node IPC.
export async function workerMcp(mcp,env,cwd) {
  const config=workerHub.getStore()
  if (!config) return
  if (config.nativeCodex) throw Error('隔离接手不提供本机 MCP')
  const tmp=os.tmpdir()
  // Darwin limits a Unix socket path to 103 bytes. mkdtemp creates a private directory.
  const dir=mkdtempSync(path.join(Buffer.byteLength(tmp)>75?'/tmp':tmp,'mf-mcp-'))
  const socketPath=path.join(dir,'stdio')
  const sockets=new Set()
  const server=createServer({allowHalfOpen:true},socket=>{
    sockets.add(socket)
    socket.on('error',()=>socket.destroy())
    let child
    try {
      child=fork(mcp.args[0],['--worker-hub'],{
        cwd,env,execArgv:[],stdio:['pipe','pipe','ignore','ipc']
      })
    } catch {
      sockets.delete(socket)
      socket.destroy()
      return
    }
    const fail=()=>socket.destroy()
    const timer=setTimeout(fail,10000)
    timer.unref()
    socket.on('close',()=>{
      sockets.delete(socket)
      clearTimeout(timer)
      child.kill()
    })
    child.on('error',fail)
    if (!child.stdin || !child.stdout) return fail()
    child.stdin.on('error',fail)
    child.stdout.on('error',fail)
    child.on('close',()=>socket.end())
    // An outdated MCP must never execute requests against a local graph.
    child.once('message',ready=>{
      if (ready!=='worker-hub-ready' || socket.destroyed) return fail()
      clearTimeout(timer)
      child.send(config,error=>{if (error) fail()})
      socket.pipe(child.stdin)
      child.stdout.pipe(socket)
    })
  })
  function close() {
    for (const socket of sockets) socket.destroy()
    server.close(()=>{try {rmdirSync(dir)} catch {}})
  }
  try {
    server.on('error',()=>{for (const socket of sockets) socket.destroy()})
    server.listen(socketPath)
    await once(server,'listening')
    return {close,mcp:{...mcp,args:[entry],env:{...mcp.env,MINDFLOW_MCP_SOCKET:socketPath}}}
  } catch (error) {
    close()
    throw error
  }
}

if (process.argv[1] && path.resolve(process.argv[1])===entry) {
  if (!process.env.MINDFLOW_MCP_SOCKET) process.exit(1)
  const socket=connect({path:process.env.MINDFLOW_MCP_SOCKET})
  socket.on('error',()=>{process.exitCode=1})
  socket.on('close',()=>process.stdin.destroy())
  process.stdin.pipe(socket).pipe(process.stdout)
}
