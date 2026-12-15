import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

const origin = 'https://hzpj.sealoshzh.site'
const tools = ['hzpj_whoami','hzpj_list_projects','hzpj_list_my_work_items']
export const overviewAction = 'mindflow.hzpjOverview'

// Only the local Dashboard may trigger this read. Never forward it to the Hub.
export async function hzpjOverview(req, {read = readFile, request = fetch} = {}) {
  const {remoteAddress,localPort} = req.socket
  const {host,origin:source} = req.headers
  if (remoteAddress!=='127.0.0.1' || !['127.0.0.1:'+localPort,'localhost:'+localPort].includes(host) ||
      source!=='http://'+host || Object.keys(req.headers).some(k=>k==='forwarded' || k.startsWith('x-forwarded-'))) {
    throw Object.assign(Error('仅限本机 Dashboard 访问 HZPJ'),{statusCode:403})
  }

  let token
  try {
    const {bots} = JSON.parse(await read(join(homedir(),'.config','hzpj','orca-bridges.json'),'utf8'))
    const matches = bots.filter(b=>b?.botName==='HZPJ个人助手' && b.apiUrl===origin)
    if (matches.length===1 && typeof matches[0].token==='string') token=matches[0].token.trim()
  } catch { /* Never propagate file paths or parser excerpts. */ }
  if (!token) throw Error('请检查本机 HZPJ个人助手配置，需唯一匹配指定服务且令牌非空')

  const signal = AbortSignal.timeout(15000)
  const invalid = 'HZPJ 返回的数据格式异常'
  class OverviewError extends Error {}
  async function call(name) {
    const id = tools.indexOf(name)+1
    if (!id) throw Error()
    const response = await request(origin+'/api/v1/mcp',{
      method:'POST',redirect:'error',signal,
      headers:{Authorization:'Bearer '+token,'Content-Type':'application/json',Accept:'application/json, text/event-stream'},
      body:JSON.stringify({jsonrpc:'2.0',id,method:'tools/call',params:{name,arguments:{}}})
    }).catch(()=>{ throw new OverviewError('HZPJ 服务连接失败，请检查网络') })
    if (!response.ok) {
      throw new OverviewError([401,403].includes(response.status) ? 'HZPJ 授权失败，请检查个人助手权限' : 'HZPJ 服务暂不可用')
    }
    const reply = await response.json()
    if (reply.jsonrpc!=='2.0' || reply.id!==id) throw Error()
    if (reply.error || reply.result?.isError) {
      throw new OverviewError('HZPJ 读取失败，请检查个人助手权限')
    }
    const content = reply.result.content
    if (content.length!==1 || content[0].type!=='text') throw Error()
    return JSON.parse(content[0].text)
  }
  function field(value) {
    if (typeof value!=='string' || !value.trim() || value.includes(token)) throw Error()
    return value
  }
  try {
    const {actor} = await call(tools[0])
    if (actor?.accountType!=='human') {
      throw new OverviewError('HZPJ 个人助手必须绑定人类账号')
    }
    const name = field(actor.name)
    const [accessible,work] = await Promise.all([
      call(tools[1]).then(rows=>rows.map(({id,name})=>({id:field(id),name:field(name)}))).catch(()=>null),
      call(tools[2])
    ])
    const items = work.map(({project,wiNumber,title,status})=>({
      projectId:field(project.id),projectName:field(project.name),
      wiNumber:field(wiNumber),title:field(title),status:field(status)
    }))
    const projects = accessible ?? [...new Map(items.map(({projectId:id,projectName:name})=>[id,{id,name}])).values()]
    return {name,projects,items}
  } catch (error) {
    if (signal.aborted) throw Error('HZPJ 读取超时，请稍后重试')
    throw Error(error instanceof OverviewError ? error.message : invalid)
  }
}
