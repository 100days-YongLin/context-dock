  const groupHistory = new Map();
  const directoryKey = path => String(path || '').normalize('NFC').replace(/\/+$/, '');
  const groupTitle = text => text.split(' - ')[0].trim();
  let pendingProject = null;
  let navigationVersion = 0;
  let nextSelection = null;
  let savingSelection = false;

  // The displayed tab belongs to this panel. Background snapshots are shared by all devices.
  function displayPage(pageId) {
    navigationVersion++;
    pendingProject = null;
    byId('stage').inert = false;
    byId('project-loading').hidden = true;
    closePopMenu();
    if (typeof closeNotifPopover === 'function') closeNotifPopover();
    closeInspector();
    ui.viewPageId = pageId;
    if (typeof savePersistedNavState === 'function') savePersistedNavState(pageId);
    resetViewport();
    byId('canvas-plane').scrollTop = 0;
    renderAll(true);
  }

  async function saveSelection(input,version,session) {
    nextSelection = {input,version,session};
    if (savingSelection) return;
    savingSelection = true;
    try {
      while (nextSelection) {
        const request = nextSelection;
        nextSelection = null;
        try {
          const result = await callHub('mindflow.mutate',request.input);
          if (request.version !== navigationVersion) continue;
          if (request.input.op === 'addPage') {
            ui.snap = result;
            displayPage(result.activePageId);
            if (request.session) {
              const {orcaSessionId,host} = request.session;
              void runUiTask(()=>continueSession({page:result.activePageId,session:orcaSessionId,host}));
            }
          }
        } catch (error) {
          if (request.version !== navigationVersion) continue;
          if (pendingProject) displayPage(activePage().id);
          showToast(request.input.op === 'addPage' ? '打开项目失败 · '+error.message : '当前选择暂未同步 · '+error.message);
        }
      }
    } finally { savingSelection = false; }
  }

  function selectPage(pageId) {
    if (!ui.snap.pages.some(p=>p.id === pageId)) return;
    displayPage(pageId);
    void saveSelection({op:'selectPage',pageId},navigationVersion);
  }

  function tabComparator(keys = []) {
    const rank = new Map(keys.map((key,i)=>[key,i]));
    return (a,b) => (rank.get(a.editKey) ?? keys.length) - (rank.get(b.editKey) ?? keys.length)
      || a.order - b.order;
  }

  // Match old workspaces by directory before falling back to their first node's host.
  function projectGroups(snapshot) {
    const orders = snapshot.tabOrders || {};
    const labels = snapshot.tabLabels || {};
    const projects = snapshot.catalog?.projects || [];
    const groups = new Map();
    function add(key, title, order, item) {
      if (!groups.has(key)) groups.set(key,{key,editKey:'group:'+key,title,order,items:[]});
      groups.get(key).items.push(item);
    }
    const remaining = new Set(snapshot.pages);
    for (const p of projects) {
      const host = p.hostId || 'local';
      const dir = directoryKey(p.workDir);
      if (!dir) continue;
      const unique = projects.filter(other => directoryKey(other.workDir) === dir).length === 1;
      const group = JSON.stringify([host,p.groupId || p.groupName || '']);
      const title = p.groupName || p.hostLabel || '未分组';
      const matches = [...remaining].filter(page => directoryKey(page.workDir) === dir &&
        (page.projectHost ? page.projectHost === host : unique || page.nodes[0]?.host === host));
      for (const page of matches.length ? matches : [null]) {
        if (page) remaining.delete(page);
        add(group,title,p.groupOrder ?? 999,{project:p,page,title:matches.length > 1 ? page.title : p.title,
          editKey:matches.length > 1 ? "page:"+page.id : "project:"+JSON.stringify([host,p.id || dir]),
          order:p.projectOrder ?? 999,host,dir});
      }
    }
    for (const page of remaining) {
      add('custom','其他工作区',1000,{page,editKey:'page:'+page.id,title:page.title,dir:page.workDir || '',order:999});
    }
    const sorted = [...groups.values()].sort(tabComparator(orders.groups));
    for (const g of sorted) {
      g.original = groupTitle(g.title);
      g.label = labels[g.editKey] || g.original;
      if (sorted.some(other => other !== g && (labels['group:'+other.key] || groupTitle(other.title)) === g.label)) {
        g.label += ' · ' + (g.items[0].project?.hostLabel || g.items[0].host || '自建');
      }
      g.items.sort(tabComparator(orders['items:'+g.key]));
      for (const item of g.items) {
        item.original = item.title;
        item.title = labels[item.editKey] || item.title;
      }
      g.items.forEach((item,i)=>{
        item.label = item.title;
        if (g.items.some(other => other !== item && other.title === item.title)) {
          item.label += ' · ' + (item.dir.split('/').at(-2) || i+1);
        }
        if (g.items.slice(0,i).some(other => other.label === item.label)) item.label += ' ('+(i+1)+')';
      });
    }
    return sorted;
  }

  function openProject(item,session) {
    if (!item) return;
    if (item.page) {
      if (pendingProject || item.page.id !== activePage()?.id) selectPage(item.page.id);
      return;
    }
    const p = item.project;
    if (pendingProject?.host === item.host && pendingProject.dir === item.dir) return;
    ui.viewPageId = activePage()?.id;
    pendingProject = item;
    closePopMenu();
    if (typeof closeNotifPopover === 'function') closeNotifPopover();
    closeInspector();
    byId('stage').inert = true;
    const loading = byId('project-loading');
    loading.hidden = false;
    loading.textContent = '正在打开 '+item.label+'…';
    renderChrome();
    void saveSelection({op:'addPage',reuseProject:true,title:p.title,
      workDir:p.workDir,host:p.hostId || 'local'},++navigationVersion,session);
  }

  function renameOption(host, noun) {
    const device = ui.snap.catalog.hosts.find(h => h.id === host);
    if (!device?.canRename) return '<small>仅保存在 MindFlow。当前设备或条目不支持同步改名。</small>';
    return `<label><input type="checkbox" id="sync-orca" checked> 同步修改 ${esc(device.label || host)} 的 Orca ${noun}名称</label>`;
  }

  function editTab(entry,kind,scope) {
    const key = entry.editKey;
    const current = ui.snap.tabLabels?.[key];
    const project = ui.snap.catalog.projects.find(p => p.id && key === 'project:'+JSON.stringify([p.hostId || 'local',p.id]));
    const source = project?.fullName || entry.original;
    openModal(`<div class="picker-head"><strong>编辑${kind}名称</strong>
      <button class="mini-tool" data-action="close-modal" aria-label="关闭">${ICONS.close}</button></div>
      <label for="tab-name">显示名称</label>
      <input id="tab-name" class="finder" maxlength="100" value="${esc(current || source)}">
      ${project ? renameOption(project.hostId || 'local','子项目') : '<small>仅修改 MindFlow 显示名。Orca 暂不支持同步此项。</small>'}
      <small>原名为「${esc(source)}」。不会更改文件夹路径。</small>
      <div class="picker-head"><button class="icon-pill-btn" id="reset-tab" ${current?'':'disabled'}>恢复原名</button>
      ${ui.snap.tabOrders?.[scope]?.length ? '<button class="icon-pill-btn" id="reset-order">恢复默认顺序</button>' : ''}
      <button id="save-tab" class="icon-pill-btn primary">保存</button></div>`);
    const field = byId('tab-name'), save = byId('save-tab'), reset = byId('reset-tab');
    const submit = label => runUiTask(async()=>{
      if (save.disabled) return;
      save.disabled = reset.disabled = true;
      try {
        const syncOrca = !!(label && label !== source && byId('sync-orca')?.checked);
        if (syncOrca) save.textContent = '同步中…';
        const result = await callHub('mindflow.mutate',{op:'setTabLabel',key,label,syncOrca});
        if (syncOrca) {
          ui.snap.catalog.projects = result.catalog.projects;
          showToast('已同步到 Orca');
        }
        ui.snap.tabLabels = result.tabLabels;
        if (save.isConnected) closeModal();
        renderChrome();
      } finally { save.textContent = "保存"; save.disabled = false; reset.disabled = !current; }
    });
    const resetOrder = byId('reset-order');
    if (resetOrder) resetOrder.onclick = () => {
      closeModal();
      void saveTabOrder(scope,[]);
    };
    field.select();
    field.onkeydown = e => { if (e.key === 'Enter' && !e.isComposing) save.click(); };
    save.onclick = () => field.value.trim() ? submit(field.value.trim()) : showToast('请填写名称');
    reset.onclick = () => submit('');
  }

  // Keep only the latest pending order per row while its previous write is in flight.
  const pendingOrders = new Map();
  function applyTabOrder(scope,keys) {
    const orders = ui.snap.tabOrders ??= {};
    if (keys?.length) orders[scope] = keys;
    else delete orders[scope];
  }

  async function saveTabOrder(scope,keys) {
    const pending = pendingOrders.get(scope);
    let saved = ui.snap.tabOrders?.[scope];
    pendingOrders.set(scope,keys);
    applyTabOrder(scope,keys);
    renderChrome();
    if (pending) return;
    while (pendingOrders.has(scope)) {
      const next = pendingOrders.get(scope);
      try {
        await callHub('mindflow.mutate',{op:'setTabOrder',scope,keys:next});
        saved = next;
      } catch (error) {
        if (pendingOrders.get(scope) !== next) continue;
        pendingOrders.delete(scope);
        applyTabOrder(scope,saved);
        renderChrome();
        showToast('顺序保存失败 · '+error.message);
        return;
      }
      if (pendingOrders.get(scope) === next) {
        applyTabOrder(scope,next);
        pendingOrders.delete(scope);
      }
    }
  }

  function moveTab(rows,scope,from,to) {
    if (to === from || to < 0 || to >= rows.length) return;
    const keys = rows.map(row=>row.editKey);
    keys.splice(to,0,keys.splice(from,1)[0]);
    void saveTabOrder(scope,keys);
  }

  function startTabDrag(e,track,rows,scope,from) {
    if (e.button !== 0 || !e.isPrimary || rows.length < 2) return;
    const button = e.currentTarget;
    const tabs = [...track.children];
    let dragging = false, x = e.clientX, target = from, frame, marker;

    function indicate() {
      marker?.classList.remove('drop-before','drop-after');
      const slot = tabs.findIndex(tab=>{
        const rect = tab.getBoundingClientRect();
        return x < rect.left + rect.width/2;
      });
      const index = slot < 0 ? tabs.length : slot;
      target = index > from ? index-1 : index;
      marker = tabs[index] || tabs.at(-1);
      if (target !== from) marker.classList.add(slot < 0 ? 'drop-after' : 'drop-before');
    }
    function scroll() {
      // A catalog refresh can detach the captured button before pointerup.
      if (!button.isConnected) return finish(e);
      const {left,right} = track.getBoundingClientRect();
      const speed = x < left+36 ? x-left-36 : x > right-36 ? x-right+36 : 0;
      const before = track.scrollLeft;
      track.scrollLeft += Math.max(-14,Math.min(14,speed/2));
      if (track.scrollLeft !== before) indicate();
      frame = requestAnimationFrame(scroll);
    }
    function move(event) {
      if (event.pointerId !== e.pointerId) return;
      x = event.clientX;
      if (!dragging) {
        const dx = Math.abs(x-e.clientX);
        if (dx < 6 || dx <= Math.abs(event.clientY-e.clientY)) return;
        dragging = true;
        button.classList.add('dragging');
        track.classList.add('reordering-tabs');
        frame = requestAnimationFrame(scroll);
      }
      indicate();
    }
    function finish(event) {
      if (event.pointerId !== e.pointerId) return;
      button.onpointermove = button.onpointerup = button.onpointercancel = button.onlostpointercapture = null;
      if (!dragging) return;
      cancelAnimationFrame(frame);
      button.classList.remove('dragging');
      track.classList.remove('reordering-tabs');
      marker?.classList.remove('drop-before','drop-after');
      if (event.type !== 'pointerup') return;
      // Pointer capture directs the synthetic click back to the original button.
      const block = click => { click.preventDefault(); click.stopImmediatePropagation(); };
      track.addEventListener('click',block,true);
      setTimeout(()=>track.removeEventListener('click',block,true),0);
      moveTab(rows,scope,from,target);
    }
    button.setPointerCapture(e.pointerId);
    button.onpointermove = move;
    button.onpointerup = button.onpointercancel = button.onlostpointercapture = finish;
  }

  function paintTabs(track,rows,activeIndex,select,scope) {
    const kind = track.id === 'group-tabs' ? '项目' : '子项目';
    const edit = track.previousElementSibling;
    edit.onclick = () => editTab(rows[activeIndex],kind,scope);
    edit.title = '编辑'+kind+'名称';
    edit.setAttribute('aria-label',edit.title);
    if (!edit.querySelector('svg')) edit.insertAdjacentHTML('beforeend',ICONS.pencil);
    const signature = JSON.stringify([scope,activeIndex,rows]);
    if (track.dataset.signature === signature) return;
    track.dataset.signature = signature;
    const buttons = rows.map((row,i)=>{
      const button = document.createElement('button');
      button.className = 'ws-tab' + (i === activeIndex ? ' active' : '');
      button.setAttribute('aria-pressed',String(i === activeIndex));
      button.title = row.tooltip;
      button.textContent = row.label;
      if (row.busy) button.insertAdjacentHTML('afterbegin','<span class="dot working"></span>');
      if (row.count) button.insertAdjacentHTML('beforeend',`<small>${row.count}</small>`);
      button.oncontextmenu = e => { e.preventDefault(); editTab(row,kind,scope); };
      button.onpointerdown = e => startTabDrag(e,track,rows,scope,i);
      button.setAttribute('aria-keyshortcuts','Alt+ArrowLeft Alt+ArrowRight F2');
      button.onkeydown = e => {
        if (e.key === 'F2') { e.preventDefault(); editTab(row,kind,scope); }
        if (!e.altKey || !['ArrowLeft','ArrowRight'].includes(e.key)) return;
        e.preventDefault();
        const to = i + (e.key === 'ArrowLeft' ? -1 : 1);
        moveTab(rows,scope,i,to);
        track.children[to]?.focus();
      };
      button.onclick = () => runUiTask(()=>select(i));
      return button;
    });
    track.replaceChildren(...buttons);
    const focus = buttons[activeIndex];
    if (focus) {
      const bounds = track.getBoundingClientRect(), tab = focus.getBoundingClientRect();
      if (tab.left < bounds.left) track.scrollLeft += tab.left - bounds.left;
      else if (tab.right > bounds.right) track.scrollLeft += tab.right - bounds.right;
    }
    track.onwheel = e => {
      if (track.scrollWidth <= track.clientWidth || Math.abs(e.deltaX) >= Math.abs(e.deltaY)) return;
      e.preventDefault();
      track.scrollLeft += e.deltaY;
    };
  }

  function renderProjectTabs(page) {
    for (const [scope,keys] of pendingOrders) applyTabOrder(scope,keys);
    const groups = projectGroups(ui.snap);
    const matches = i => pendingProject
      ? i.host === pendingProject.host && i.dir === pendingProject.dir : i.page === page;
    const selected = groups.find(g => g.items.some(matches));
    if (!selected) return;
    if (!pendingProject) groupHistory.set(selected.key,page.id);
    const preferred = group => group.items.find(i=>i.page?.id && i.page.id === groupHistory.get(group.key))
      || group.items.find(i=>i.page) || group.items[0];
    paintTabs(byId('group-tabs'),groups.map(g=>({
      editKey:g.editKey,original:g.original,label:g.label,tooltip:g.title,count:g.items.length,target:preferred(g).page?.id || preferred(g).dir,
      key:g.key,busy:g.items.some(i=>i.page?.runningCount)
    })),groups.indexOf(selected),i=>openProject(preferred(groups[i])),'groups');
    paintTabs(byId('ws-tabs'),selected.items.map(i=>({
      editKey:i.editKey,original:i.original,label:i.label,tooltip:[i.project?.fullName || i.title,i.dir,i.project?.hostLabel].filter(Boolean).join('\n'),
      key:i.page?.id || i.host + i.dir,busy:i.page?.runningCount
    })),selected.items.findIndex(matches),i=>openProject(selected.items[i]),'items:'+selected.key);
  }
