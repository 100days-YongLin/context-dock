import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const MB = 1024 * 1024

function detectImageMime(bytes) {
  if (!bytes || bytes.length < 8) return ''
  const head = bytes.toString('latin1', 0, 12)
  if (head.startsWith('\x89PNG\r\n\x1a\n')) return 'image/png'
  if (head.startsWith('\xff\xd8\xff')) return 'image/jpeg'
  if (/^GIF8[79]a/.test(head)) return 'image/gif'
  if (head.startsWith('RIFF') && head.slice(8) === 'WEBP') return 'image/webp'
  return ''
}

function expandHomeDir(p) {
  const s = String(p || '').trim()
  if (!s) return ''
  if (s === '~') return os.homedir()
  if (s.startsWith('~/')) return path.join(os.homedir(), s.slice(2))
  return s
}

export async function readClipboardFilesLocal({ hintText = '' } = {}) {
  if (process.platform !== 'darwin') return { files: [] }
  const jxa = [
    'ObjC.import("AppKit");',
    'const pb = $.NSPasteboard.generalPasteboard;',
    'const classes = $.NSArray.arrayWithObject($.NSURL.class);',
    'const urls = pb.readObjectsForClassesOptions(classes, $());',
    'const out = [];',
    'if (urls) {',
    '  for (let i = 0; i < urls.count; i++) {',
    '    const u = urls.objectAtIndex(i);',
    '    if (u.isFileURL) out.push(ObjC.unwrap(u.path));',
    '  }',
    '}',
    'JSON.stringify(out);'
  ].join(' ')

  let paths = []
  try {
    const { stdout } = await execFileAsync('/usr/bin/osascript', ['-l', 'JavaScript', '-e', jxa], {
      timeout: 3000
    })
    const parsed = JSON.parse(String(stdout || '').trim() || '[]')
    if (Array.isArray(parsed)) paths = parsed.filter((x) => typeof x === 'string' && path.isAbsolute(x))
  } catch {
    return { files: [] }
  }

  if (!paths.length) return { files: [] }

  const trimmedHint = String(hintText || '').trim()
  if (trimmedHint) {
    const hintLines = trimmedHint.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
    const basenames = new Set(paths.map((p) => path.basename(p)))
    const matchesFinderCopy =
      hintLines.every((line) => basenames.has(line) || paths.includes(line) || line.startsWith('file://'))
    if (!matchesFinderCopy) {
      return { files: [] }
    }
  }

  const files = []
  let totalBytes = 0
  for (const absPath of paths.slice(0, 8)) {
    try {
      const st = fs.statSync(absPath)
      if (!st.isFile() || st.size > 15 * MB) continue
      if (totalBytes + st.size > 24 * MB) break
      const bytes = fs.readFileSync(absPath)
      totalBytes += bytes.length
      const name = path.basename(absPath)
      const imgMime = st.size <= 5 * MB ? detectImageMime(bytes) : ''
      const isImage = Boolean(imgMime)
      const mimeType = imgMime || 'application/octet-stream'
      files.push({
        name,
        size: bytes.length,
        mimeType,
        isImage,
        dataUrl: `data:${mimeType};base64,${bytes.toString('base64')}`
      })
    } catch {
      // Ignore unreadable individual clipboard paths
    }
  }
  return { files }
}

const IGNORED_DIRS = new Set(['.git', 'node_modules', '.next', 'dist', 'build', '.cache', '__pycache__', '.venv', 'venv'])

export async function listWorkspaceFilesLocal({ workDir = '', limit = 250 } = {}) {
  const dir = expandHomeDir(workDir)
  if (!dir || !fs.existsSync(dir)) return { files: [] }
  try {
    const { stdout } = await execFileAsync('git', ['ls-files', '--cached', '--others', '--exclude-standard'], {
      cwd: dir,
      timeout: 3000,
      maxBuffer: 4 * 1024 * 1024
    })
    const list = String(stdout || '')
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, limit)
    if (list.length > 0) return { files: list }
  } catch {
    // Fallback to shallow filesystem walk for non-git folders
  }

  const out = []
  function walk(curr, relPrefix, depth) {
    if (depth > 3 || out.length >= limit) return
    let entries = []
    try {
      entries = fs.readdirSync(curr, { withFileTypes: true })
    } catch {
      return
    }
    for (const ent of entries) {
      if (out.length >= limit) break
      if (ent.name.startsWith('.') && ent.name !== '.env.example') continue
      if (ent.isDirectory()) {
        if (!IGNORED_DIRS.has(ent.name)) {
          walk(path.join(curr, ent.name), relPrefix ? `${relPrefix}/${ent.name}` : ent.name, depth + 1)
        }
      } else if (ent.isFile()) {
        out.push(relPrefix ? `${relPrefix}/${ent.name}` : ent.name)
      }
    }
  }
  walk(dir, '', 0)
  return { files: out }
}
