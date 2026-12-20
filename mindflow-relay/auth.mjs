import fs from 'node:fs'
import path from 'node:path'
import {createHash,randomBytes,scrypt,timingSafeEqual} from 'node:crypto'
import {promisify} from 'node:util'

const derive=promisify(scrypt)
const lifetime=30*24*60*60*1000
const maxAccounts=1000,maxSessions=64,maxDerivations=2
// Version 1 fixes the KDF parameters. Each derivation uses about 32 MiB.
const params={N:32768,r:8,p:3,maxmem:48*1024*1024}
const digest=token=>createHash('sha256').update(token).digest('hex')
const validName=s=>typeof s==='string' && /^[a-zA-Z0-9_.-]{3,32}$/.test(s)
const hex=(s,n)=>typeof s==='string' && s.length===n && /^[0-9a-f]+$/.test(s)
const fail=(statusCode,message)=>{throw Object.assign(Error(message),{statusCode,mobileSafe:true})}
const expired=()=>fail(401,'登录已失效，请重新登录')
const corrupt=()=>{throw Error('账号存储异常，请检查数据文件')}

function privatePath(file,directory) {
  const stat=fs.lstatSync(file,{throwIfNoEntry:false})
  if (!stat && !directory) return false
  if (!stat || (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink!==1) ||
      (process.getuid && (stat.uid!==process.getuid() || stat.mode & 0o077))) corrupt()
  return true
}

function load(file) {
  const users=new Map(),sessions=new Map()
  if (!privatePath(file,false)) return {users,sessions}
  let data
  try { data=JSON.parse(fs.readFileSync(file,'utf8')) } catch { corrupt() }
  if (data?.version!==1 || !Array.isArray(data.users) || !Array.isArray(data.sessions)) corrupt()
  for (const row of data.users) {
    if (!validName(row?.username) || row.username!==row.username.toLowerCase() || users.has(row.username) ||
        !hex(row.salt,32) || !hex(row.hash,64)) corrupt()
    users.set(row.username,row)
  }
  for (const row of data.sessions) {
    if (!hex(row?.hash,64) || sessions.has(row.hash) || !users.has(row.username) ||
        !Number.isSafeInteger(row.expiresAt)) corrupt()
    sessions.set(row.hash,row)
  }
  return {users,sessions}
}

function store(file,users,sessions) {
  privatePath(path.dirname(file),true)
  privatePath(file,false)
  const tmp=file+'.'+randomBytes(16).toString('hex')+'.tmp'
  const json=JSON.stringify({version:1,users:[...users.values()],sessions:[...sessions.values()]})
  try {
    fs.writeFileSync(tmp,json,{flag:'wx',mode:0o600,flush:true})
    fs.renameSync(tmp,file)
  } finally { fs.rmSync(tmp,{force:true}) }
}

// One relay process owns this directory. Never await between checking the
// latest state and replacing it, or expose a token before its commit succeeds.
export function createAuth({dir}) {
  const root=path.resolve(dir,'auth')
  fs.mkdirSync(root,{recursive:true,mode:0o700})
  privatePath(root,true)
  const file=path.join(root,'accounts.json')
  let {users,sessions}=load(file)
  let busy=0,nextExpiry=Infinity
  const dummy=randomBytes(16)
  function commit(account,session,remove) {
    const now=Date.now()
    const nextUsers=account ? new Map(users).set(account.username,account) : users
    const next=new Map()
    let count=0,earliest=Infinity
    for (const [hash,row] of sessions) {
      if (hash===remove || row.expiresAt<=now) continue
      if (session && row.username===session.username) count++
      next.set(hash,row)
      earliest=Math.min(earliest,row.expiresAt)
    }
    if (session) {
      if (count>=maxSessions) fail(429,'登录会话已满，请先在其他设备退出登录')
      next.set(session.hash,session)
      earliest=Math.min(earliest,session.expiresAt)
    }
    if (account || session || next.size!==sessions.size) store(file,nextUsers,next)
    users=nextUsers
    sessions=next
    nextExpiry=earliest
  }
  commit()

  async function authenticate(name,password,register) {
    if (!validName(name)) fail(400,'账号需为 3 至 32 位英文字母、数字、下划线、点或短横线')
    const length=typeof password==='string' && password.length<=256 && password.isWellFormed() ? [...password].length : 0
    if (length<6 || length>128) fail(400,'密码需为 6 至 128 个字符')
    const username=name.toLowerCase()
    const existing=users.get(username)
    function available() {
      if (users.has(username)) fail(409,'账号已注册')
      if (users.size>=maxAccounts) fail(503,'账号容量已满，暂时无法注册')
    }
    if (register) available()
    if (busy>=maxDerivations) fail(429,'登录请求繁忙，请稍后重试')
    // Unknown users also do the full password computation.
    const salt=register ? randomBytes(16) : existing ? Buffer.from(existing.salt,'hex') : dummy
    busy++
    let key
    try { key=await derive(password,salt,32,params) } finally { busy-- }
    if (register) available()
    else if (!existing || !timingSafeEqual(key,Buffer.from(existing.hash,'hex'))) fail(401,'账号或密码错误')
    const token=randomBytes(32).toString('hex'),expiresAt=Date.now()+lifetime
    const account=register ? {username,salt:salt.toString('hex'),hash:key.toString('hex')} : null
    commit(account,{username,hash:digest(token),expiresAt})
    return {token,username,expiresAt}
  }

  function verify(token) {
    if (!hex(token,64)) expired()
    if (Date.now()>=nextExpiry) commit()
    const row=sessions.get(digest(token))
    if (!row || row.expiresAt<=Date.now()) expired()
    return {username:row.username,expiresAt:row.expiresAt}
  }
  function logout(token) {
    verify(token)
    commit(null,null,digest(token))
  }
  return {hasAccount:name=>users.has(name),register:(name,password)=>authenticate(name,password,true),
    login:(name,password)=>authenticate(name,password,false),verify,logout}
}
