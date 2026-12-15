import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {fileURLToPath} from 'node:url'

const file=path.join(os.homedir(),'.codex/hooks.json')
const original=fs.existsSync(file)?fs.readFileSync(file,'utf8'):'{}'
const config=JSON.parse(original)
const quote=s=>"'"+s.replaceAll("'","'\\''")+"'"
const marker=': mindflow-desktop-hook-v1;'
const script=fileURLToPath(new URL('./codex-hook.mjs',import.meta.url))
const command='if [ "${ORCA_PANE_KEY+x}" = x ]; then exit 0; fi; '+marker+' exec '+quote(process.execPath)+' '+quote(script)
config.hooks??={}
for (const name of ['SessionStart','UserPromptSubmit','PreToolUse','PostToolUse','Stop','Interrupt']) {
  const list=config.hooks[name]??=[]
  const existing=list.find(e=>e.hooks?.length===1 && e.hooks[0].command?.includes(marker))
  const entry={type:'command',command}
  if (existing) existing.hooks[0]=entry
  else list.push({hooks:[entry]})
}
const next=JSON.stringify(config,null,2)+'\n'
if (next!==original) {
  fs.writeFileSync(file+'.before-mindflow-'+Date.now(),original,{mode:0o600,flag:'wx'})
  const tmp=file+'.'+process.pid
  fs.writeFileSync(tmp,next,{mode:0o600,flag:'wx'})
  fs.renameSync(tmp,file)
}
