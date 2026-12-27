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
    const index = projectSessionIndex(ui.snap);
    for (const row of rows) row.session = chats.get(row.key);
    for (const group of groups) for (const item of group.items) {
      const page = item.page || {workDir:item.dir,projectHost:item.host,nodes:[]};
      for (const session of projectSessions(page,index)) {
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
    for (const field of ['dismissed', 'knownDone', 'finishedAt', 'recentlySeenAt', 'childFailures']) {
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
              dismissed: parsed.dismissed || {},childFailures:parsed.childFailures || {},
              knownDone: parsed.knownDone || {},
              runningKeys: parsed.runningKeys || {},
              finishedAt: parsed.finishedAt || {}, recentlySeenAt: parsed.recentlySeenAt || {}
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

  function notificationTrees(rows) {
    const pages=new Map(), trees=new Map();
    for (const row of rows) {
      if (row.archived) continue;
      if (!pages.has(row.item.editKey)) pages.set(row.item.editKey,{nodes:new Map(),sessions:new Map(),rows:[]});
      const page=pages.get(row.item.editKey);
      page.rows.push(row);
      if (!row.unlinked) {
        page.nodes.set(row.node.id,row);
        if (row.node.orcaSessionId) page.sessions.set(row.node.orcaSessionId,row);
      }
    }
    for (const {nodes,sessions,rows} of pages.values()) for (const row of rows) {
      let root=row.unlinked ? sessions.get(row.session.parentSessionId) || row : row;
      const visited=new Set();
      while (nodes.has(root.node.parentId)) {
        if (visited.has(root)) {
          // Pick the same representative regardless of where a malformed loop was entered.
          const path=[...visited];
          const cycle=path.slice(path.indexOf(root));
          root=cycle.sort((a,b)=>a.node.id.localeCompare(b.node.id))[0];
          break;
        }
        visited.add(root);
        root=nodes.get(root.node.parentId);
      }
      if (!trees.has(root)) trees.set(root,[root]);
      const n=row.node;
      if (root!==row && (n.orcaSessionId || n.planId || n.planStepState==='done' || selfNodeRunning(n,taskHost(n,row.page)))) {
        trees.get(root).push(row);
      }
    }
    return trees.values();
  }

  function memberCompletion({node:n,session,updated,plan}) {
    if (plan) return plan.state==='done' || (plan.failed>0 && !['draft','cancelled'].includes(plan.state))
      ? 'plan-done:'+plan.id+':'+plan.rev+':'+plan.state : '';
    if (!n.orcaSessionId || ['offline','idle','interrupted','cancelled','stopped'].includes(n.liveState) || (n.recovery && recoveryNotice(n))) return '';
    const msg=n.lastAssistantMessage || '';
    const sig=session?.messageVersion || (msg ? msg.length+':'+msg.slice(-120) : updated || n.liveState);
    return sig ? 'done:'+n.orcaSessionId+':'+sig : '';
  }

  // Witness an actual transition between turns. Neither age nor activity
  // timestamps alone say which dispatch a child belonged to.
  function observeChildFailures(store) {
    let changed=false;
    for (const page of ui.snap.pages || []) for (const node of page.nodes || []) {
      if (node.liveState!=='failed') continue;
      const record=failureRecord(page,node);
      if (!record?.key) continue;
      const {owner,key,parent,saved}=record;
      if (saved?.key===key && (saved.history || saved.keep)) continue;
      const sid=parent.orcaSessionId;
      const ended=Boolean(sid && ['done','interrupted','cancelled','stopped'].includes(parent.liveState) &&
        !parent.hasPendingQuestion && !parent.sessionBlocked && !ui.busyNodes?.has(parent.id));
      const next=saved?.key===key && sid && ((saved.sid && saved.sid!==sid) ||
        (saved.ended && ['working','waiting'].includes(parent.liveState)));
      if (saved?.key===key && !next && (!ended || saved.ended)) continue;
      (store.childFailures ??= {})[owner]={key,sid,ended,history:record.historical || Boolean(next)};
      changed=true;
    }
    return changed;
  }

  function computeNotifications() {
    if (!ui.snap) return [];
    const store = loadNotifStore();
    const firstSeed = !store.seeded;
    let dirty = observeChildFailures(store);
    if (firstSeed) {
      store.seeded = true;
      store.seededAt = Date.now();
      dirty = true;
    }

    const items = [];
    for (const members of notificationTrees(deskEntries())) {
      const row=members[0];
      const key=members.length>1 ? 'tree:'+row.page.id+':'+row.node.id : row.key;
      // A newly launched child can join an already muted parent mid-turn.
      if (key!==row.key && store.runningKeys[row.key] && !store.runningKeys[key]) {
        store.runningKeys[key]=store.runningKeys[row.key];
        if (store.dismissed[row.key]) store.dismissed[key]=store.dismissed[row.key];
        delete store.runningKeys[row.key];
        dirty=true;
      }
      const alerts=[];
      for (const member of members) {
        const n=member.node;
        member.title=displayTaskTitle(n);
        member.failureLabel=n.liveState==='failed' && failureRecord(member.page,n)?.label;
        member.question=needsAnswer(n);
        member.plan=findNodePlan(n);
        member.confirmed=selfNodeRunning(n,taskHost(n,member.page),member.plan,false);
        member.running=member.confirmed || Boolean(ui.busyNodes?.has(n.id));
        if (notifAttention(member)) alerts.push(member.key+':'+(n.pendingQuestionKey || member.plan?.rev || 'blocked'));
      }
      const updated=Math.max(...members.map(m=>m.updated));
      const failures=members.filter(m=>m.node.liveState==='failed' && !m.running && !m.failureLabel);
      if (failures.length) {
        const token='failure:'+JSON.stringify(failures.map(m=>[m.key,m.node.failureKey || m.node.lastError || m.updated]));
        if (store.runningKeys[key]) { delete store.runningKeys[key]; dirty=true; }
        if (store.dismissed[key]!==token) items.push({key,token,row,members,failed:true,attention:true,
          kind:'failed',sortTime:updated,summary:failures[0].node.lastError,running:members.some(m=>m.running)});
        if (!members.some(m=>m.running) || store.dismissed[key]!==token) continue;
      }
      if (members.some(m=>m.running)) {
        const confirmed=members.some(m=>m.confirmed);
        const startedAt=store.runningKeys[key] || Date.now();
        if (confirmed && !store.runningKeys[key]) {
          store.runningKeys[key]=startedAt;
          delete store.finishedAt[key];
          dirty=true;
        }
        const token=(store.runningKeys[key] ? 'run:'+startedAt : 'sending:'+key) +
          (alerts.length ? ':att:'+JSON.stringify(alerts.sort()) : '');
        items.push({key,kind:'running',token,muted:store.dismissed[key]===token,row,members,
          sortTime:startedAt,question:members.some(m=>m.question),attention:Boolean(alerts.length)});
        continue;
      }

      const signatures=members.map(memberCompletion).filter(Boolean).sort();
      const doneToken=signatures.length>1 ? JSON.stringify(signatures) : signatures[0];
      if (!doneToken) {
        if (store.runningKeys[key]) {
          delete store.runningKeys[key];
          dirty = true;
        }
        continue;
      }

      const wasRunning = Boolean(store.runningKeys[key]);
      if (wasRunning) {
        delete store.runningKeys[key];
        store.finishedAt[key] = Date.now();
        dirty = true;
      }

      if (firstSeed) {
        if (store.knownDone[key] !== doneToken) {
          store.knownDone[key] = doneToken;
          dirty = true;
        }
        continue;
      }

      if (!store.knownDone[key] && !wasRunning) {
        const recentNode = members.some(m=>Number(m.node.createdAt || 0) >= (store.seededAt || 0) - 30000);
        const isHistorical = updated > 0 && store.seededAt > 0 && updated < store.seededAt - 30000 && !recentNode;
        if (isHistorical) {
          store.knownDone[key] = doneToken;
          dirty = true;
          continue;
        }
      }

      if (store.dismissed[key] === doneToken) {
        if (store.knownDone[key] !== doneToken) {
          store.knownDone[key] = doneToken;
          dirty = true;
        }
        continue;
      }

      if (store.knownDone[key] === doneToken && !wasRunning && !store.finishedAt[key]) {
        continue;
      }

      if (!store.finishedAt[key]) {
        store.finishedAt[key] = updated > 1e12 ? updated : Date.now();
        dirty = true;
      }
      items.push({
        key,members,
        kind: 'finished',
        token: doneToken,
        muted: false,
        row,
        sortTime: store.finishedAt[key],
        failed: members.some(notifAttention)
      });
    }

    if (dirty) saveNotifStore();
    items.sort((a,b) => Number(b.kind==='running') - Number(a.kind==='running')
      || Number(!!b.question) - Number(!!a.question)
      || Number(!!b.attention) - Number(!!a.attention) || b.sortTime - a.sortTime);
    currentNotifItems = items;
    return items;
  }

  function activeNotifications() {
    return currentNotifItems.filter(x => !x.muted);
  }

  // Both single-task and grouped notifications carry the root row, even in overview clones.
  function unreadRootIds(pageId) {
    return new Set(currentNotifItems.filter(hit=>hit.kind==='finished' && !hit.muted && !hit.failed &&
      !hit.row.unlinked && hit.row.page?.id===pageId &&
      !hit.members.some(m=>m.node.liveState==='interrupted')).map(hit=>hit.row.node.id));
  }

  function markNotificationSeen(store,hit) {
    store.dismissed[hit.key]=hit.token;
    if (hit.kind==='finished') {
      store.knownDone[hit.key]=hit.token;
      // Reading a result clears its badge, but the tree stays in the one-hour overview.
      (store.recentlySeenAt ??= {})[hit.key]=store.finishedAt[hit.key];
      for (const [key,at] of Object.entries(store.recentlySeenAt)) {
        if (Date.now()-at>3600000) delete store.recentlySeenAt[key];
      }
      delete store.finishedAt[hit.key];
    }
    for (const {key,session} of hit.members) {
      if (session && seenChats) seenChats[key]=session.messageVersion || String(session.updatedAt || 0);
    }
  }

  function dismissNotification(key) {
    const store = loadNotifStore();
    const hit = currentNotifItems.find(x => x.key === key);
    if (!hit) return;
    markNotificationSeen(store,hit);
    try { localStorage.setItem('mf-seen-v1', JSON.stringify(seenChats)); } catch {}
    saveNotifStore();
    syncNotificationUi();
    if (typeof renderChrome === 'function') renderChrome();
    if (typeof renderWorkflowTrees === 'function') renderWorkflowTrees(false);
  }

  function clearAllNotifications() {
    const store = loadNotifStore();
    let changed = false;
    for (const hit of currentNotifItems) {
      if (hit.muted) continue;
      markNotificationSeen(store,hit);
      changed = true;
    }
    if (changed) {
      try { if (typeof localStorage !== 'undefined') localStorage.setItem('mf-seen-v1', JSON.stringify(seenChats)); } catch {}
      saveNotifStore();
    }
    syncNotificationUi();
    if (typeof renderChrome === 'function') renderChrome();
    if (typeof renderWorkflowTrees === 'function') renderWorkflowTrees(false);
  }

  // Current holds are independent of dismissible tree notifications. Never
  // store prompts/errors, or collapse two tasks that share a session.
  function blockedTasks() {
    const rows=[];
    for (const page of ui.snap?.pages || []) for (const node of page.nodes || []) {
      if (node.kind==='resource' || isLegacyCodex(node)) continue;
      const issue=downstreamBlockerInfo(page,node);
      const reason=issue?.reason || (needsAnswer(node)?'等你答复':'');
      if (!reason) continue;
      const action=issue?.action || (node.sessionBlocked?'核对并恢复派发':ui.hasUnconfirmedSend?.(page,node)?'核对会话，勿重复发送':
        needsAnswer(node)?'打开对话确认':node.messageQueue?.length?'检查 '+node.messageQueue.length+' 条待发':'查看对话');
      rows.push({page,node,reason,action,checking:issue?.checking,key:'hold:'+JSON.stringify([page.id,node.id])});
    }
    return rows;
  }

  async function jumpToNotification(key,memberId) {
    if (key?.startsWith('hold:')) {
      const row=blockedTasks().find(item=>item.key===key);
      closeNotifPopover();
      if (row) await openDeskRow(row);
      return;
    }
    const hit = currentNotifItems.find(x => x.key === key);
    if (!hit) return;
    const row = memberId ? hit.members.find(m=>(m.node.id || m.key)===memberId) : hit.row;
    if (!row) return;
    if (hit.kind==='finished') dismissNotification(key);
    closeNotifPopover();
    await openDeskRow(row);
  }

  function notifMicroModel(node) {
    const name = notifModelShort(node).replace(/^(?:Codex|Antigravity)\s*·\s*/i,'');
    const astra = name.match(/^gpt[- ]([\d.]+)[- ]astra/i);
    if (astra) return 'Astra '+astra[1];
    const claude = name.match(/^(?:claude[- ])?(opus|sonnet)[- ](\d+)(?:[.-](\d+))?/i);
    if (claude) return (claude[1].toLowerCase()==='opus'?'Opus ':'Sonnet ')+claude[2]+(claude[3]?'.'+claude[3]:'');
    return name.replace(/^gemini[- ]\d+(?:\.\d+)?[- ]/i,'').replace(/^./,c=>c.toUpperCase()).slice(0,12);
  }

  function notifAttention(member) {
    return !member.failureLabel && (member.question || ['blocked','failed'].includes(member.node.liveState) || member.plan?.attention || member.plan?.failed);
  }

  const directTurn=member=>member.node.runtime==='direct' && !member.node.planId;
  const finishedLabel=list=>list.some(hit=>hit.members.some(m=>directTurn(m) || m.failureLabel))?'已结束':'已完成';
  function notifChildren(hit) {
    const urgent=[], running=[], done=[];
    for (const member of hit.members.slice(1)) {
      if (notifAttention(member)) urgent.push(member);
      else if (member.running) running.push(member);
      else done.push(member);
    }
    const children = [...urgent,...running,...done];
    const preview = hit.kind==='running' ? Math.min(2,urgent.length+running.length)
      : hit.failed ? Math.min(2,urgent.length) : 0;
    const expanded = ui.expandedNotifGroups.has(hit.key);
    const key = esc(hit.key);
    let toggle = '';
    if (preview<children.length) {
      const hiddenUrgent = Math.max(0,urgent.length-preview);
      const hiddenRunning = Math.max(0,running.length-Math.max(0,preview-urgent.length));
      const records=done.filter(m=>m.failureLabel).length;
      const finished=done.some(directTurn)?'已结束':'已完成';
      const counts = [[hiddenUrgent,'需处理'],[hiddenRunning,'运行中'],[done.length-records,finished],[records,'失败记录']]
        .filter(([count])=>count).map(([count,label])=>count+' 个'+label);
      const summary = expanded ? '▾ 收起子代理明细（共 '+children.length+' 个）'
        : hiddenUrgent || hiddenRunning || records ? '▸ 展开其余 '+counts.join(' · ')
        : hit.kind==='finished' && !preview ? '▸ '+finished+' '+done.length+' 个子代理'
        : '▸ '+(preview?'另有 ':'')+done.length+' 个'+finished+'子代理';
      toggle = `<button type="button" class="notif-toggle" data-action="toggle-notif-group" data-notif-key="${key}" aria-expanded="${expanded}" title="${summary}">${summary}</button>`;
    }
    const rows = children.slice(0,expanded ? children.length : preview).map(m=>{
      const alert = notifAttention(m);
      const label = m.failureLabel || (m.node.liveState==='failed'?'执行失败':m.question?'待确认':alert?'需处理':m.running?'运行中':'');
      const full = m.node.launchedModel || m.node.model || notifModelShort(m.node);
      return `<button type="button" class="notif-member" data-action="jump-notif" data-notif-key="${key}" data-member-id="${esc(m.node.id || m.key)}">
        <span class="dot ${m.node.liveState==='failed'?'failed':label?'working':'done'}"></span><b title="${esc(m.title || m.node.title)}">${esc(m.title || m.node.title)}</b>
        <small title="${esc(full)}">${esc(notifMicroModel(m.node))}</small>
        ${label?`<span class="notif-state-tag ${alert?'warn':'running'}">${label}</span>`:''}
      </button>`;
    }).join('');
    const list = rows ? `<div class="notif-sublist${expanded?' expanded':''}">${rows}</div>` : '';
    return expanded ? toggle+list : list+toggle;
  }

  function toggleNotifGroup(key) {
    const set = ui.expandedNotifGroups;
    if (set.has(key)) set.delete(key);
    else set.add(key);
    syncNotificationUi();
  }

  function renderNotifRowHtml(hit) {
    const { row } = hit;
    const n = row.node;
    const host = typeof findHostMeta === 'function'
      ? stripLeadingEmoji(findHostMeta(n.sessionHost || n.host).label)
      : (n.host || '');
    const model = notifMicroModel(n);
    const grouped=hit.members.length>1;
    const statusText = hit.members.some(m=>m.question) ? '待确认' : hit.kind === 'running' && grouped
      ? (hit.attention?'需处理':row.running?'协同运行中':'等待子任务')
      : hit.kind === 'running'
      ? (typeof activity === 'function' ? activity(n,row.page) : '运行中')
      : (hit.failed ? '需处理' : hit.members.some(m=>m.failureLabel) ? '下游有失败记录' : directTurn(row) ? '本轮结束' : '已完成');
    const meta = [row.item?.label || row.page?.title, model, host].filter(Boolean).join(' · ');
    const plan = n.planId && typeof findNodePlan === 'function' ? findNodePlan(n) : null;
    const rawSum = hit.kind==='failed' ? hit.summary || '执行失败' : plan
      ? (plan.summary || n.lastAssistantMessage || plan.goal || '')
      : (n.lastAssistantMessage || row.session?.lastPreview || n.note || browserText(n.prompt || ''));
    const cleanSum = String(rawSum || '').replace(/\s+/g, ' ').trim();
    const dotCls = hit.kind==='failed'?'failed':hit.kind === 'running' ? 'working' : (hit.failed ? 'working' : 'done');
    const tagCls = hit.kind === 'running' ? 'running' : (hit.failed ? 'warn' : 'done');
    const sublist = grouped ? notifChildren(hit) : '';
    return `<div class="notif-item ${hit.kind}${grouped?' notif-group':''}" data-notif-key="${esc(hit.key)}">
      <button type="button" class="notif-main" data-action="jump-notif" data-notif-key="${esc(hit.key)}" title="点击跳转到该任务${hit.kind==='finished' ? '并消除通知' : ''}">
        <span class="notif-title-line">
          <span class="dot ${dotCls}"></span>
          <b>${esc(row.title || n.title)}</b>
          <span class="notif-state-tag ${tagCls}">${esc(statusText)}</span>
        </span>
        <span class="notif-meta-line">${esc(meta)}</span>
        ${cleanSum && cleanSum !== n.title ? `<span class="notif-sum-line">${esc(cleanSum.slice(0,88))}</span>` : ''}
      </button>
      ${sublist}
      ${hit.muted ? '' : `<button type="button" class="mini-tool notif-dismiss" data-action="dismiss-notif" data-notif-key="${esc(hit.key)}" title="手动消除通知" aria-label="消除通知 ${esc(row.title || n.title)}">${ICONS.close}</button>`}
    </div>`;
  }

  function syncNotificationUi() {
    const items = computeNotifications();
    const btn = domNotifEl('notif-btn');
    if (!btn || typeof ICONS === 'undefined') return;
    const runningList = items.filter(x => x.kind === 'running' && !x.muted);
    const mutedRunning = items.filter(x => x.kind === 'running' && x.muted);
    const finishedList = items.filter(x => x.kind === 'finished');
    const holds=blockedTasks();
    const held=new Set(holds.map(row=>row.node));
    const failures=items.filter(x=>x.kind==='failed' && !x.members.some(m=>held.has(m.node)));
    const checking=holds.filter(row=>row.checking).length;
    const attention=holds.length+failures.length-checking;
    const totalActive = runningList.length + finishedList.length + attention;

    btn.setAttribute('aria-label','任务通知'+(attention?'，需处理 '+attention+' 项':'')+(checking?'，自动核对中 '+checking+' 项':''));
    btn.title=attention?'查看阻塞任务与通知':'任务通知';
    btn.classList.toggle('has-active', totalActive > 0);
    btn.setAttribute('aria-expanded', String(Boolean(ui.notifOpen)));
    if (totalActive > 0) {
      btn.innerHTML = `${ICONS.bell}` +
        (attention ? `<span class="notif-pill failed">需处理 ${attention}</span>` : '') +
        (runningList.length ? `<span class="notif-pill running"><span class="dot working"></span><span>运行中 ${runningList.length}</span></span>` : '') +
        (finishedList.length ? `<span class="notif-pill finished"><span class="dot done"></span><span>${finishedLabel(finishedList)} ${finishedList.length}</span></span>` : '');
    } else if (checking) {
      btn.innerHTML=`${ICONS.bell}<span class="hide-mobile-text">核对中 ${checking}</span>`;
    } else if (mutedRunning.length > 0) {
      btn.innerHTML = `${ICONS.bell}<span class="hide-mobile-text">通知</span><span class="dot working" title="后台运行中 ${mutedRunning.length}"></span>`;
    } else {
      btn.innerHTML = `${ICONS.bell}<span class="hide-mobile-text">通知</span>`;
    }

    const pop = domNotifEl('notif-popover');
    if (pop && ui.notifOpen) {
      paintNotifPopover(pop, runningList, finishedList, mutedRunning, failures, holds);
      positionNotifPopover(btn, pop);
    }
  }

  function paintNotifPopover(pop, runningList, finishedList, mutedRunning, failures=[], holds=[]) {
    const totalActive = runningList.length + finishedList.length + failures.length;
    let body=holds.length?`<div class="notif-sec-label">阻塞任务 · ${holds.length}</div>`+holds.map(({page,node,key,reason,action})=>
      `<div class="notif-item failed"><button type="button" class="notif-main" data-action="jump-notif" data-notif-key="${esc(key)}">
        <span class="notif-title-line"><b>${esc(displayTaskTitle(node))}</b></span>
        <span class="notif-meta-line">${esc(page.title || '工作区')}</span>
        <span class="notif-sum-line">${esc(reason)} · ${esc(action)}</span></button></div>`).join(''):'';
    body += failures.length ? `<div class="notif-sec-label">需处理 · ${failures.length}</div>`+failures.map(renderNotifRowHtml).join('') : '';
    if (runningList.length > 0) {
      body += `<div class="notif-sec-label">运行中 · ${runningList.length}</div>` + runningList.map(renderNotifRowHtml).join('');
    }
    if (finishedList.length > 0) {
      body += `<div class="notif-sec-label">${finishedLabel(finishedList)} · ${finishedList.length}</div>` + finishedList.map(renderNotifRowHtml).join('');
    }
    if (!totalActive && !holds.length) {
      body += `<div class="notif-empty">暂无新的运行或完成通知</div>`;
    }
    if (mutedRunning.length > 0) {
      body += `<div class="notif-sec-label muted">后台仍在运行（已消除通知 · ${mutedRunning.length}）</div>` + mutedRunning.map(renderNotifRowHtml).join('');
    }
    const html = `<div class="notif-head">
      <strong>任务动态通知</strong>
      ${totalActive > 0 ? `<button type="button" class="mini-tool" data-action="clear-all-notifs">全部消除</button>` : ''}
    </div>
    <div class="notif-list">${body}</div>`;
    // Background refreshes should not reset the list or interrupt keyboard navigation.
    if (pop.lastNotifHtml===html) return;
    const scroll = pop.querySelector?.('.notif-list')?.scrollTop || 0;
    const focused = document.activeElement;
    const restore = focused && pop.contains(focused) ? focused.dataset : null;
    pop.innerHTML = html;
    pop.lastNotifHtml = html;
    if (scroll) pop.querySelector('.notif-list').scrollTop = scroll;
    if (restore) {
      const target = [...pop.querySelectorAll('[data-action]')].find(({dataset:d})=>
        d.action===restore.action && d.notifKey===restore.notifKey && d.memberId===restore.memberId);
      target?.focus({preventScroll:true});
    }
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
      '运行中': ({node:n,page})=>selfNodeRunning(n,taskHost(n,page)),
      '待处理': ({node:n})=>['waiting','blocked','offline','failed'].includes(n.liveState) || !findHostMeta(n.host).online,
      '有产出': ({node})=>node.outputs?.length,
      '已归档': r=>r.archived
    };
    openModal(`<div class="picker-head"><strong>快速查找任务与对话</strong><button class="mini-tool" data-action="close-modal" aria-label="关闭">${ICONS.close}</button></div>
      <input class="finder" data-autofocus id="task-query" placeholder="搜索项目、任务、会话 ID、机器或模型" aria-label="查找任务">
      <div class="filters"></div><div class="results"></div><small>置顶与归档不影响原始会话。</small>`);
    const panel = byId('modal-panel'), input = byId('task-query');
    let filter = '全部';
    function draw() {
      const query = input.value.trim();
      const exactId = query.startsWith(sessionIdPrefix);
      const tasks = deskEntries().filter(r => !exactId || (!r.unlinked && r.page &&
        mindflowSessionId(r.page.id,r.node.id) === query));
      const tabs = panel.querySelector('.filters');
      const match = (r,f)=>f==='已归档' ? r.archived : (exactId || !r.archived) && filters[f](r);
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
        if (!match(r,filter) || (!exactId && ![page?.title,item.label,group,n.title,n.note,host,n.model,n.agent,s?.workspace,s?.title]
          .join(' ').toLowerCase().includes(query.toLowerCase()))) continue;
        const line = document.createElement('div');
        line.className='desk-line';
        const row=document.createElement('button');
        row.className='result-row';
        const when = r.updated > 1e12 ? new Date(r.updated).toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'}) : '';
        row.innerHTML=`<span><b>${r.unread?'● ':''}${esc(displayTaskTitle(n))}</b><small>${esc(item.label)} · ${esc(host)}${when?' · '+esc(when):''}</small></span><span>${activity(n,r.page)}</span>`;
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
