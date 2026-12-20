// Produce the same directory the relay sends. Do not add Android-only group fields.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import {cloudAction} from '../../context-dock-plugin/src/mobile-cloud.mjs'

const pc=vm.runInNewContext(fs.readFileSync(new URL('../../mindflow-ui/projects.js',import.meta.url),'utf8')+'\nprojectGroups')
const device={id:'fixture',hash:'a'.repeat(64),sent:new Set()}
const session={allPages:true,pageId:'A2',device}
async function project(version) {
  const narrow=version==='narrow'
  const pages=[],customGroups=[],tabGroups={},tabLabels={},tabOrders={groups:[]}
  function group(id,title,tabs) {
    const key='custom:'+id
    tabOrders.groups.push('group:'+key)
    customGroups.unshift({id,title})
    const order=tabOrders['items:'+key]=[]
    for (const [page,label] of tabs) {
      if (version==='pruned' && page==='A2') continue
      pages.unshift({id:page,title:'内部'+page,nodes:[],customPage:true})
      tabGroups['page:'+page]=key
      tabLabels['page:'+page]=label
      order.push('page:'+page)
    }
  }
  const alpha=[['A1','设计稿'],['A2','调研'],['A3','复盘']]
  if (narrow) for (let i=4;i<=12;i++) alpha.push(['A'+i,'研究画布'+i])
  group('alpha','研发',alpha)
  group('beta','交付',[['B1','清单'],['B2','调研']])
  if (narrow) for (let i=3;i<=10;i++) group('g'+i,'项目分组'+i,[['C'+i,'项目画布'+i]])
  if (version==='groupOnly') tabLabels['group:custom:alpha']='仅组名变更'
  if (version==='renamed') {
    tabLabels['group:custom:alpha']='新版研发'
    tabLabels['page:A1']='新版设计'
    tabOrders.groups.reverse()
    tabOrders['items:custom:alpha'].reverse()
  }
  customGroups.push({id:'empty',title:'未授权空组'})
  const snap={pages,customGroups,tabGroups,tabLabels,tabOrders}
  const view=await cloudAction(session,{name:'mindflow.getSnapshot',input:{pageId:'B1'}},async name=>{
    assert.equal(name,'mindflow.getSnapshot')
    return snap
  })
  assert.deepEqual(view.pages.map(p=>p.id),['B1'])
  const {canvasIndex,canvasGroups}=view
  assert.equal(canvasGroups.length,narrow?10:2)
  assert.equal(canvasIndex.length,pages.length)
  const expected=Array.from(pc(snap),g=>({title:g.label,pageIds:Array.from(g.items,i=>i.page.id)}))
    .filter(g=>g.pageIds.length)
  assert.deepEqual(canvasGroups.map(({title,pageIds})=>({title,pageIds})),expected)
  assert.deepEqual(canvasGroups.flatMap(g=>g.pageIds),canvasIndex.map(r=>r.id))
  assert.doesNotMatch(JSON.stringify({canvasIndex,canvasGroups}),/内部|custom:|未授权空组|workDir/)
  return {canvasIndex,canvasGroups}
}

console.log('package app.mindflow.mobile; final class DirectoryData {')
for (const key of ['base','narrow','renamed','pruned','groupOnly'])
  console.log('static final String '+key+'='+JSON.stringify(JSON.stringify(await project(key)))+';')
console.log('}')
