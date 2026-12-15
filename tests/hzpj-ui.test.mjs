import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import {readFileSync} from 'node:fs'

const source=name=>readFileSync(new URL('../mindflow-ui/'+name+'.js',import.meta.url),'utf8')
const items=['a','a','b'].map((projectId,i)=>({
  projectId,projectName:'项目'+projectId,wiNumber:'WI/'+i+' ?#',title:'<私有标题>',status:'待处理'
}))
function setup() {
  const calls=[], page={id:'p',nodes:[{id:'agent'}]}
  const fields={}
  const env=vm.createContext({
    location:{hostname:'127.0.0.1',protocol:'http:'},isOrcaFrame:false,
    ui:{snap:{hubMode:'remote-bridged',pages:[page]}},activePage:()=>page,
    document:{querySelectorAll:()=>[]},modal:{open:true},Event:class {},
    byId:id=>fields[id],formHead:()=>'',formCancel:'',closeModal(){},runUiTask:fn=>fn(),
    openModal(){
      for(const k of ['total','add','refresh','list','project']) fields['hzpj-'+k]={}
      Object.assign(fields['hzpj-list'],{addEventListener(_,fn){this.paint=fn},dispatchEvent(){this.paint()}})
      Object.assign(fields['hzpj-project'],{
        add(option){this.options.push(option)},replaceChildren(){this.options=[]},selectedIndex:0
      })
    },
    Option:class {constructor(text,value){this.text=text;this.value=value}},
    ICONS:{external:'↗',hzpj:'✓'},esc:s=>String(s).replaceAll('<','&lt;'),
    callHub:async(...args)=>{calls.push(args);return {name:'私有姓名',items}},
    resourceMutation:async(...args)=>calls.push(args)
  })
  vm.runInContext(source('hzpj'),env)
  vm.runInContext(source('resources').split('  async function resourceMutation')[0],env)
  return {env,calls,page,fields}
}

test('private overview never leaves local Dashboard, including loopback Hub and Orca frame',async()=>{
  const {env,calls}=setup()
  for(const [hostname,hubMode,frame] of [
    ['remote.test','local',false],['localhost.example','remote-bridged',false],
    ['localhost','standalone',false],['127.0.0.1','local',true],['localhost',undefined,false]
  ]){
    env.location.hostname=hostname
    env.ui.snap.hubMode=hubMode
    env.isOrcaFrame=frame
    await env.refreshHzpj(true)
    assert.equal(env.hzpjCaption('a'),'请在本机打开')
  }
  assert.deepEqual(calls,[])
})

test('one coalesced local read, live grouped counts, empty and disconnected are distinct',async()=>{
  const {env,calls}=setup()
  const first=env.refreshHzpj()
  assert.equal(first,env.refreshHzpj(true))
  await first
  await env.refreshHzpj()
  assert.deepEqual(calls,[['mindflow.hzpjOverview']])
  assert.deepEqual([...env.hzpjGroups(items).keys()],['','a','b'])
  for(const [scope,count] of [['',3],['a',2],['b',1],['empty',0]]) assert.ok(env.hzpjCaption(scope).startsWith(count+' 项'))
  env.callHub=async()=>{throw Error('私有错误')}
  await env.refreshHzpj(true)
  assert.equal(env.hzpjCaption('a'),'未连接 · 点击重试')
  env.callHub=async()=>({items:[]})
  await env.refreshHzpj(true)
  assert.match(env.hzpjCaption(''),/^0 项/)
})

test('picker merges accessible and pending projects by ID and connects zero-item projects after refresh',async()=>{
  const {env,page,calls,fields}=setup()
  const projects=[{id:'a',name:'项目新名'},{id:'c',name:'空项目'}]
  env.callHub=async()=>({name:'私有姓名',projects,items})
  env.openHzpj(page,{taskId:'agent',direction:'downstream'})
  await env.refreshHzpj()
  const select=fields['hzpj-project']
  assert.deepEqual(select.options.map(o=>[o.value,o.text]),[
    ['','我的全部任务 · 3'],['a','项目新名 · 2'],['c','空项目 · 0'],['b','项目b · 1']
  ])
  select.value='c'
  select.onchange()
  env.callHub=async()=>({projects,items:[]})
  await fields['hzpj-refresh'].onclick()
  assert.equal(select.value,'c')
  assert.equal(fields['hzpj-total'].textContent,'0 项待办')
  assert.equal(fields['hzpj-add'].disabled,false)
  await fields['hzpj-add'].onclick()
  assert.deepEqual(JSON.parse(JSON.stringify(calls)),[['p','addResourceNode',{
    resourceType:'hzpj',projectId:'c',title:'空项目',connectToTaskId:'agent',connectDirection:'downstream'
  }]])
})

test('read-only details encode item numbers, escape labels and never render personal rows on cards',async()=>{
  const {env,page}=setup()
  await env.refreshHzpj()
  assert.match(env.hzpjRow(items[0]),/https:\/\/hzpj\.sealoshzh\.site\/wi\/WI%2F0%20%3F%23" target="_blank" rel="noopener noreferrer"/)
  assert.doesNotMatch(env.hzpjRow(items[0]),/<私有标题>/)
  assert.doesNotMatch(env.hzpjRow({...items[0],wiNumber:'..'}),/href/)
  const r={kind:'resource',resourceType:'hzpj',id:'r',projectId:'a',title:'项目a'}
  page.nodes.push(r)
  for(const direction of ['upstream','downstream']){
    page.nodes[0]={id:'agent',[direction+'Ids']:['r']}
    const layout=env.resourceLayout(page)
    assert.equal(layout.edges[0].parentId,direction==='upstream'?'r':'agent')
    assert.match(layout.edges[0].label,/HZPJ/)
    const card=layout.positions.get('agent')[direction][0]
    assert.match(card,/kind-hzpj.*2 项待办/s)
    assert.doesNotMatch(card,/私有|WI\/|待处理/)
  }
})

test('picker writes only project reference, direction and drop position after confirmation',async()=>{
  for(const [direction,projectId] of [['downstream','a'],['upstream','']]){
    const {env,page,calls,fields}=setup()
    const offset={x:110,y:220}
    env.openHzpj(page,{taskId:'agent',direction,offset})
    await env.refreshHzpj()
    assert.deepEqual(calls,[['mindflow.hzpjOverview']])
    const select=fields['hzpj-project']
    select.value=projectId
    select.onchange()
    await fields['hzpj-add'].onclick()
    assert.equal(calls.length,2)
    assert.deepEqual(JSON.parse(JSON.stringify(calls[1])),['p','addResourceNode',{
      resourceType:'hzpj',projectId,title:projectId?'项目a':'我的全部任务',
      connectToTaskId:'agent',connectDirection:direction,offset
    }])
    assert.doesNotMatch(JSON.stringify(env.ui.snap),/私有|WI\/|待处理/)
  }
})
