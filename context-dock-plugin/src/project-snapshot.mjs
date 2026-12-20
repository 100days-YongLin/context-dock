import {constants} from 'node:fs'
import * as fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import {createHash,randomUUID} from 'node:crypto'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'

const run=promisify(execFile)
const MiB=1024*1024, maxWire=32*MiB, maxBytes=23*MiB, maxFiles=12000
const digest=files=>createHash('sha256').update(JSON.stringify({version:1,files})).digest('hex')
const validId=id=>typeof id==='string' && /^[a-f0-9]{64}$/.test(id)
const invalid=()=>Error('项目快照无效、内容不安全或超过限制')
function check(ok) { if (!ok) throw invalid() }

// Never send OS errors, Git output, paths or file contents to the controller.
async function guarded(fn) {
  try { return await fn() } catch { throw invalid() }
}

function absolute(dir) {
  check(typeof dir==='string' && path.isAbsolute(dir) && !dir.split('/').includes('..'))
  const full=path.resolve(dir)
  check(full!==path.parse(full).root && full!==os.homedir())
  return process.platform==='darwin'?full.replace(/^\/(tmp|var|etc)(?=\/|$)/,'/private/$1'):full
}

async function directory(dir,create=false) {
  const full=absolute(dir)
  let at=path.parse(full).root
  for (const piece of full.slice(at.length).split(path.sep)) {
    at=path.join(at,piece)
    if (create) await fs.mkdir(at,{mode:0o700}).catch(e=>{if(e.code!=='EEXIST') throw e})
    check((await fs.lstat(at)).isDirectory())
  }
  check((await fs.realpath(full)).normalize('NFC')===full.normalize('NFC'))
  return full
}

function allowed(name) {
  if (typeof name!=='string' || !name.isWellFormed() || Buffer.byteLength(name)>1024 ||
      /[\\:\x00-\x1f\x7f]/.test(name)) return false
  const parts=name.normalize('NFKC').toLowerCase().split('/')
  if (parts.length>48) return false
  return parts.every(p=>p && !/[. ]$/.test(p) && Buffer.byteLength(p)<=255 &&
    (!p.startsWith('.') || ['.gitignore','.gitattributes','.editorconfig','.github'].includes(p)) &&
    !/^(?:contextvault|node_modules|private|privacy|personal|library|keychains?|keys|vault|secrets|cookies|credentials|ssh|aws|gnupg|sessions?|logs?|backups?|__pycache__|mindflow-hub-data|\.git~?\d*)$/.test(p) &&
    !/(?:^|[._-])(?:env|netrc|npmrc|authdata|credentials?|secrets?|passwords?|tokens?|cookies?|keystore|id_rsa|id_ed25519|id_ecdsa|id_dsa|api[_-]?key|private[_-]?key|service[_-]?account)(?:[._-]|$)/.test(p) &&
    !/\.(?:p12|pfx|pem|crt|cer|key|jks|kdbx|mobileprovision|sqlite3?|db|log|bak|dump|ovpn|gpg|asc|der|apk|aab|zip|tar|gz|7z|rar)$/.test(p)) &&
    !/(^|\/)mindflow-hub\/data(\/|$)/.test(parts.join('/'))
}

function sensitive(data,name) {
  const text=data.toString('latin1').replaceAll('\0','')
  if (/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\b(?:gh[pousr]_|github_pat_|sk-|xox[baprs]-)[\w-]{16,}|\bBearer\s+[\w.+/=-]{16,}|:\/\/[^\s/:@]{1,128}:[^\s/@]{1,256}@/i.test(text)) return true
  // Avoid treating source references (e.g. process.env.NAME) as literals.
  const assignments=/\b[\w-]{0,48}(?:password|passwd|token|secret|api[_-]?key|access[_-]?key|private[_-]?key)["']?[ \t]*[:=][ \t]*(?:["'\x60]([^"'\x60\r\n]+)["'\x60]|([\w+./=-]{6,})[ \t]*$)/gim
  for(const [,literal,word] of text.matchAll(assignments)) {
    if (literal && !/^\$\{[\w:-]+\}$/.test(literal) && !/^[a-z]+:$/i.test(literal)) return true
    if (word && (!/\.(?:[cm]?[jt]sx?|java|swift|kt|py|html|go|rs|sh)$/i.test(name) || /\d/.test(word))) return true
  }
  return false
}

