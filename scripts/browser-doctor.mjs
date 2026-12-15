import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import {spawn,execFileSync} from 'node:child_process'
import {createInterface} from 'node:readline'
import {once} from 'node:events'
import {randomUUID} from 'node:crypto'
import assert from 'node:assert/strict'

export function fixture() {
  return http.createServer((req,res)=>{
    res.setHeader('Content-Type','text/html; charset=utf-8')
    res.setHeader('Cache-Control','no-store')
    res.end(`<!doctype html><title>MindFlow local test</title>
      <label>Sample<input id="sample"></label><button id="save">Save sample</button><h1 id="result"></h1>
      <script>
      const key=location.pathname
      result.textContent=localStorage.getItem(key)||"empty"
      save.onclick=()=>{result.textContent='saved-'+sample.value;localStorage.setItem(key,result.textContent)}
      </script>`)
  })
}

// One standards-based newline-delimited JSON-RPC stdio session, requests serialized.
async function client(launcher,fn) {
  const proc=spawn(process.execPath,[launcher,'--probe'],{stdio:['pipe','pipe','inherit']})
  const closed=once(proc,'close')
  const lines=createInterface({input:proc.stdout})[Symbol.asyncIterator]()
  let id=0
  const write=msg=>proc.stdin.write(JSON.stringify({jsonrpc:'2.0',...msg})+'\n')
  const request=async(method,params={})=>{
    write({id:++id,method,params})
    const timer=setTimeout(()=>proc.kill(),30000)
    try {
      for (;;) {
        const line=await lines.next()
        if (line.done) throw Error('MCP disconnected')
        const msg=JSON.parse(line.value)
        if (msg.id!==id) continue
        if (msg.error) throw Error(msg.error.message)
        return msg.result
      }
    } finally {clearTimeout(timer)}
  }
  const call=async(name,args={})=>{
    const result=await request('tools/call',{name,arguments:args})
    const text=result.content.map(x=>x.text).join('\n')
    if (result.isError || text.includes('### Error')) throw Error(text.slice(0,600))
    return text
  }
  try {
    await request('initialize',{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'mindflow-doctor',version:'1'}})
    write({method:'notifications/initialized'})
    const names=(await request('tools/list')).tools.map(x=>x.name)
    assert.ok(names.includes('browser_close') && !names.includes('browser_run_code_unsafe'))
    await fn(call)
    await call('browser_close')
  } finally {
    proc.stdin.end()
    const timer=setTimeout(()=>proc.kill(),5000)
    try {await closed} finally {clearTimeout(timer)}
  }
}
export async function doctor(launcher,{quiet=false}={}) {
  const server=fixture()
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  const token=randomUUID()
  const url='http://127.0.0.1:'+server.address().port+'/'+token
  const profile=path.join(path.dirname(launcher),'probe/profile')
  const lock=path.join(profile,'SingletonLock')
  try {
    await client(launcher,async call=>{
      await call('browser_navigate',{url})
      const pid=fs.readlinkSync(lock).split('-').pop()
      assert.match(pid,/^\d+$/)
      const cmd=execFileSync('/bin/ps',['-p',pid,'-o','command='],{encoding:'utf8'})
      assert.ok(cmd.includes('--user-data-dir='+profile) && cmd.includes(path.dirname(launcher)+'/browsers/'),'非独立浏览器')
      assert.ok(cmd.includes('--headless') && cmd.includes('--disable-extensions=true'),'无头或扩展隔离未生效')
      assert.ok(!/--no-sandbox|--remote-debugging-port|--load-extension/.test(cmd),'浏览器隔离参数异常')
      const snap=await call('browser_snapshot')
      const ref=role=>{
        const id=snap.match(new RegExp(role+'.*?ref=([a-z0-9]+)'))?.[1]
        assert.ok(id,'Missing '+role)
        return id
      }
      await call('browser_type',{target:ref('textbox'),text:token})
      await call('browser_click',{target:ref('button')})
      assert.ok((await call('browser_snapshot')).includes('saved-'+token))
      await assert.rejects(client(launcher,other=>other('browser_navigate',{url})),/already in use/)
      assert.ok((await call('browser_snapshot')).includes('saved-'+token))
    })
    assert.ok(!fs.lstatSync(lock,{throwIfNoEntry:false}),'browser_close 未释放配置')
    await client(launcher,async call=>{
      await call('browser_navigate',{url})
      assert.ok((await call('browser_snapshot')).includes('saved-'+token),'重启后未读到自检数据')
    })
    if (!quiet) console.log('通过：无头隔离、配置互斥、回环网页打开、填写、点击、回读、关闭与进程重启持久化')
  } finally {server.close()}
}
