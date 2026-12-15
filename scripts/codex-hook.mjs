if ('ORCA_PANE_KEY' in process.env) process.exit(0)
try {
  const {recordHook}=await import('../context-dock-plugin/src/codex-native.mjs')
  let body=''
  process.stdin.setEncoding('utf8')
  for await (const chunk of process.stdin) {
    body+=chunk
    if (body.length>4*1024*1024) process.exit(0)
  }
  await recordHook(JSON.parse(body))
} catch { /* Missing DB, partial writes and old hook payloads must never block a turn. */ }