// Open regular files only. Check identity before reading, including parent
// resolution, and reject files replaced or modified during the read.
async function read(file,limit,source=false) {
  let stat=await fs.lstat(file)
  // A concurrent publisher links a complete temp file before unlinking its
  // private name. Never read a persistent multi-linked store entry.
  if (!source && stat.nlink===2) {
    await new Promise(resolve=>setTimeout(resolve,25))
    stat=await fs.lstat(file)
  }
  if (source && (!stat.isFile() || stat.nlink!==1)) return null
  check(stat.isFile() && stat.nlink===1 && stat.size<=limit)
  const handle=await fs.open(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
  try {
    const unchanged=async()=>{
      const current=await handle.stat()
      check(current.dev===stat.dev && current.ino===stat.ino && current.ctimeMs===stat.ctimeMs &&
        current.size===stat.size && (await fs.realpath(file)).normalize('NFC')===file.normalize('NFC'))
    }
    await unchanged()
    const data=Buffer.alloc(stat.size)
    for(let offset=0;offset<data.length;) {
      const {bytesRead}=await handle.read(data,offset,data.length-offset,offset)
      check(bytesRead>0)
      offset+=bytesRead
    }
    await unchanged()
    return data
  } finally { await handle.close() }
}

async function git(cwd,args) {
  const {stdout}=await run('/usr/bin/git',['-c','core.fsmonitor=false','-c','core.hooksPath=/dev/null',...args],{
    cwd,encoding:'buffer',maxBuffer:8*MiB,timeout:30000,
    env:{PATH:'/usr/bin:/bin',HOME:'/dev/null',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',
      GIT_OPTIONAL_LOCKS:'0',GIT_TERMINAL_PROMPT:'0',GIT_NO_LAZY_FETCH:'1',LC_ALL:'C'}
  })
  return new TextDecoder('utf-8',{fatal:true}).decode(stdout)
}

function validate(snapshot) {
  const {version,id,files}=snapshot
  check(version===1 && validId(id) && Array.isArray(files) && files.length && files.length<=maxFiles)
  const names=new Set(), entries=[]
  let bytes=0
  for (const item of files) {
    const {path:name,executable,base64}=item
    check(allowed(name) && typeof executable==='boolean' && typeof base64==='string' &&
      base64.length<=maxWire && Object.keys(item).length===3)
    const key=name.normalize('NFKC').toLowerCase()
    check(!names.has(key))
    names.add(key)
    const data=Buffer.from(base64,'base64')
    bytes+=data.length
    check(bytes<=maxBytes && data.toString('base64')===base64 && !sensitive(data,name))
    entries.push({path:name,executable,base64})
  }
  for(const name of names) {
    for(let i=name.indexOf('/');i>=0;i=name.indexOf('/',i+1)) check(!names.has(name.slice(0,i)))
  }
  const clean={version,id,files:entries}
  check(digest(entries)===id && Object.keys(snapshot).length===3 && Buffer.byteLength(JSON.stringify(clean))<=maxWire)
  return {clean,info:{id,fileCount:files.length,bytes}}
}

// authorizedRoot must come from the local grant, never from the remote job.
// The index selects names and mode only. Bytes always come from the working tree.
export async function createProjectSnapshot(options) {
  return guarded(async()=>{
    const {workDir,authorizedRoot}=options
    const root=await directory(authorizedRoot)
    check(absolute(workDir)===root && (await fs.lstat(path.join(root,'.git'))).isDirectory())
    check((await git(root,['rev-parse','--show-toplevel'])).trimEnd().normalize('NFC')===root.normalize('NFC'))
    const list=()=>git(root,['ls-files','--stage','-z'])
    const index=await list()
    const files=[]
    let remaining=maxBytes
    for(const record of index.split('\0')) {
      if(!record) continue
      const match=/^(\d+) [0-9a-f]+ 0\t([\s\S]+)$/.exec(record)
      check(match)
      const [,mode,name]=match
      if(!['100644','100755'].includes(mode) || !allowed(name)) continue
      const file=path.join(root,name)
      let data
      try {
        if ((await fs.realpath(file)).normalize('NFC')!==file.normalize('NFC')) continue
        data=await read(file,remaining,true)
      } catch(e) {
        if(['ENOENT','ENOTDIR','ELOOP'].includes(e.code)) continue
        throw e
      }
      if (!data || sensitive(data,name)) continue
      remaining-=data.length
      check(files.length<maxFiles)
      files.push({path:name,executable:mode==='100755',base64:data.toString('base64')})
    }
    check(index===await list())
    return validate({version:1,id:digest(files),files}).clean
  })
}

// The server chooses a private, account/project-scoped dir. An id is an
// integrity check, never proof of authorization.
export async function saveProjectSnapshot(options) {
  return guarded(async()=>{
    const {clean,info}=validate(options.snapshot)
    const root=await directory(options.dir,true)
    const target=path.join(root,info.id+'.json')
    const temp=path.join(root,randomUUID()+'.tmp')
    const file=await fs.open(temp,'wx',0o600)
    let exists=false
    try {
      try { await file.writeFile(JSON.stringify(clean)); await file.sync() } finally { await file.close() }
      try { await fs.link(temp,target) } catch(e) {
        if(e.code!=='EEXIST') throw e
        exists=true
      }
    } finally { await fs.unlink(temp) }
    if (exists) await loadProjectSnapshot({dir:root,id:info.id})
    return info
  })
}

export async function loadProjectSnapshot(options) {
  return guarded(async()=>{
    const {dir,id}=options
    check(validId(id))
    const root=await directory(dir)
    const data=await read(path.join(root,id+'.json'),maxWire)
    const {clean}=validate(JSON.parse(data.toString('utf8')))
    check(clean.id===id)
    return clean
  })
}

export async function restoreProjectSnapshot(options) {
  return guarded(async()=>{
    const {clean,info}=validate(options.snapshot)
    const root=await directory(options.dir,true)
    const workDir=await fs.mkdtemp(path.join(root,'project-'+info.id.slice(0,12)+'-'))
    try {
      for(const entry of clean.files) {
        const file=path.join(workDir,entry.path)
        await fs.mkdir(path.dirname(file),{recursive:true,mode:0o700})
        await fs.writeFile(file,Buffer.from(entry.base64,'base64'),{flag:'wx',mode:entry.executable?0o700:0o600})
      }
      // A fresh local index enables subsequent snapshots without copying
      // history, remotes, hooks, user settings or the original Git metadata.
      await git(workDir,['init','--quiet','--template='])
      await git(workDir,['add','--force','--all','--','.'])
      return {workDir,...info}
    } catch(e) {
      await fs.rm(workDir,{recursive:true,force:true})
      throw e
    }
  })
}
