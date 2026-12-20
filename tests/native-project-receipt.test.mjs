import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {nativeProjects,workerProjects} from '../mindflow-hub/worker-projects.mjs'
import {correlation} from '../mindflow-hub/direct-delivery-proof.mjs'

test('native mobile probes are read-only and bound to the saved Codex project, SID and proof',t=>{
  const home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'mf-probe-')))
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}))
  t.mock.method(os,'homedir',()=>home)
  const root=path.join(home,'allowed'),store=path.join(home,'.mindflow-direct-v1')
  for(const dir of [root,store]) fs.mkdirSync(dir,{mode:0o700})
  const sid='11111111-1111-8111-8111-111111111111'
  const proof=correlation(sid,null,'mobile:fixture:one')
  const file=path.join(store,sid+'.json')
  const record={version:1,sid,cwd:root,agent:'codex',requests:{[proof.directKey]:'a'.repeat(64)},
    state:'working',active:{pid:99999999},entries:[{role:'user',kind:'message',text:'sample'}]}
  const write=patch=>fs.writeFileSync(file,JSON.stringify({...record,...patch}),{mode:0o600})
  const scope=nativeProjects(workerProjects({demo:root}))
  const query={orcaSessionId:sid,proof,mobileProbe:true}
  write({})
  assert.deepEqual(scope.verifyDelivery(query),{delivery:'unknown',orcaSessionId:sid,proofId:proof.id,mobileSeen:true})
  assert.equal(scope.verifyDelivery({...query,proof:correlation(sid,null,'mobile:fixture:other')}).mobileSeen,false)
  assert.equal(fs.readFileSync(file,'utf8'),JSON.stringify(record))
  const denied={notSent:true}
  assert.throws(()=>scope.verifyDelivery({...query,proof:{...proof,id:'invalid'}}),denied)
  assert.throws(()=>scope.verifyDelivery({...query,orcaSessionId:sid.replace('-8111','-4111')}),denied)
  for (const patch of [{cwd:home},{cwd:path.join(root,'other')},{agent:'antigravity'},{requests:null}]) {
    write(patch)
    assert.throws(()=>scope.verifyDelivery({...query,workDir:root,node:{cwd:root,agent:'codex'}}),denied)
  }
  write({state:'done',active:null})
  assert.equal(scope.verifyDelivery({...query,mobileProbe:false}).delivery,'confirmed')
  fs.renameSync(root,root+'-revoked')
  assert.throws(()=>scope.verifyDelivery(query),denied)
})
