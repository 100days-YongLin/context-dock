import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import fs from 'node:fs'

function panel() {
  const pages = ['a','b','c'].map(id=>({id}))
  const ui = {snap:{pages,activePageId:'a'}}
  const requests = [], elements = {stage:{},'project-loading':{},'canvas-plane':{}}
  const noop = ()=>{}
  const context = vm.createContext({
    ui,byId:key=>elements[key],closePopMenu:noop,closeInspector:noop,
    resetViewport:noop,renderAll:noop,renderChrome:noop,showToast:noop,
    callHub:(_,input)=>new Promise((resolve,reject)=>requests.push({input,resolve,reject}))
  })
  for (const name of ['projects','canvas']) {
    const source = fs.readFileSync(new URL('../mindflow-ui/'+name+'.js',import.meta.url),'utf8')
    vm.runInContext(name==='canvas'?source.split('  function resolveSelectedNodeInPage')[0]:source,context)
  }
  return {context,requests,elements}
}
const tick = ()=>new Promise(resolve=>setImmediate(resolve))

test('tabs paint synchronously, skip intermediate saves, and ignore older selections',async()=>{
  const {context:c,requests}=panel()
  c.selectPage('b')
  assert.equal(c.activePage().id,'b')
  c.selectPage('a')
  c.selectPage('c')
  assert.equal(c.activePage().id,'c')
  requests[0].resolve({activePageId:'b'})
  await tick()
  assert.deepEqual(requests.map(r=>r.input.pageId),['b','c'])
  c.ui.snap.activePageId='b'
  assert.equal(c.activePage().id,'c')
  requests[1].resolve({})
  await tick()
})

test('opening a new project can be superseded or rolled back on failure',async()=>{
  const {context:c,requests,elements}=panel()
  const item={host:'mac',dir:'/d',label:'D',project:{title:'D',workDir:'/d'}}
  c.openProject(item)
  assert.equal(elements.stage.inert,true)
  c.selectPage('c')
  requests[0].resolve({activePageId:'d'})
  await tick()
  assert.equal(c.activePage().id,'c')
  requests[1].resolve({})
  await tick()
  c.openProject(item)
  requests[2].reject(Error('offline'))
  await tick()
  assert.equal(elements.stage.inert,false)
  assert.equal(c.activePage().id,'c')
})

test('project list joins by session ID, retaining manual tasks, branches and same-title chats',()=>{
  const page={workDir:'/repo',projectHost:'mac',nodes:[
    {id:'manual',title:'same'},
    {id:'child',parentId:'manual',orcaSessionId:'linked',title:'renamed'}
  ]}
  const session={host:'mac',workDir:'/repo',title:'same',orcaSessionId:'other'}
  const ui={snap:{catalog:{projects:[]},orcaSessions:[
    {...session,orcaSessionId:'linked'},session,session,
    {...session,host:'mini',orcaSessionId:'foreign'}
  ]}}
  const c=vm.createContext({ui})
  vm.runInContext(fs.readFileSync(new URL('../mindflow-ui/sessions.js',import.meta.url),'utf8'),c)
  const rows=c.projectEntries(page)
  assert.equal(rows.length,3)
  assert.equal(rows[0].node.id,'manual')
  assert.equal(rows[1].node.parentId,'manual')
  assert.equal(rows[1].session.orcaSessionId,'linked')
  assert.equal(rows[1].node.title,'renamed')
  assert.equal(rows[2].unlinked,true)
  assert.equal(page.nodes.length,2)
  page.nodes.push({id:'imported',orcaSessionId:'other'})
  assert.equal(c.projectEntries(page).length,3)
  assert.ok(!c.projectEntries(page).some(r=>r.unlinked))
})

test('desk indexes unopened workspaces without creating pages and tracks unread per device',()=>{
  const project={id:'repo',hostId:'mac',workDir:'/repo',title:'repository'}
  const session={host:'mac',workDir:'/repo',title:'chat',orcaSessionId:'s',messageVersion:'v1'}
  const ui={snap:{catalog:{projects:[project,{...project,hostId:'mini'}]},pages:[],
    orcaSessions:[session,{...session,host:'mini'}]}}
  const badge={}
  const c=vm.createContext({ui,byId:()=>badge,document:{hidden:true}})
  for (const name of ['projects','sessions','desk']) {
    vm.runInContext(fs.readFileSync(new URL('../mindflow-ui/'+name+'.js',import.meta.url),'utf8'),c)
  }
  c.trackChanges()
  assert.equal(c.deskEntries().length,2)
  assert(badge.hidden)
  session.messageVersion='v2'
  c.trackChanges()
  const unread=c.deskEntries().filter(r=>r.unread)
  assert.equal(unread.length,1)
  assert.equal(unread[0].item.host,'mac')
  assert.equal(badge.textContent,1)
  assert.equal(ui.snap.pages.length,0)
})
