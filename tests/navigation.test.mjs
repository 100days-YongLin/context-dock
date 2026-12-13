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
