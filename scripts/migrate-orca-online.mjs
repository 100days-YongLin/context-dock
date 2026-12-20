import fs from 'node:fs'
import path from 'node:path'
import {pathToFileURL} from 'node:url'
import {execFileSync} from 'node:child_process'
import {validId} from '../mindflow-hub/direct-orca-archive.mjs'

// No source checkpoint, init scripts, or shell interpolation. Only fixed
// filenames are used in dot commands, relative to a private scratch directory.
function read(file,input,cwd,owned) {
  const stat=owned(file)
  const sidecars=['-wal','-shm','-journal'].filter(ext=>fs.lstatSync(file+ext,{throwIfNoEntry:false}))
  for (const ext of sidecars) owned(file+ext)
  if (sidecars.includes('-journal') || sidecars.includes('-wal')!==sidecars.includes('-shm'))
    throw Error('源库日志正在切换，请稍后重试')
  // A closed WAL database may create -shm even for a read-only connection.
  // Use immutable only with no sidecars, and discard the read if it changed.
  const uri=sidecars.length?file:pathToFileURL(file).href+'?immutable=1'
  let result
  try {
    result=execFileSync('/usr/bin/sqlite3',['-init','/dev/null','-batch','-bail','-readonly',uri],
      {input:'.timeout 3000\n'+input+'\n',cwd,encoding:'utf8',stdio:'pipe',timeout:120000})
  } catch { throw Error('在线只读备份或核验失败，请检查 SQLite 支持及写入状态') }
  const after=owned(file)
  if (stat.ino!==after.ino || stat.dev!==after.dev || (!sidecars.length &&
      (stat.ctimeMs!==after.ctimeMs || stat.size!==after.size ||
        ['-wal','-shm','-journal'].some(ext=>fs.existsSync(file+ext)))))
    throw Error('源库在只读操作期间切换，请重试')
  return result
}

export function onlineCopy(file,dest,owned) {
  const name=path.basename(dest)
  if (!['tabs.db','sessions.db','final.db'].includes(name)) throw Error('临时目录无效')
  read(file,'.backup main '+name,path.dirname(dest),owned)
  if (read(dest,'PRAGMA quick_check;',path.dirname(dest),owned).trim()!=='ok')
    throw Error('在线快照一致性校验失败')
}

// Hash complete rows in one SQLite read transaction, including tombstones,
// queued work and in-place edits. No transcript or SID goes on the command line.
export function selectedDigest(file,ids,owned,claims=false) {
  if (!ids.length || !ids.every(validId)) throw Error('无效的会话清单')
  const tables=['agent_session_records','journal_chat_state','journal_items','journal_queue_cards',
    'journal_removed_turns','journal_item_tombstones']
  if (claims) tables.push('agent_session_attachment_claims')
  const sql=['BEGIN;']
  for (let i=0;i<ids.length;i+=256) {
    const list=ids.slice(i,i+256).map(id=>"'"+id+"'").join(',')
    for (const table of tables) {
      const q='SELECT * FROM '+table+' WHERE session_id IN ('+list+') ORDER BY session_id'
      sql.push("SELECT hex(sha3_query('"+q.replaceAll("'","''")+"'));")
    }
  }
  sql.push('COMMIT;')
  const hashes=read(file,sql.join('\n'),undefined,owned).trim().split('\n')
  if (hashes.length!==sql.length-2 || hashes.some(h=>!/^[0-9a-f]{64}$/i.test(h)))
    throw Error('无法核验所选会话')
  return hashes.join('')
}
