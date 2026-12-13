  const byId = id => document.getElementById(id);
  const stateLabels = {working:'运行中', waiting:'等待中', blocked:'需处理', offline:'离线', idle:'待启动', done:'已就绪'};
  const activity = n => ui.busyNodes.has(n.id) ? '派发中' :
    findHostMeta(n.host).online === false ? '离线' :
    n.liveState === 'offline' && n.sessionHost && n.sessionHost !== n.host ? '可接力' :
    stateLabels[n.liveState] || (n.orcaSessionId ? '已就绪' : '待启动');

  function locateTask(id, edit = false) {
    const card = byId('wf-node-' + id);
    if (!card) return;
    void openNodeChat(id);
    if (ui.listView) {
      card.scrollIntoView({block:'center'});
    } else {
      const stage = byId('map-area').getBoundingClientRect();
      const box = card.getBoundingClientRect();
      ui.panX += stage.left + (stage.width - box.width) / 2 - box.left;
      ui.panY += stage.top + Math.max(75, (stage.height - box.height) / 2) - box.top;
      applyViewportTransform();
    }
    if (edit) editTask(id);
  }

  function browseTasks() {
    const tasks = projectGroups(ui.snap).flatMap(group=>group.items.flatMap(({page,label})=>
      page ? projectEntries(page).map(entry=>({page,label,group:group.label,...entry})) : []));
    const filters = {
      '全部': () => true,
      '本项目': (_,page) => page.id === activePage()?.id,
      '运行中': n => n.liveState === 'working' || ui.busyNodes.has(n.id),
      '待处理': n => ['waiting','blocked','offline'].includes(n.liveState) || !findHostMeta(n.host).online,
      '有产出': n => n.outputs?.length
    };
    openModal(`<div class="picker-head"><strong>查找任务和会话</strong><button class="mini-tool" data-action="close-modal" aria-label="关闭">${ICONS.close}</button></div>
      <input class="finder" id="task-query" placeholder="搜索工作区、任务、会话、机器或模型" aria-label="查找任务">
      <div class="filters"></div><div class="results"></div>`);
    const panel = byId('modal-panel');
    const input = byId('task-query');
    let filter = '全部';
    function draw() {
      const tabs = panel.querySelector('.filters');
      tabs.replaceChildren();
      for (const [label,test] of Object.entries(filters)) {
        const button = document.createElement('button');
        button.textContent = label + ' ' + tasks.filter(t => test(t.node,t.page)).length;
        button.setAttribute('aria-pressed', label === filter);
        button.onclick = () => { filter = label; draw(); };
        tabs.append(button);
      }
      const results = panel.querySelector('.results');
      results.replaceChildren();
      for (const {page,label,group,node,session,unlinked} of tasks) {
        const host = stripLeadingEmoji(findHostMeta(node.host).label);
        if (!filters[filter](node,page) || ![page.title,label,group,node.title,node.note,host,node.model,node.agent,session?.workspace,session?.title].join(' ').toLowerCase().includes(input.value.trim().toLowerCase())) continue;
        const row = document.createElement('button');
        row.className = 'result-row';
        row.innerHTML = `<span><b>${esc(node.title)}</b><small>${esc(label)} · ${esc(host)}</small></span><span>${activity(node)}</span>`;
        row.onclick = () => runUiTask(async () => {
          closeModal();
          closeInspector();
          if (pendingProject || activePage()?.id !== page.id) selectPage(page.id);
          if (unlinked) return continueSession({page:page.id,session:session.orcaSessionId,host:session.host});
          locateTask(node.id);
        });
        results.append(row);
      }
      if (!results.children.length) results.textContent = '没有匹配的任务';
    }
    input.oninput = draw;
    input.onkeydown = e => {
      if (e.key === 'Enter' && !e.isComposing) panel.querySelector('.result-row')?.click();
    };
    draw();
    input.focus();
  }

  function browseInputs(nodeId) {
    const page = activePage();
    const target = page.nodes.find(n => n.id === nodeId);
    if (!target) return;
    const shelf = ui.snap.shelf || [];
    openModal(`<div class="picker-head"><strong>添加到「${esc(target.title)}」</strong><button class="mini-tool" data-action="close-modal" aria-label="关闭">${ICONS.close}</button></div>
      <div class="source-actions"><button class="icon-pill-btn" data-action="open-feishu-root">飞书知识库</button><button class="icon-pill-btn" data-action="add-link">＋ 飞书链接</button></div>
      <small>全局规则由执行机器的 MCP 提供。这里选择的资料只挂载到当前任务。</small>
      <input class="finder" id="source-query" placeholder="搜索上下文或工作区" aria-label="搜索上下文">
      <div class="results"></div>`);
    const input = byId('source-query');
    const results = byId('modal-panel').querySelector('.results');
    function draw() {
      results.replaceChildren();
      for (const item of shelf) {
        if (![item.title,item.scope].join(' ').toLowerCase().includes(input.value.trim().toLowerCase())) continue;
        const row = document.createElement('button');
        row.className = 'result-row';
        row.disabled = (target.inputs || []).some(i => i.sourceKey === item.key);
        row.innerHTML = `<span><b>${esc(item.title)}</b><small>${esc(item.scope)}</small></span><span>${row.disabled ? '已添加' : '添加'}</span>`;
        row.onclick = () => runUiTask(async () => {
          closeModal();
          if (page.id !== activePage()?.id) return showToast('工作区已变化，请重新选择');
          await quickMountShelfItem(item, target);
        });
        results.append(row);
      }
      if (!results.children.length) results.textContent = shelf.length ? '没有匹配的上下文' : '暂无资料，可添加飞书链接';
    }
    input.oninput = draw;
    draw();
    input.focus();
  }

  // Keep drafts in this browser tab only. Storage can be unavailable in an Orca frame.
  const drafts = new Map();
  function draftKey(nodeId, kind) {
    return JSON.stringify(['mindflow-v2',ui.snap?.hubConfig?.hubUrl || ui.snap?.hubMode,activePage()?.id,nodeId,kind]);
  }
  function readDraft(key) {
    if (drafts.has(key)) return drafts.get(key);
    try { return sessionStorage.getItem(key); } catch { return null; }
  }
  function storeDraft(key, value) {
    drafts.set(key, value);
    try {
      if (value === null) sessionStorage.removeItem(key);
      else sessionStorage.setItem(key,value);
    } catch {}
  }
  function resizeComposer(el) {
    el.style.height = 'auto';
    el.style.height = Math.min(144,el.scrollHeight + 2) + 'px';
    requestAnimationFrame(drawEdges);
  }
  const composer = byId('ins-input');
  composer.oninput = () => {
    storeDraft(composer.dataset.key, composer.value);
    resizeComposer(composer);
  };
  function restoreComposer(nodeId) {
    const key = draftKey(nodeId,'chat');
    if (composer.dataset.key === key) return;
    ui.chatReqSeq++;
    composer.dataset.key = key;
    const node = activePage().nodes.find(n => n.id === nodeId);
    composer.value = readDraft(key) ?? readDraft(draftKey(nodeId,'card')) ?? (node.orcaSessionId ? '' : node.prompt || '');
    storeDraft(key,composer.value);
    storeDraft(draftKey(nodeId,'card'),null);
    resizeComposer(composer);
  }
  function checkTarget(node) {
    if (!node) return false;
    if (findHostMeta(node.host).online !== false) return true;
    showToast('执行机器离线，请先选择在线机器。草稿已保留');
    return false;
  }
