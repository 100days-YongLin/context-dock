  // Worktree paths are machine-specific. Never match by display name.
  function projectSessions(page) {
    if (!page?.workDir) return [];
    const normalize = path => String(path || '').normalize('NFC').replace(/\/+$/, '');
    const directory = normalize(page.workDir);
    const projects = (ui.snap.catalog?.projects || []).filter(p => normalize(p.workDir) === directory);
    const host = page.projectHost || (projects.length === 1 ? projects[0].hostId : page.nodes[0]?.host);
    const seen = new Set();
    return (ui.snap.orcaSessions || ui.snap.unboundLiveSessions || []).filter(s => {
      if (host && !['auto','local'].includes(host) && s.host !== host) return false;
      if (host === 'local' && ui.snap.hubMode === 'local' && s.host !== host) return false;
      if (!s.orcaSessionId) return false;
      if (normalize(s.workDir) !== directory) {
        const [repo, path] = String(s.worktreeId || '').split('::');
        if (!repo || !path || !projects.some(p => p.id === repo && (p.hostId || 'local') === s.host)) return false;
        if (ui.snap.catalog.projects.some(p => (p.hostId || 'local') === s.host && normalize(p.workDir) === normalize(path))) return false;
      }
      const key = JSON.stringify([s.host,s.orcaSessionId]);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  function sessionRows(page,sessions) {
    return sessions.map(s => {
      const linked = page.nodes.find(n => n.orcaSessionId === s.orcaSessionId);
      const selected = linked && linked.id === ui.inspectorNodeId && ui.inspectorOpen;
      const branch = s.workDir && directoryKey(s.workDir) !== directoryKey(page.workDir)
        ? ' · ' + (s.workspace || s.workDir.split('/').pop()) : '';
      const provider = s.agent === 'codex' ? 'Codex' : s.agent === 'antigravity' ? 'Antigravity' : s.agent;
      return `<button class="orca-row ${selected ? 'current' : ''}" data-action="pick-orca-session"
        data-page="${esc(page.id)}" data-session="${esc(s.orcaSessionId)}" data-host="${esc(s.host)}">
        <span class="dot ${s.state === 'working' ? 'working' : s.state === 'done' ? 'done' : 'idle'}"></span>
        <span class="orca-name"><b>${esc(s.title)}</b><small>${esc(provider)} · ${esc(stripLeadingEmoji(findHostMeta(s.host).label))}${esc(branch)}${linked ? ' · 已关联' : ''}</small></span>
        <span class="orca-state">${esc(stateLabels[s.state] || '打开')}</span>
      </button>`;
    }).join('');
  }

  function renderProjectSessions(page) {
    const list = byId('orca-sessions');
    const sessions = projectSessions(page);
    const html = sessions.length ? `<h3>Orca 会话 <span>${sessions.length}</span></h3>${sessionRows(page,sessions)}` : '';
    if (list.dataset.signature !== html) {
      list.innerHTML = html;
      list.dataset.signature = html;
    }
    const button = byId('sessions-btn');
    button.style.display = sessions.length ? 'inline-flex' : 'none';
    button.innerHTML = `${ICONS.chat}<span class="hide-mobile-text">本项目会话</span><span>${sessions.length}</span>`;
  }

  function browseProjectSessions() {
    const page = activePage();
    const sessions = projectSessions(page);
    openModal(`<div class="picker-head"><strong>${esc(page.title)} · Orca 会话</strong>
      <button class="mini-tool" data-action="close-modal" aria-label="关闭">${ICONS.close}</button></div>
      <input id="session-query" class="finder" placeholder="搜索本项目会话" />
      <div class="results" id="session-results">${sessionRows(page,sessions)}</div>`);
    const input = byId('session-query');
    input.oninput = () => {
      const matches = sessions.filter(s => [s.title,s.agent,s.workspace].join(' ').toLowerCase().includes(input.value.trim().toLowerCase()));
      byId('session-results').innerHTML = sessionRows(page,matches) || '没有匹配的会话';
    };
    input.focus();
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
        openingSessions.set(key,callHub('mindflow.mutate',{op:'importSession',pageId,orcaSessionId:session,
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
    if (ui.listView) await openNodeChat(node.id);
    else locateTask(node.id);
  }
