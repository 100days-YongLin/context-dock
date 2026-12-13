  const deskKey = (node,host) => node.orcaSessionId
    ? 'chat:'+JSON.stringify([host || node.sessionHost || node.host,node.orcaSessionId])
    : 'task:'+node.id;

  // Enumerate the catalog without creating workspaces until the user opens a result.
  function deskEntries() {
    const rows = [], linked = new Set();
    const groups = projectGroups(ui.snap);
    for (const group of groups) for (const item of group.items) {
      if (!item.page) continue;
      for (const node of item.page.nodes) {
        const key = deskKey(node);
        if (node.orcaSessionId) linked.add(key);
        rows.push({key,node,page:item.page,item,group:group.label});
      }
    }
    const chats = new Map((ui.snap.orcaSessions || []).map(s=>[deskKey(s),s]));
    for (const row of rows) row.session = chats.get(row.key);
    for (const group of groups) for (const item of group.items) {
      const page = item.page || {workDir:item.dir,projectHost:item.host,nodes:[]};
      for (const session of projectSessions(page)) {
        const key = deskKey(session);
        if (linked.has(key)) continue;
        linked.add(key);
        rows.push({key,item,group:group.label,page:item.page,session,unlinked:true,
          node:{...session,liveState:session.state || 'done'}});
      }
    }
    for (const row of rows) {
      Object.assign(row,ui.snap.desk?.[row.key]);
      const time = (row.node.planId && findNodePlan(row.node)?.updated) || row.session?.updatedAt || row.node.createdAt || 0;
      row.updated = Number(time) || Date.parse(time) || 0;
      row.unread = unreadKeys.has(row.key);
    }
    return rows.sort((a,b)=>Number(!!b.pinned)-Number(!!a.pinned) || b.updated-a.updated);
  }

  const unreadKeys = new Set();
  let seenChats;
  try { seenChats = JSON.parse(localStorage.getItem('mf-seen-v1')); } catch {}
  function trackChanges() {
    const first = !seenChats;
    seenChats ||= {};
    unreadKeys.clear();
    let changed = first;
    for (const chat of ui.snap.orcaSessions || []) {
      const key = deskKey(chat);
      const version = chat.messageVersion || String(chat.updatedAt || 0);
      const visible = !document.hidden && ui.inspectorOpen && !byId('modal-backdrop').open
        && activePage()?.nodes.some(n=>n.id===ui.inspectorNodeId && deskKey(n)===key);
      if (first || visible) {
        if (seenChats[key] !== version) { seenChats[key]=version; changed=true; }
      } else if (seenChats[key] !== version && !ui.snap.desk?.[key]?.archived) unreadKeys.add(key);
    }
    if (changed) try { localStorage.setItem('mf-seen-v1',JSON.stringify(seenChats)); } catch {}
    const badge = byId('desk-count');
    badge.textContent = unreadKeys.size || '';
    badge.hidden = !unreadKeys.size;
  }

  async function openDeskRow(row) {
    closeModal();
    closeInspector();
    const {page,item,node,session,unlinked} = row;
    if (!page) {
      openProject(item,session);
      return;
    }
    if (pendingProject || activePage()?.id !== page.id) selectPage(page.id);
    if (unlinked) return continueSession({page:page.id,session:session.orcaSessionId,host:session.host});
    locateTask(node.id);
  }

  function browseTasks() {
    const filters = {
      '全部': () => true,
      '置顶': r=>r.pinned,
      '未读': r=>r.unread,
      '本项目': r=>r.page?.id === activePage()?.id,
      '运行中': ({node:n})=>n.liveState==='working' || ui.busyNodes.has(n.id),
      '待处理': ({node:n})=>['waiting','blocked','offline'].includes(n.liveState) || !findHostMeta(n.host).online,
      '有产出': ({node})=>node.outputs?.length,
      '已归档': r=>r.archived
    };
    openModal(`<div class="picker-head"><strong>工作台 · 最近任务与会话</strong><button class="mini-tool" data-action="close-modal" aria-label="关闭">${ICONS.close}</button></div>
      <input class="finder" id="task-query" placeholder="搜索全部项目、任务、会话、机器或模型" aria-label="查找任务">
      <div class="filters"></div><div class="results"></div><small>置顶与归档仅整理工作台，保留项目中的原始会话。</small>`);
    const panel = byId('modal-panel'), input = byId('task-query');
    let filter = '全部';
    function draw() {
      const tasks = deskEntries();
      const tabs = panel.querySelector('.filters');
      const match = (r,f)=>f==='已归档' ? r.archived : !r.archived && filters[f](r);
      tabs.replaceChildren();
      for (const label of Object.keys(filters)) {
        const button = document.createElement('button');
        button.textContent = label+' '+tasks.filter(r=>match(r,label)).length;
        button.setAttribute('aria-pressed',label===filter);
        button.onclick = ()=>{ filter=label; draw(); };
        tabs.append(button);
      }
      const results = panel.querySelector('.results');
      results.replaceChildren();
      for (const r of tasks) {
        const {node:n,session:s,item,group,page} = r;
        const host = stripLeadingEmoji(findHostMeta(n.sessionHost || n.host).label);
        if (!match(r,filter) || ![page?.title,item.label,group,n.title,n.note,host,n.model,n.agent,s?.workspace,s?.title]
          .join(' ').toLowerCase().includes(input.value.trim().toLowerCase())) continue;
        const line = document.createElement('div');
        line.className='desk-line';
        const row=document.createElement('button');
        row.className='result-row';
        const when = r.updated > 1e12 ? new Date(r.updated).toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'}) : '';
        row.innerHTML=`<span><b>${r.unread?'● ':''}${esc(n.title)}</b><small>${esc(item.label)} · ${esc(host)}${when?' · '+esc(when):''}</small></span><span>${activity(n)}</span>`;
        row.onclick=()=>runUiTask(()=>openDeskRow(r));
        line.append(row);
        for (const [flag,label] of [['pinned',r.pinned?'取消置顶':'置顶'],['archived',r.archived?'恢复':'归档']]) {
          if (r.archived && flag==='pinned') continue;
          const btn=document.createElement('button');
          btn.className='mini-tool';
          btn.textContent=label;
          btn.onclick=()=>runUiTask(async()=>{
            btn.disabled=true;
            try {
              const result=await callHub('mindflow.mutate',{op:'setDeskFlag',key:r.key,flag,value:!r[flag]});
              ui.snap.desk=result.desk;
              trackChanges();
              if (input.isConnected) draw();
            } finally { btn.disabled=false; }
          });
          line.append(btn);
        }
        results.append(line);
      }
      if (!results.children.length) results.textContent='没有匹配的任务';
    }
    input.oninput=draw;
    input.onkeydown=e=>{ if (e.key==='Enter' && !e.isComposing) panel.querySelector('.result-row')?.click(); };
    draw();
    input.focus();
  }
