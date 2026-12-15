import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { ensureDashboardServer, stopDashboardServer } from '../context-dock-plugin/src/dashboard-server.mjs'

test('dashboard reload drops keep-alive and unfinished requests and immediately reuses its port', {timeout:4000}, async t=>{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'dashboard-'))
  const previous = process.env.CONTEXT_DOCK_VAULT
  process.env.CONTEXT_DOCK_VAULT = dir
  const agent = new http.Agent({keepAlive:true})
  t.after(()=>{
    stopDashboardServer()
    agent.destroy()
    if (previous === undefined) delete process.env.CONTEXT_DOCK_VAULT
    else process.env.CONTEXT_DOCK_VAULT = previous
    fs.rmSync(dir,{recursive:true,force:true})
  })
  const {url,port} = await ensureDashboardServer({preferredPort:0})
  const [response] = await once(http.get(url,{agent}),'response')
  assert.equal(response.statusCode,200)
  const idle = response.socket
  response.resume()
  await once(response,'end')
  assert.equal(idle.destroyed,false)
  // Modern Node closes idle sockets on close() too. A partial upload requires closeAllConnections().
  const upload = net.connect(port,'127.0.0.1')
  t.after(()=>upload.destroy())
  await once(upload,'connect')
  upload.write('POST /api/request HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{')
  const closed = Promise.all([idle,upload].map(socket=>new Promise(resolve=>socket.once('close',resolve))))
  upload.on('error',err=>assert.equal(err.code,'ECONNRESET'))
  stopDashboardServer()
  assert.equal((await ensureDashboardServer({preferredPort:port})).port,port)
  for (const method of ['GET','HEAD']) {
    const res = await fetch(url,{method,signal:AbortSignal.timeout(1000)})
    assert.equal(res.status,200)
    assert.match(res.headers.get('content-type'),/^text\/html/)
    assert.equal((await res.text()).length===0,method==='HEAD')
  }
  await closed
})

test('Orca contributes only ContextDock MCP, dashboard is an independent service',()=>{
  const manifest=JSON.parse(fs.readFileSync(new URL('../context-dock-plugin/orca-plugin.json',import.meta.url)))
  assert.equal(manifest.execution,'declarative')
  assert.equal(manifest.main,undefined)
  assert.deepEqual(Object.keys(manifest.contributes),['mcpServers'])
  assert.equal(manifest.contributes.mcpServers[0].name,'context_dock')
})
