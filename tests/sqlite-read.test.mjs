import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync,spawn} from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {once} from 'node:events'
import {pathToFileURL} from 'node:url'
import {querySqliteJson,execSqliteReadOnlySync,profileDatabase} from '../mindflow-hub/history.mjs'
import {indexOrca} from '../context-dock-plugin/src/orca-index.mjs'
import {readOrcaActiveTabForPath} from '../context-dock-plugin/src/vault-core.mjs'

const sqlite='/usr/bin/sqlite3'
const skip=!fs.existsSync(sqlite)
function fixture(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'中文 Application Support #?% '))
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}))
  return dir
}

test('checkpointed WAL profiles preserve grouping and active tabs across profile switches and read errors',{skip},async t=>{
  const root=fixture(t)
  const env=process.env
  process.env={...env,ORCA_USER_DATA_PATH:root}
  delete process.env.CONTEXT_DOCK_DISABLE_ORCA_DB
  delete process.env.ORCA_PLUGIN_CHECK
  delete process.env.CONTEXT_DOCK_VAULT
  t.after(()=>{process.env=env})
  function seed(id,name) {
    const db=path.join(root,'profiles',id,'profile-state.db')
    fs.mkdirSync(path.dirname(db),{recursive:true})
    execFileSync(sqlite,[db,`
      PRAGMA journal_mode=WAL;
      CREATE TABLE profile_state_documents(domain,payload);
      CREATE TABLE profile_state_document_parts(domain,part_key,payload);
      INSERT INTO profile_state_documents VALUES
        ('projectGroups','[{"id":"g","name":"${name}","tabOrder":2}]'),
        ('repos','[{"id":"repo","projectGroupId":"g","projectGroupOrder":7}]');
      INSERT INTO profile_state_document_parts VALUES
        ('workspaceSession','["unifiedTabs","repo::/project"]','[{"id":"structured-agent-session-${id}","contentType":"agent-session"}]');
      PRAGMA wal_checkpoint(TRUNCATE);`])
    for (const suffix of ['-wal','-shm']) if (fs.existsSync(db+suffix)) fs.unlinkSync(db+suffix)
    return db
  }
  const db=seed('local-default','优儿业务')
  const active=seed('work-2','科研与博士课题')
  const select=id=>fs.writeFileSync(path.join(root,'orca-profile-index.json'),JSON.stringify({activeProfileId:id}))
  const project=async()=> (await indexOrca([{id:'repo'}],[])).projects[0]
  assert.deepEqual(await project(),{id:'repo',groupId:'g',groupName:'优儿业务',groupOrder:2,projectOrder:7})
  assert.equal(fs.existsSync(db+'-wal') || fs.existsSync(db+'-shm'),false)
  select('work-2')
  assert.equal(profileDatabase(),active)
  assert.equal((await project()).groupName,'科研与博士课题')
  assert.equal(readOrcaActiveTabForPath({workDir:'/project'}).tabId,'structured-agent-session-work-2')
  assert.equal(fs.existsSync(active+'-shm'),false)
  for (const id of ['../profiles/work-2','missing','..']) {
    select(id)
    assert.equal(profileDatabase(),db)
  }
  const now=Date.now()
  const clock=t.mock.method(Date,'now',()=>now+3100)
  fs.renameSync(db,db+'.old')
  assert.equal((await project()).groupName,'优儿业务')
  seed('local-default','新分组')
  assert.equal((await project()).groupName,'优儿业务')
  clock.mock.mockImplementation(()=>now+4200)
  assert.equal((await project()).groupName,'新分组')
})

test('live WAL readers see committed data not yet in the main file',{skip,timeout:5000},async t=>{
  const db=path.join(fixture(t),'live.db')
  execFileSync(sqlite,[db,'PRAGMA journal_mode=WAL; CREATE TABLE sample(n); PRAGMA wal_checkpoint(TRUNCATE);'])
  const writer=spawn(sqlite,[db])
  t.after(()=>writer.kill())
  const ready=once(writer.stdout,'data')
  writer.stdin.write('INSERT INTO sample VALUES(42);\n.print ready\n')
  await ready
  const sql='SELECT n FROM sample'
  assert.equal(execFileSync(sqlite,['-readonly',pathToFileURL(db).href+'?immutable=1',sql],{encoding:'utf8'}).trim(),'')
  assert.deepEqual(await querySqliteJson(db,sql),[{n:42}])
  assert.deepEqual(JSON.parse(execSqliteReadOnlySync(db,sql)),[{n:42}])
  writer.stdin.end()
  await once(writer,'exit')
})
