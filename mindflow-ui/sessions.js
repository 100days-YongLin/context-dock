  // Engine handoffs can replace the execution SID. This key is for navigation only.
  const sessionIdPrefix = 'mindflow_session_id:';
  function mindflowSessionId(pageId,nodeId) {
    return sessionIdPrefix + encodeURIComponent(pageId) + '/' + encodeURIComponent(nodeId);
  }

  // Worktree paths are machine-specific. Never match by display name.
  const sessionDirectory = path => String(path || '').normalize('NFC').replace(/\/+$/, '');

  // Scope the index to one render. Preserve catalog order across direct and worktree matches.
  function projectSessionIndex(snapshot) {
    const projects = new Map(), repos = new Map(), sessions = new Map();
    function append(map,key,value) {
      if (!map.has(key)) map.set(key,[]);
      map.get(key).push(value);
    }
    for (const p of snapshot.catalog?.projects || []) {
      const dir = sessionDirectory(p.workDir);
      append(projects,dir,p);
      const key = JSON.stringify([p.hostId || 'local',p.id]);
      if (!repos.has(key)) repos.set(key,new Set());
      repos.get(key).add(dir);
    }
    for (const s of snapshot.orcaSessions || snapshot.unboundLiveSessions || []) {
      if (!s.orcaSessionId || isLegacyCodex(s)) continue;
      const dir = sessionDirectory(s.workDir);
      append(sessions,dir,s);
      if (!s.worktreeId) continue;
      const [repo,path] = String(s.worktreeId).split('::');
      if (!repo || !path || projects.get(sessionDirectory(path))?.some(p=>(p.hostId || 'local')===s.host)) continue;
      for (const parent of repos.get(JSON.stringify([s.host,repo])) || []) {
        if (parent!==dir) append(sessions,parent,s);
      }
    }
    return {projects,sessions};
  }

  function projectSessions(page,index) {
    if (!page?.workDir) return [];
    index ||= projectSessionIndex(ui.snap);
    const directory = sessionDirectory(page.workDir);
    const projects = index.projects.get(directory) || [];
    const host = page.projectHost || (projects.length === 1 ? projects[0].hostId : page.nodes[0]?.host);
    const seen = new Set();
    return (index.sessions.get(directory) || []).filter(s => {
      if (host && !['auto','local'].includes(host) && s.host !== host) return false;
      if (host === 'local' && ui.snap.hubMode === 'local' && s.host !== host) return false;
      const key = JSON.stringify([s.host,s.orcaSessionId]);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  // Session IDs are the same keys used by importSession. Never merge by title.
  function projectEntries(page) {
    const sessions = new Map(projectSessions(page).map(s=>[s.orcaSessionId,s]));
    const entries = page.nodes.filter(n=>n.kind!=='resource').map(node=>{
      const session = sessions.get(node.orcaSessionId);
      sessions.delete(node.orcaSessionId);
      return {node,session};
    });
    for (const session of sessions.values()) {
      entries.push({session,unlinked:true,node:{...session,liveState:session.state || 'done'}});
    }
    return entries;
  }

  function agentLabel(agent) {
    return isLegacyCodex({agent})?'历史会话':agent === 'codex' ? 'Codex' : agent === 'antigravity' ? 'Antigravity' : agent;
  }

  function sessionBranch(page,session) {
    if (!session?.workDir || directoryKey(session.workDir) === directoryKey(page.workDir)) return '';
    return session.workspace || session.workDir.split('/').pop();
  }

  function sessionEntryHtml(page,session) {
    const host = stripLeadingEmoji(findHostMeta(session.host).label);
    const state = session.state || 'done';
    const meta = [agentLabel(session.agent),stateLabels[state] || '可继续',host,sessionBranch(page,session)].filter(Boolean);
    return `<div class="session-line"><button class="session-entry" data-action="pick-orca-session"
      data-page="${esc(page.id)}" data-session="${esc(session.orcaSessionId)}" data-host="${esc(session.host)}">
      ${ICONS.chat}<span class="task-row">
        <span class="row-head"><span class="dot ${state === 'working' ? 'working run-orbit' : 'done'}"></span><b>${esc(session.title)}</b></span>
        <span class="row-note">${esc(meta.join(' · '))}</span>
        <span class="row-summary">${isDirectTask(session)?'继续直连对话':'继续 Orca 对话'}</span>
      </span>
    </button><button class="mini-tool row-edit" data-action="edit-session" data-session="${esc(session.orcaSessionId)}"
      data-host="${esc(session.host)}" title="编辑会话显示名" aria-label="编辑会话 ${esc(session.title)}">${ICONS.pencil}</button></div>`;
  }

  let sessionIntent = 0;
  const openingSessions = new Map();
  async function continueSession({page:pageId,session,host}) {
    const page = activePage();
    if (page?.id !== pageId || pendingProject) return;
    const s = projectSessions(page).find(a => a.orcaSessionId === session && a.host === host);
    if (!s) return showToast('该会话已离线，请刷新后重试');
    closeModal();
    const intent = ++sessionIntent;
    let node = page.nodes.find(n => n.orcaSessionId === session);
    if (!node) {
      const key = JSON.stringify([pageId,host,session]);
      if (!openingSessions.has(key)) {
        openingSessions.set(key,callHub('mindflow.mutate',{op:'importSession',pageId,orcaSessionId:session,...(isDirectTask(s)?{runtime:'direct'}:{}),
          title:s.title,agent:s.agent,model:s.model || '',workDir:s.workDir,host})
          .finally(()=>openingSessions.delete(key)));
      }
      const result = await openingSessions.get(key);
      if (intent !== sessionIntent || activePage()?.id !== pageId) return;
      ui.snap = result;
      node = activePage().nodes.find(n => n.orcaSessionId === session);
      renderAll(true);
    }
    if (!node) return showToast('未找到对应任务，请刷新后重试');
    locateTask(node.id);
  }
