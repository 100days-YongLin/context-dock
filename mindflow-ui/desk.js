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
        if (node.kind==='resource') continue;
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
  try { if (typeof localStorage !== 'undefined') seenChats = JSON.parse(localStorage.getItem('mf-seen-v1')); } catch {}

  let notifStore = null;
  let currentNotifItems = [];

  function loadNotifStore() {
    if (notifStore) return notifStore;
    try {
      if (typeof localStorage !== 'undefined') {
        const raw = localStorage.getItem('mf-notif-v1');
        if (raw) notifStore = JSON.parse(raw);
      }
    } catch {}
    if (!notifStore || typeof notifStore !== 'object') {
      notifStore = { seeded: false, seededAt: 0, dismissed: {}, knownDone: {}, runningKeys: {}, finishedAt: {} };
    }
    notifStore.dismissed ||= {};
    notifStore.knownDone ||= {};
    notifStore.runningKeys ||= {};
    notifStore.finishedAt ||= {};
    return notifStore;
  }

  function saveNotifStore() {
    if (!notifStore) return;
    for (const field of ['dismissed', 'knownDone', 'finishedAt']) {
      const keys = Object.keys(notifStore[field] || {});
      if (keys.length > 400) {
        for (const k of keys.slice(0, keys.length - 300)) delete notifStore[field][k];
      }
    }
    const serialized = JSON.stringify(notifStore);
    try {
      if (typeof localStorage !== 'undefined') localStorage.setItem('mf-notif-v1', serialized);
    } catch {}
    if (typeof isOrcaFrame !== 'undefined' && isOrcaFrame && window.orca?.storage?.set) {
      Promise.resolve(window.orca.storage.set('mf-notif-v1', serialized)).catch(() => {});
    }
  }

  async function loadPersistedNotifs() {
    if (typeof isOrcaFrame !== 'undefined' && isOrcaFrame && window.orca?.storage?.get) {
      try {
        const saved = await window.orca.storage.get('mf-notif-v1');
        if (saved) {
          const parsed = typeof saved === 'string' ? JSON.parse(saved) : saved;
          if (parsed && typeof parsed === 'object') {
            notifStore = {
              seeded: Boolean(parsed.seeded),
              seededAt: Number(parsed.seededAt) || 0,
              dismissed: parsed.dismissed || {},
              knownDone: parsed.knownDone || {},
              runningKeys: parsed.runningKeys || {},
              finishedAt: parsed.finishedAt || {}
            };
          }
        }
      } catch {}
    }
  }

  function domNotifEl(id) {
    return typeof document !== 'undefined' && typeof document.getElementById === 'function'
      ? document.getElementById(id)
      : null;
  }

  function notifModelShort(node) {
    if (typeof findModelMeta === 'function') {
      const m = findModelMeta(node.launchedAgent || node.agent, node.launchedModel || node.model);
      return String(m.cleanLabel || '').replace(/^Codex\s*·\s*/i, '').trim();
    }
    return node.launchedModel || node.model || node.agent || '';
  }

  function computeNotifications() {
    if (!ui.snap) return [];
    const store = loadNotifStore();
    const firstSeed = !store.seeded;
    let dirty = false;
    if (firstSeed) {
      store.seeded = true;
      store.seededAt = Date.now();
      dirty = true;
    }

    const rows = deskEntries();
    const seenRowKeys = new Set();
    const items = [];

    for (const row of rows) {
      seenRowKeys.add(row.key);
      if (row.archived || ui.snap.desk?.[row.key]?.archived) continue;
      const n = row.node;
      const plan = n.planId && typeof findNodePlan === 'function' ? findNodePlan(n) : null;
      const busy = Boolean(ui.busyNodes && ui.busyNodes.has(n.id));
      const online = typeof findHostMeta === 'function'
        ? findHostMeta(n.sessionHost || n.host).online !== false
        : true;

      const isPlanRunning = Boolean(plan && ['running', 'sending'].includes(plan.state));
      const isStepRunning = n.planStepState === 'sending' || n.planStepState === 'running';
      const isChatRunning = !plan && online && ['working', 'waiting', 'blocked'].includes(n.liveState);
      const confirmed = isPlanRunning || isStepRunning || isChatRunning;

      if (confirmed || (!plan && busy)) {
        // A failed optimistic send must not turn the previous answer into a new completion.
        const startedAt = store.runningKeys[row.key] || Date.now();
        if (confirmed && !store.runningKeys[row.key]) {
          store.runningKeys[row.key] = startedAt;
          dirty = true;
        }
        if (confirmed && store.finishedAt[row.key]) {
          delete store.finishedAt[row.key];
          dirty = true;
        }
        const att = plan?.attention ? ':att:' + plan.rev : '';
        const token = confirmed ? 'run:' + startedAt + att : 'sending:' + row.key;
        const muted = store.dismissed[row.key] === token;
        items.push({
          key: row.key,
          kind: 'running',
          token,
          muted,
          row,
          sortTime: startedAt,
          attention: Boolean(plan?.attention || n.liveState === 'blocked')
        });
        continue;
      }

      let doneToken = '';
      if (plan) {
        if (plan.state === 'done' || (plan.failed > 0 && !['draft', 'cancelled'].includes(plan.state))) {
          doneToken = 'plan-done:' + plan.id + ':' + plan.rev + ':' + plan.state;
        }
      } else if (n.orcaSessionId && n.liveState !== 'offline' && n.liveState !== 'idle') {
        const msgSig = row.session?.messageVersion ||
          (n.lastAssistantMessage ? n.lastAssistantMessage.slice(0, 120) : '') ||
          (row.updated ? String(row.updated) : '');
        if (msgSig) doneToken = 'done:' + n.orcaSessionId + ':' + msgSig;
      }

      if (!doneToken) {
        if (store.runningKeys[row.key]) {
          delete store.runningKeys[row.key];
          dirty = true;
        }
        continue;
      }

      const wasRunning = Boolean(store.runningKeys[row.key]);
      if (wasRunning) {
        delete store.runningKeys[row.key];
        store.finishedAt[row.key] = Date.now();
        dirty = true;
      }

      if (firstSeed) {
        if (store.knownDone[row.key] !== doneToken) {
          store.knownDone[row.key] = doneToken;
          dirty = true;
        }
        continue;
      }

      if (!store.knownDone[row.key] && !wasRunning) {
        const recentNode = row.page?.nodes?.some(x => x.id === n.id && Number(x.createdAt || 0) >= (store.seededAt || 0) - 30000);
        const isHistorical = row.updated > 0 && store.seededAt > 0 && row.updated < store.seededAt - 30000 && !recentNode;
        if (isHistorical) {
          store.knownDone[row.key] = doneToken;
          dirty = true;
          continue;
        }
      }

      if (store.dismissed[row.key] === doneToken) {
        if (store.knownDone[row.key] !== doneToken) {
          store.knownDone[row.key] = doneToken;
          dirty = true;
        }
        continue;
      }

      if (store.knownDone[row.key] === doneToken && !wasRunning && !store.finishedAt[row.key]) {
        continue;
      }

      if (!store.finishedAt[row.key]) {
        store.finishedAt[row.key] = row.updated > 1e12 ? row.updated : Date.now();
        dirty = true;
      }
      items.push({
        key: row.key,
        kind: 'finished',
        token: doneToken,
        muted: false,
        row,
        sortTime: store.finishedAt[row.key],
        failed: Boolean(plan?.failed)
      });
    }

    if (dirty) saveNotifStore();
    items.sort((a,b) => Number(b.kind==='running') - Number(a.kind==='running')
      || Number(!!b.attention) - Number(!!a.attention) || b.sortTime - a.sortTime);
    currentNotifItems = items;
    return items;
  }

  function activeNotifications() {
    return currentNotifItems.filter(x => !x.muted);
  }

  function dismissNotification(key) {
    const store = loadNotifStore();
    const hit = currentNotifItems.find(x => x.key === key);
    if (!hit) return;
    store.dismissed[key] = hit.token;
    if (hit.kind === 'finished') {
      store.knownDone[key] = hit.token;
      delete store.finishedAt[key];
    }
    if (hit.row.session && seenChats) {
      const ver = hit.row.session.messageVersion || String(hit.row.session.updatedAt || 0);
      seenChats[key] = ver;
      try { if (typeof localStorage !== 'undefined') localStorage.setItem('mf-seen-v1', JSON.stringify(seenChats)); } catch {}
    }
    saveNotifStore();
    syncNotificationUi();
    if (typeof renderChrome === 'function') renderChrome();
  }

  function clearAllNotifications() {
    const store = loadNotifStore();
    let changed = false;
    for (const hit of currentNotifItems) {
      if (hit.muted) continue;
      store.dismissed[hit.key] = hit.token;
      if (hit.kind === 'finished') {
        store.knownDone[hit.key] = hit.token;
        delete store.finishedAt[hit.key];
      }
      if (hit.row.session && seenChats) {
        seenChats[hit.key] = hit.row.session.messageVersion || String(hit.row.session.updatedAt || 0);
      }
      changed = true;
    }
    if (changed) {
      try { if (typeof localStorage !== 'undefined') localStorage.setItem('mf-seen-v1', JSON.stringify(seenChats)); } catch {}
      saveNotifStore();
    }
    syncNotificationUi();
    if (typeof renderChrome === 'function') renderChrome();
  }

  async function jumpToNotification(key) {
    const hit = currentNotifItems.find(x => x.key === key);
    if (!hit) return;
    const row = hit.row;
    dismissNotification(key);
    closeNotifPopover();
    await openDeskRow(row);
  }

  function renderNotifRowHtml(hit) {
    const { row } = hit;
    const n = row.node;
    const host = typeof findHostMeta === 'function'
      ? stripLeadingEmoji(findHostMeta(n.sessionHost || n.host).label)
      : (n.host || '');
    const model = notifModelShort(n);
    const statusText = hit.kind === 'running'
      ? (typeof activity === 'function' ? activity(n) : '运行中')
      : (hit.failed ? '需处理' : '已完成');
    const meta = [row.item?.label || row.page?.title, model, host].filter(Boolean).join(' · ');
    const plan = n.planId && typeof findNodePlan === 'function' ? findNodePlan(n) : null;
    const rawSum = plan
      ? (plan.summary || n.lastAssistantMessage || plan.goal || '')
      : (n.lastAssistantMessage || row.session?.lastPreview || n.note || n.prompt || '');
    const cleanSum = String(rawSum || '').replace(/\s+/g, ' ').trim().slice(0, 88);
    const dotCls = hit.kind === 'running' ? 'working' : (hit.failed ? 'working' : 'done');
    const tagCls = hit.kind === 'running' ? 'running' : (hit.failed ? 'warn' : 'done');
    return `<div class="notif-item ${hit.kind}" data-notif-key="${esc(hit.key)}">
      <button type="button" class="notif-main" data-action="jump-notif" data-notif-key="${esc(hit.key)}" title="点击跳转到该任务${hit.muted ? '' : '并消除通知'}">
        <span class="notif-title-line">
          <span class="dot ${dotCls}"></span>
          <b>${esc(n.title)}</b>
          <span class="notif-state-tag ${tagCls}">${esc(statusText)}</span>
        </span>
        <span class="notif-meta-line">${esc(meta)}</span>
        ${cleanSum ? `<span class="notif-sum-line">${esc(cleanSum)}</span>` : ''}
      </button>
      ${hit.muted ? '' : `<button type="button" class="mini-tool notif-dismiss" data-action="dismiss-notif" data-notif-key="${esc(hit.key)}" title="手动消除通知" aria-label="消除通知 ${esc(n.title)}">${ICONS.close}</button>`}
    </div>`;
  }

  function syncNotificationUi() {
    const items = computeNotifications();
    const btn = domNotifEl('notif-btn');
    if (!btn || typeof ICONS === 'undefined') return;
    const runningList = items.filter(x => x.kind === 'running' && !x.muted);
    const mutedRunning = items.filter(x => x.kind === 'running' && x.muted);
    const finishedList = items.filter(x => x.kind === 'finished');
    const totalActive = runningList.length + finishedList.length;

    btn.classList.toggle('has-active', totalActive > 0);
    btn.setAttribute('aria-expanded', String(Boolean(ui.notifOpen)));
    if (totalActive > 0) {
      btn.innerHTML = `${ICONS.bell}` +
        (runningList.length ? `<span class="notif-pill running"><span class="dot working"></span><span>运行中 ${runningList.length}</span></span>` : '') +
        (finishedList.length ? `<span class="notif-pill finished"><span class="dot done"></span><span>已完成 ${finishedList.length}</span></span>` : '');
    } else if (mutedRunning.length > 0) {
      btn.innerHTML = `${ICONS.bell}<span class="hide-mobile-text">通知</span><span class="dot working" title="后台运行中 ${mutedRunning.length}"></span>`;
    } else {
      btn.innerHTML = `${ICONS.bell}<span class="hide-mobile-text">通知</span>`;
    }

    const pop = domNotifEl('notif-popover');
    if (pop && ui.notifOpen) {
      paintNotifPopover(pop, runningList, finishedList, mutedRunning);
      positionNotifPopover(btn, pop);
    }
  }

  function paintNotifPopover(pop, runningList, finishedList, mutedRunning) {
    const totalActive = runningList.length + finishedList.length;
    let body = '';
    if (runningList.length > 0) {
      body += `<div class="notif-sec-label">运行中 · ${runningList.length}</div>` + runningList.map(renderNotifRowHtml).join('');
    }
    if (finishedList.length > 0) {
      body += `<div class="notif-sec-label">已完成 · ${finishedList.length}</div>` + finishedList.map(renderNotifRowHtml).join('');
    }
    if (!totalActive) {
      body += `<div class="notif-empty">暂无新的运行或完成通知</div>`;
    }
    if (mutedRunning.length > 0) {
      body += `<div class="notif-sec-label muted">后台仍在运行（已消除通知 · ${mutedRunning.length}）</div>` + mutedRunning.map(renderNotifRowHtml).join('');
    }
    pop.innerHTML = `<div class="notif-head">
      <strong>任务动态通知</strong>
      ${totalActive > 0 ? `<button type="button" class="mini-tool" data-action="clear-all-notifs">全部消除</button>` : ''}
    </div>
    <div class="notif-list">${body}</div>`;
  }

  function positionNotifPopover(btn, pop) {
    const rect = btn.getBoundingClientRect();
    const pw = pop.offsetWidth || 356;
    let left = rect.right - pw;
    if (left + pw > window.innerWidth - 10) left = window.innerWidth - pw - 10;
    if (left < 10) left = 10;
    const row = btn.closest('.subprojects');
    const top = (row || btn).getBoundingClientRect().bottom + 4;
    pop.style.maxHeight = Math.min(440, Math.max(200, window.innerHeight - top - 14)) + 'px';
    pop.style.left = Math.round(left) + 'px';
    pop.style.top = Math.round(top) + 'px';
  }

  function toggleNotifPopover() {
    const btn = domNotifEl('notif-btn');
    const pop = domNotifEl('notif-popover');
    if (!btn || !pop) return;
    if (ui.notifOpen) {
      closeNotifPopover();
      return;
    }
    if (typeof closePopMenu === 'function') closePopMenu();
    ui.notifOpen = true;
    pop.classList.add('open');
    syncNotificationUi();
    pop.showPopover?.();
    positionNotifPopover(btn, pop);
  }

  function closeNotifPopover() {
    const pop = domNotifEl('notif-popover');
    const btn = domNotifEl('notif-btn');
    if (pop && (ui.notifOpen || pop.classList.contains('open'))) {
      pop.hidePopover?.();
      pop.classList.remove('open');
    }
    ui.notifOpen = false;
    btn?.setAttribute('aria-expanded', 'false');
  }

  function trackChanges() {
    const first = !seenChats;
    seenChats ||= {};
    unreadKeys.clear();
    let changed = first;
    for (const chat of ui.snap.orcaSessions || []) {
      const key = deskKey(chat);
      const version = chat.messageVersion || String(chat.updatedAt || 0);
      const visible = !document.hidden && ui.inspectorOpen && !byId('modal-backdrop')?.open
        && activePage()?.nodes.some(n=>n.id===ui.inspectorNodeId && deskKey(n)===key);
      if (first || visible) {
        if (seenChats[key] !== version) { seenChats[key]=version; changed=true; }
      } else if (seenChats[key] !== version && !ui.snap.desk?.[key]?.archived) unreadKeys.add(key);
    }
    if (changed) try { if (typeof localStorage !== 'undefined') localStorage.setItem('mf-seen-v1',JSON.stringify(seenChats)); } catch {}
    syncNotificationUi();
    const badge = byId('desk-count');
    if (badge) {
      badge.textContent = unreadKeys.size || '';
      badge.hidden = !unreadKeys.size;
    }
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
              renderChrome();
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
