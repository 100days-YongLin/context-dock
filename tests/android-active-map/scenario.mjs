// Use the real cloud projection. Duplicate IDs deliberately span projects.
import assert from 'node:assert/strict'
import {cloudAction} from '../../context-dock-plugin/src/mobile-cloud.mjs'

const now=Date.now()
const session={allPages:true,pageId:'A',device:{id:'fixture',hash:'a'.repeat(64),sent:new Set()}}
const lines=[]
for (const version of ['base','shifted']) {
  const shifted=version==='shifted'
  const snap={pages:[],customGroups:[],tabOrders:{groups:[]},tabGroups:{},activePageId:'A'}
  for (const [id,group,title] of [['A','研发','需求调研'],['B','交付','发布准备']]) {
    const task=(key,label,state,props={})=>({id:key,title:label,liveState:state,agent:'codex',runtime:'direct',
      orcaSessionId:'sid-'+id+'-'+key,createdAt:now-7200000,updatedAt:now,...props})
    const nodes=[task('root',title,'idle'),task('shared','核对清单',id==='A'?(shifted?'done':'working'):'waiting',
      {parentId:'root',hasPendingQuestion:id==='B'})]
    if (id==='A' && shifted) nodes.unshift(task('new','新增校验','working'))
    if (id==='B') nodes.push(task('pack','归档说明','working',{parentId:'root'}))
    snap.pages.push({id,title,customPage:true,nodes})
    snap.customGroups.push({id,title:group})
    snap.tabGroups['page:'+id]='custom:'+id
    snap.tabOrders.groups.push('group:custom:'+id)
  }
  for (const pageId of ['A','B']) {
    const view=await cloudAction(session,{name:'mindflow.getSnapshot',input:{pageId}},async op=>{
      assert.equal(op,'mindflow.getSnapshot')
      return snap
    })
    assert.deepEqual(view.pages.map(p=>p.id),[pageId])
    assert.equal(view.activeOverview.count,shifted?3:2)
    assert.deepEqual(view.activeOverview.parts.map(p=>p.nodes.find(n=>n.id==='shared').orcaSessionId),
      ['sid-A-shared','sid-B-shared'])
    lines.push('case "'+version+pageId+'":return '+JSON.stringify(JSON.stringify(view))+';')
  }
}
console.log('package app.mindflow.mobile; final class Scenario {static String data(String key){ switch(key){')
console.log(lines.join('\n'))
console.log('default:throw new AssertionError(key);}}}')
