  const groupHistory = new Map();
  const directoryKey = path => String(path || '').trim().replace(/^(['"])([\s\S]*)\1$/, '$2').trim().normalize('NFC').replace(/\/+$/, '');
  const groupTitle = text => text.split(' - ')[0].trim();
  // Native sync IDs are stable routing keys, not user-facing workspace names.
  function readableTabName(value) {
    const name = String(value || '').trim();
    return /^mf-[0-9a-f]{24}$/i.test(name) ? '' : name;
  }

  function workspaceTabName(project,page,dir) {
    return readableTabName(project?.title) || readableTabName(project?.fullName)
      || readableTabName(page?.title) || readableTabName(dir.split('/').pop());
  }

  // Only suppress unused sync destinations after page ownership has been resolved.
  // A shared ID is evidence for display only. Never substitute a peer's host, key or path.
  function handoffTabs(items,snapshot) {
    const sources = new Map(), targets = new Map();
    for (const item of items) {
      const id = item.project?.id;
      if (!/^mf-[0-9a-f]{24}$/.test(id)) continue;
      if (item.dir.endsWith('/'+id)) {
        targets.set(item,id);
      } else if (item.title) {
        if (!sources.has(id)) sources.set(id,[]);
        sources.get(id).push(item);
      }
    }
    const hidden = new Set();
    if (!targets.size) return hidden;
    const occupied = new Set();
    for (const s of snapshot.orcaSessions || snapshot.unboundLiveSessions || []) {
      if (s.orcaSessionId && s.workDir) occupied.add(JSON.stringify([s.host || 'local',directoryKey(s.workDir)]));
    }
    for (const [item,id] of targets) {
      const peers = (sources.get(id) || []).filter(source=>source.host!==item.host);
      if (!peers.length && !/^\.?mindflow-handoffs$/i.test(item.dir.split('/').at(-2))) continue;
      if (!item.page && !snapshot.tabLabels?.[item.editKey] && !occupied.has(JSON.stringify([item.host,item.dir]))) {
        hidden.add(item);
        continue;
      }
      if (!item.title) item.title = peers.length===1 ? peers[0].title : '接手工作区';
    }
    return hidden;
  }
  let pendingProject = null;
  let navigationVersion = 0;
  let nextSelection = null;
  let savingSelection = false;

  // The displayed tab belongs to this panel. Background snapshots are shared by all devices.
  function displayPage(pageId) {
    if (ui.activeOverview) {
      cancelLinkMode();
      closeDropCreate();
      ui.activeOverview=false;
      ui.overviewPages=[];
    }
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
    ui.wakePoll?.(true);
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

  // Display only. Execution pickers must continue to use catalog.projects.
  function tabProjects(snapshot) {
    return snapshot.desktopProjects ?? snapshot.catalog?.projects ?? [];
  }

  function projectGroups(snapshot, includeEmpty = false) {
    const orders = snapshot.tabOrders || {}, labels = snapshot.tabLabels || {};
    const assignments = snapshot.tabGroups || {};
    const projects = tabProjects(snapshot);
    const groups = new Map(), items = [];
    function register(key,title,order,hostLabel,isCustomGroup=false) {
      if (groups.has(key)) return;
      const editKey = 'group:'+key, original = isCustomGroup ? title : groupTitle(title);
      groups.set(key,{key,editKey,title,original,label:labels[editKey] || original,order,hostLabel,isCustomGroup,items:[]});
    }
    (snapshot.customGroups || []).forEach((g,i)=>register('custom:'+g.id,g.title,950+i,'自建',true));
    register('custom','其他工作区',1000,'自建');
    const remaining = new Set(snapshot.pages);
    const counts = new Map(), candidates = new Map();
    for (const p of projects) {
      const dir = directoryKey(p.workDir);
      counts.set(dir,(counts.get(dir) || 0)+1);
    }
    for (const page of remaining) {
      if (page.customPage || assignments['page:'+page.id]) continue;
      const dir = directoryKey(page.workDir);
      if (!candidates.has(dir)) candidates.set(dir,[]);
      candidates.get(dir).push(page);
    }
    for (const p of projects) {
      const host = p.hostId || 'local', dir = directoryKey(p.workDir);
      const defaultGroupKey = JSON.stringify([host,p.groupId || p.groupName || '']);
      register(defaultGroupKey,readableTabName(p.groupName) || p.hostLabel || '未分组',p.groupOrder ?? 999,p.hostLabel || host);
      if (!dir) continue;
      const unique = counts.get(dir) === 1;
      // A catalog entry owns at most one page, even when several pages share its directory.
      const matches = (candidates.get(dir) || []).filter(page => remaining.has(page) &&
        (page.projectHost ? page.projectHost === host : unique || page.nodes?.[0]?.host === host));
      const page = matches.find(page=>page.title===p.title) || matches[0] || null;
      if (page) remaining.delete(page);
      items.push({project:p,page,title:workspaceTabName(p,page,dir),editKey:'project:'+JSON.stringify([host,p.id || dir]),
        order:p.projectOrder ?? 999,host,dir,defaultGroupKey});
    }
    for (const page of remaining) {
      const dir = directoryKey(page.workDir);
      items.push({page,editKey:'page:'+page.id,title:workspaceTabName(null,page,dir),dir,order:999,
        host:page.projectHost || page.nodes?.[0]?.host || 'local',defaultGroupKey:'custom'});
    }
    const hidden = handoffTabs(items,snapshot);
    for (const item of items) {
      if (hidden.has(item)) continue;
      item.title ||= '工作区';
      const assigned = assignments[item.editKey];
      item.currentGroupKey = groups.has(assigned) ? assigned : item.defaultGroupKey;
      item.hasGroupOverride = item.currentGroupKey !== item.defaultGroupKey;
      groups.get(item.currentGroupKey).items.push(item);
    }
    const sorted = [...groups.values()].filter(g=>includeEmpty || g.isCustomGroup || g.items.length)
      .sort(tabComparator(orders.groups));
    function duplicates(items,key) {
      const seen = new Set(), repeated = new Set();
      for (const item of items) {
        if (seen.has(item[key])) repeated.add(item[key]);
        seen.add(item[key]);
      }
      return repeated;
    }
    const names = duplicates(sorted,'label');
    for (const g of sorted) {
      if (names.has(g.label)) g.label += ' · '+g.hostLabel;
      g.items.sort(tabComparator(orders['items:'+g.key]));
      for (const item of g.items) {
        item.original = item.title;
        item.title = labels[item.editKey] || item.title;
      }
      const titles = duplicates(g.items,'title'), used = new Set();
      g.items.forEach((item,i)=>{
        item.label = item.title;
        if (titles.has(item.title)) {
          item.label += ' · ' + (readableTabName(item.dir.split('/').at(-2)) || i+1);
        }
        if (used.has(item.label)) item.label += ' ('+(i+1)+')';
        used.add(item.label);
      });
    }
    return sorted;
  }

  function openProject(item,session) {
    if (!item) return;
    if (item.page) {
      if (ui.activeOverview || pendingProject || item.page.id !== activePage()?.id) selectPage(item.page.id);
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
    void saveSelection({op:'addPage',reuseProject:true,title:item.original || p.title,
      workDir:p.workDir,host:p.hostId || 'local'},++navigationVersion,session);
  }

  function renameOption(host, noun) {
    const device = ui.snap.catalog.hosts.find(h => h.id === host);
    if (!device?.canRename) return '<small>仅保存在 MindFlow。当前设备或条目不支持同步改名。</small>';
    return `<label><input type="checkbox" id="sync-orca" checked> 同步修改 ${esc(device.label || host)} 的 Orca ${noun}名称</label>`;
  }

  function groupFields(selectId,inputId,selected,allowDefault=false) {
    const options = projectGroups(ui.snap,true).map(g=>
      `<option value="${esc(g.key)}" ${selected===g.key?'selected':''}>${esc(g.label)}</option>`).join('');
    return `<div class="group-fields"><label for="${selectId}">所属项目</label>
      <select id="${selectId}" class="field-input">${options}
        ${allowDefault?'<option value="">恢复默认归属</option>':''}
        <option value="__new__">+ 新建一级项目分组…</option>
      </select>
      <input hidden id="${inputId}" class="finder" maxlength="100" placeholder="输入新的一级项目分组名称（如：AI 绘本教研）"></div>`;
  }

  function bindGroupFields(selectId,inputId) {
    const select = byId(selectId), field = byId(inputId);
    select.onchange = () => {
      field.hidden = select.value !== '__new__';
      if (!field.hidden) field.focus();
    };
  }

  function groupSelection(selectId,inputId) {
    const groupKey = byId(selectId).value;
    if (groupKey !== '__new__') return {groupKey};
    const field = byId(inputId);
    if (!field.value.trim()) {
      field.focus();
      throw Error('请填写新分组名称');
    }
    return {newGroupTitle:field.value.trim()};
  }

  function workspaceHosts(selected) {
    const hosts = (ui.snap.catalog.hosts || []).filter(h=>h.kind !== 'placeholder');
    if (selected && !hosts.some(h=>h.id===selected)) hosts.push({id:selected});
    return hosts.map(h=>`<option value="${esc(h.id)}" ${selected===h.id?'selected':''}>${esc(stripLeadingEmoji(h.label || h.id))}${h.online===false?' (离线)':''}</option>`).join('');
  }

  function openQuickGroup() {
    openModal(`<div class="picker-head"><strong>新建项目分组</strong>
      <button class="mini-tool" data-action="close-modal">${ICONS.close}</button></div>
      <input data-autofocus id="quick-group-title" class="finder" aria-label="项目分组名称" maxlength="100" placeholder="输入一级项目分组名称">
      <footer class="mf-foot">${formCancel}<button id="quick-group-create" class="icon-pill-btn primary">创建</button></footer>`,{compact:true,icon:'plus'});
    const field = byId('quick-group-title'), create = byId('quick-group-create');
    field.focus();
    field.onkeydown = e=>{ if (e.key==='Enter' && !e.isComposing) create.click(); };
    create.onclick = ()=>runUiTask(async()=>{
      const title = field.value.trim();
      if (!title) { field.focus(); return showToast('请填写分组名称'); }
      if (create.disabled) return;
      create.disabled = true;
      try {
        ui.snap = await callHub('mindflow.mutate',{op:'createTabGroup',title});
        const key = 'custom:'+ui.snap.customGroups.at(-1).id;
        renderChrome();
        if (!create.isConnected) return;
        closeModal();
        const tab = [...byId('group-tabs').children].find(el=>el.dataset.groupKey===key);
        tab?.scrollIntoView({block:'nearest',inline:'nearest'});
        tab?.focus({preventScroll:true});
      } finally { create.disabled = false; }
    });
  }

  function editTab(entry,kind,scope) {
    const key = entry.editKey, group = kind === '项目', page = entry.page;
    const current = ui.snap.tabLabels?.[key];
    const project = tabProjects(ui.snap).find(p => p.id && key === 'project:'+JSON.stringify([p.hostId || 'local',p.id]));
    const source = readableTabName(project?.fullName) || entry.original;
    openModal(`${formHead(group?'管理项目分组':'管理子项目与归属','pencil')}
      <div class="mf-body tab-editor">
        <section class="mf-section">
          <label for="tab-name">显示名称</label>
          <input data-autofocus id="tab-name" class="finder" maxlength="100" value="${esc(current || source)}">
          ${project && !project.desktopOnly ? renameOption(project.hostId || 'local','子项目') : ''}
          ${group ? '' : groupFields('tab-parent-group','tab-new-group-name',entry.currentGroupKey,entry.hasGroupOverride)}
        </section>
        ${page ? `<section class="mf-section">
          <strong>新任务默认设置</strong>
          <label for="tab-workdir">工作目录路径</label>
          <input id="tab-workdir" class="finder" value="${esc(page.workDir || '')}" placeholder="本地或远端设备工作目录路径（自动去除引号）">
          <label for="tab-host">默认运行设备</label>
          <select id="tab-host" class="field-input">${workspaceHosts(page.projectHost || entry.host)}</select>
          <small>已绑定的会话继续使用原目录和设备。</small>
        </section>` : ''}
        ${group?`<details class="new-tab-group"><summary>+ 新建一级项目分组</summary>
          <div class="tab-controls"><input id="create-group-title" class="finder" maxlength="100" placeholder="输入分组名称">
          <button id="create-group" class="icon-pill-btn">创建</button></div></details>`:''}
        <div class="mf-secondary">
          <strong>${group?'分组操作':'画布操作'}</strong>
          ${current?`<button class="icon-pill-btn" id="reset-tab" title="${esc(source)}">恢复原名</button>`:''}
          ${ui.snap.tabOrders?.[scope]?.length ? '<button class="icon-pill-btn" id="reset-order">恢复默认顺序</button>' : ''}
          ${entry.workspaceId ? `<button type="button" class="icon-pill-btn" data-action="merge-page" data-page-id="${esc(entry.workspaceId)}">合并到…</button>`:''}
          ${page && ui.snap.pages.length>1 ? `<button class="mf-danger-btn" data-action="remove-page" data-page-id="${esc(page.id)}">移除此子项目</button>`:''}
          ${group && entry.key.startsWith('custom:') ? '<button class="mf-danger-btn" id="delete-group">删除此项目分组</button>':''}
          <small id="tab-pending" role="status" hidden>请先保存或还原修改，再合并或移除画布。</small>
        </div>
      </div>
      <footer class="mf-foot">${formCancel}<button id="save-tab" class="icon-pill-btn primary">保存</button></footer>`);
    if (!group) bindGroupFields('tab-parent-group','tab-new-group-name');
    if (entry.workspaceId) {
      const editor=byId('modal-panel').querySelector('.tab-editor');
      const actions=editor.querySelectorAll('[data-action="merge-page"],[data-action="remove-page"]');
      const fields=[...editor.querySelectorAll('input,select')];
      const values=()=>JSON.stringify(fields.map(el=>el.hidden ? null : el.type==='checkbox'?el.checked:el.value));
      const initial=values();
      const sync=()=>{
        const changed=values()!==initial;
        for (const action of actions) action.disabled=changed;
        byId('tab-pending').hidden=!changed;
      };
      editor.oninput=editor.onchange=sync;
    }
    const field = byId('tab-name'), save = byId('save-tab');
    const mutate = async input => { ui.snap = await callHub('mindflow.mutate',input); };
    function submit(action) {
      return runUiTask(async()=>{
        if (save.disabled) return;
        save.disabled = true;
        try {
          await action();
          if (save.isConnected) closeModal();
        } finally {
          save.disabled = false;
          renderAll(true);
        }
      });
    }
    save.onclick = () => submit(async()=>{
      const label = field.value.trim();
      if (!label) throw Error('请填写名称');
      const target = !group && groupSelection('tab-parent-group','tab-new-group-name');
      const changed = label !== (current || source);
      if (page) {
        const workDir = byId('tab-workdir').value, host = byId('tab-host').value;
        if (changed || workDir !== (page.workDir || '') || host !== (page.projectHost || entry.host)) {
          await mutate({op:'updatePageMeta',pageId:page.id,...(changed && {title:label}),workDir,host});
        }
      } else if (changed) {
        const syncOrca = !project?.desktopOnly && !ui.snap.nativeOnly && label !== source && !!byId('sync-orca')?.checked;
        await mutate({op:'setTabLabel',key,label:label===source?'':label,syncOrca});
        if (syncOrca) showToast('已同步到 Orca');
      }
      if (target && target.groupKey !== entry.currentGroupKey) await mutate({op:'setTabGroup',itemKey:key,...target});
    });
    if (byId('reset-tab')) byId('reset-tab').onclick = () => submit(()=>mutate({op:'setTabLabel',key,label:''}));
    if (byId('reset-order')) byId('reset-order').onclick = () => {
      closeModal();
      void saveTabOrder(scope,[]);
    };
    if (byId('delete-group')) byId('delete-group').onclick = async()=>{
      if (await askAction('删除此项目分组？','子项目会回到默认分组，工作区和会话都会保留。','删除分组',true)) {
        await submit(()=>mutate({op:'deleteTabGroup',groupKey:entry.key}));
      }
    };
    if (group) {
      const title = byId('create-group-title');
      byId('create-group').onclick = () => submit(()=>mutate({op:'createTabGroup',title:title.value.trim()}));
      title.onkeydown = e => { if (e.key === 'Enter' && !e.isComposing) byId('create-group').click(); };
    }
    field.select();
    field.onkeydown = e => { if (e.key === 'Enter' && !e.isComposing) save.click(); };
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

  const pendingGroups = new Map();
  async function moveToGroup(row,{groupKey,groupLabel}) {
    const itemKey = row.editKey;
    if (pendingGroups.has(itemKey)) return;
    const previous = ui.snap.tabGroups?.[itemKey];
    pendingGroups.set(itemKey,groupKey);
    (ui.snap.tabGroups ??= {})[itemKey] = groupKey;
    renderChrome();
    try {
      const result = await callHub('mindflow.mutate',{op:'setTabGroup',itemKey,groupKey});
      ui.snap.tabOrders = result.tabOrders;
      showToast('已将「'+row.label+'」归入「'+groupLabel+'」');
    } catch (error) {
      if (previous) ui.snap.tabGroups[itemKey] = previous;
      else delete ui.snap.tabGroups[itemKey];
      showToast('归组失败 · '+error.message);
    } finally {
      pendingGroups.delete(itemKey);
      renderChrome();
    }
  }

  function startTabDrag(e,track,rows,scope,from) {
    const child = track.id === 'ws-tabs';
    if (e.button !== 0 || !e.isPrimary || (!child && rows.length < 2)) return;
    const button = e.currentTarget;
    const tabs = [...track.children].filter(t=>!t.dataset?.overviewTab);
    let dragging = false, x = e.clientX, target = from, frame, marker, groupBtn, y = e.clientY;

    function indicate() {
      marker?.classList.remove('drop-before','drop-after');
      groupBtn?.classList.remove('drop-group-target');
      groupBtn = child && document.elementFromPoint(x,y)?.closest('#group-tabs .ws-tab[data-group-key]') || null;
      if (groupBtn && 'items:'+groupBtn.dataset.groupKey !== scope) {
        groupBtn.classList.add('drop-group-target');
        return;
      }
      groupBtn = null;
      if (rows.length < 2) return;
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
      const rail = groupBtn?.parentElement || track;
      const {left,right} = rail.getBoundingClientRect();
      const speed = x < left+36 ? x-left-36 : x > right-36 ? x-right+36 : 0;
      const before = rail.scrollLeft;
      rail.scrollLeft += Math.max(-14,Math.min(14,speed/2));
      if (rail.scrollLeft !== before) indicate();
      frame = requestAnimationFrame(scroll);
    }
    function move(event) {
      if (event.pointerId !== e.pointerId) return;
      x = event.clientX; y = event.clientY;
      if (!dragging) {
        const dx = Math.abs(x-e.clientX);
        const dy = Math.abs(y-e.clientY);
        if (child ? Math.hypot(dx,dy) < 6 : dx < 6 || dx <= dy) return;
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
      if (child && event.type === 'pointerup') {
        x = event.clientX; y = event.clientY;
        indicate();
      }
      groupBtn?.classList.remove('drop-group-target');
      marker?.classList.remove('drop-before','drop-after');
      if (event.type !== 'pointerup') return;
      // Pointer capture directs the synthetic click back to the original button.
      const block = click => { click.preventDefault(); click.stopImmediatePropagation(); };
      track.addEventListener('click',block,true);
      setTimeout(()=>track.removeEventListener('click',block,true),0);
      if (groupBtn) void moveToGroup(rows[from],groupBtn.dataset);
      else moveTab(rows,scope,from,target);
    }
    button.setPointerCapture(e.pointerId);
    button.onpointermove = move;
    button.onpointerup = button.onpointercancel = button.onlostpointercapture = finish;
  }

  function paintTabs(track,rows,activeIndex,select,scope) {
    const kind = track.id === 'group-tabs' ? '项目' : '子项目';
    const edit = track.previousElementSibling;
    edit.onclick = () => editTab(rows[activeIndex],kind,scope);
    edit.title = kind === '项目' ? '管理项目分组' : '管理子项目与归属';
    edit.setAttribute('aria-label',edit.title);
    if (!edit.querySelector('svg')) edit.insertAdjacentHTML('beforeend',ICONS.pencil);
    const overview=scope==='groups' && {
      count:ui.overviewParts.reduce((count,p)=>count+p.roots.length,0),
      busy:ui.overviewParts.some(p=>p.hasLive),failed:ui.overviewParts.some(p=>p.hasFailure)
    };
    const signature = JSON.stringify([scope,activeIndex,rows,overview]);
    if (track.dataset.signature === signature) return;
    track.dataset.signature = signature;
    const buttons = rows.map((row,i)=>{
      const button = document.createElement('button');
      button.className = 'ws-tab' + (i === activeIndex ? ' active' : '');
      button.classList.toggle('is-running',row.busy>0);
      button.classList.toggle('is-finished',row.done>0);
      button.classList.toggle('is-failed',row.failed>0);
      button.setAttribute('aria-pressed',String(i === activeIndex));
      if (track.id === 'group-tabs') {
        button.dataset.groupKey = row.key;
        button.dataset.groupLabel = row.label;
      }
      const status = [row.failed && '执行失败 '+row.failed,row.busy && '运行中 '+row.busy,row.done && '已完成待查看 '+row.done].filter(Boolean);
      button.title = [row.tooltip,...status].join('\n');
      button.setAttribute('aria-label',[row.label,...status].join('，'));
      button.textContent = row.label;
      if (track.id==='group-tabs') button.insertAdjacentHTML('beforeend','<span class="tab-drop-line" aria-hidden="true"></span>');
      if (row.busy) button.insertAdjacentHTML('afterbegin','<span class="tab-running-dot" aria-hidden="true"></span>');
      if (row.count) button.insertAdjacentHTML('beforeend',`<small>${row.count}</small>`);
      if (row.done) button.insertAdjacentHTML('beforeend',`<span class="tab-done-badge" aria-hidden="true">✓${row.done>1?row.done:''}</span>`);
      button.oncontextmenu = e => { e.preventDefault(); editTab(row,kind,scope); };
      button.onpointerdown = e => startTabDrag(e,track,rows,scope,i);
      button.setAttribute('aria-keyshortcuts','Alt+ArrowLeft Alt+ArrowRight F2');
      button.onkeydown = e => {
        if (e.key === 'F2') { e.preventDefault(); editTab(row,kind,scope); }
        if (!e.altKey || !['ArrowLeft','ArrowRight'].includes(e.key)) return;
        e.preventDefault();
        const to = i + (e.key === 'ArrowLeft' ? -1 : 1);
        moveTab(rows,scope,i,to);
        buttons[to]?.focus();
      };
      button.onclick = () => runUiTask(()=>select(i));
      return button;
    });
    track.replaceChildren(...buttons);
    if (overview) {
      const tab=document.createElement('button');
      tab.dataset.overviewTab='true';
      tab.className='ws-tab'+(ui.activeOverview?' active':'')+(overview.busy?' is-running':'')+(overview.failed?' is-failed':'');
      tab.setAttribute('aria-pressed',String(ui.activeOverview));
      tab.innerHTML=(overview.busy?'<span class="tab-running-dot"></span>':'')+'活跃总览'+
        (overview.count?'<small>'+overview.count+'</small>':'');
      tab.onclick=openActiveOverview;
      track.prepend(tab);
      if (ui.activeOverview) track.scrollLeft=0;
    }
    const focus = buttons[activeIndex];
    if (focus) {
      const bounds = track.getBoundingClientRect(), tab = focus.getBoundingClientRect();
      const inset = overview ? track.firstElementChild.offsetWidth+16 : 0;
      if (tab.left < bounds.left+inset) track.scrollLeft += tab.left - bounds.left - inset;
      else if (tab.right > bounds.right-inset) track.scrollLeft += tab.right - bounds.right + inset;
    }
    track.onwheel = e => {
      if (track.scrollWidth <= track.clientWidth || Math.abs(e.deltaX) >= Math.abs(e.deltaY)) return;
      e.preventDefault();
      track.scrollLeft += e.deltaY;
    };
  }

  // Notification rows and the tab strip are built independently. The edit key
  // also identifies native projects that have no MindFlow page yet.
  function applyTabActivity(groups,notifications) {
    const counts = new Map();
    for (const {kind,muted,row,running} of notifications) {
      const key = row.item.editKey;
      if (!counts.has(key)) counts.set(key,{busy:0,done:0});
      const count = counts.get(key);
      if (kind==='failed') count.failed=(count.failed || 0)+1;
      if (kind==='running' || running) count.busy++;
      else if (kind==='finished' && !muted) count.done++;
    }
    for (const group of groups) {
      group.failed = group.busy = group.done = 0;
      for (const item of group.items) {
        const count = counts.get(item.editKey);
        item.busy = count?.busy ?? item.page?.runningCount ?? 0;
        item.done = count?.done || 0;
        item.failed=count?.failed || 0;
        group.failed+=item.failed;
        group.busy += item.busy;
        group.done += item.done;
      }
    }
  }

  function renderProjectTabs(page) {
    for (const [key,group] of pendingGroups) (ui.snap.tabGroups ??= {})[key] = group;
    for (const [scope,keys] of pendingOrders) applyTabOrder(scope,keys);
    const groups = projectGroups(ui.snap);
    applyTabActivity(groups,currentNotifItems);
    ui.overviewParts=collectActiveOverviewPartitions(ui.snap,Date.now(),{
      groups,busy:ui.busyNodes,dismissed:dismissedQuestions,finishedAt:{...notifStore?.recentlySeenAt,...notifStore?.finishedAt}
    });
    if (ui.activeOverview) ui.overviewParts=pinOverviewParts(ui.overviewParts,ui.overviewPinnedPageIds);
    document.body.classList.toggle('active-overview',ui.activeOverview);
    byId('overview-empty').hidden=!ui.activeOverview || Boolean(ui.overviewParts.length);
    // A catalog refresh can remove a pending entry before addPage returns.
    const pendingVisible = pendingProject && groups.some(g=>g.items.some(i=>i.editKey===pendingProject.editKey));
    const matches = i => pendingVisible ? i.editKey === pendingProject.editKey : i.page === page;
    const selected = groups.find(g => g.items.some(matches));
    if (!selected) return;
    if (!pendingProject && !ui.activeOverview) groupHistory.set(selected.key,page.id);
    const preferred = group => group.items.find(i=>i.page?.id && i.page.id === groupHistory.get(group.key))
      || group.items.find(i=>i.page) || group.items[0];
    paintTabs(byId('group-tabs'),groups.map(g=>{
      const item = preferred(g);
      // Invalidate cached click handlers when the same directory changes catalog identity or name.
      const target = item?.page?.id || (item && [item.editKey,item.dir,item.original,item.label]);
      return {editKey:g.editKey,original:g.original,label:g.label,tooltip:g.title,count:g.items.length,target,
        key:g.key,busy:g.busy,done:g.done,failed:g.failed};
    }),ui.activeOverview?-1:groups.indexOf(selected),i=>groups[i].items.length ? openProject(preferred(groups[i])) : openAddWorkspaceModal(groups[i].key),'groups');
    if (ui.activeOverview) return paintPartitionTabs(byId('ws-tabs'),ui.overviewParts);
    paintTabs(byId('ws-tabs'),selected.items.map(i=>({
      editKey:i.editKey,original:i.original,label:i.label,tooltip:[readableTabName(i.project?.fullName) || i.title,i.dir,i.project?.hostLabel].filter(Boolean).join('\n'),
      currentGroupKey:i.currentGroupKey,defaultGroupKey:i.defaultGroupKey,hasGroupOverride:i.hasGroupOverride,host:i.host,
      workspaceId:i.page?.id,page:i.project ? null : {id:i.page.id,workDir:i.page.workDir,projectHost:i.page.projectHost},
      key:i.page?.id || i.host + i.dir,busy:i.busy,done:i.done,failed:i.failed
    })),selected.items.findIndex(matches),i=>openProject(selected.items[i]),'items:'+selected.key);
  }

  // Overview partitions contain only recent trees. Count and move drafts for every node.
  function mergeWorkspaces(snapshot) {
    const pages=new Map();
    for (const group of projectGroups(snapshot)) for (const item of group.items) {
      const page=item.page;
      if (!page) continue;
      const host=snapshot.catalog?.hosts?.find(h=>h.id===item.host);
      pages.set(page.id,{
        id:page.id,groupKey:group.key,group:group.label,name:item.label,label:group.label+' · '+item.label,
        directory:(host?.label || item.host)+' · '+(page.workDir || '未指定默认目录'),
        nodes:page.nodes.map(n=>n.id)
      });
    }
    return pages;
  }

  function movePageDrafts(source,targetId) {
    for (const id of source.nodes) {
      for (const kind of ['chat','card','images']) {
        const from=draftKey(id,kind,source.id), to=draftKey(id,kind,targetId);
        if (kind==='chat') moveBrowserPreference(from,to);
        if (kind==='images') {
          if (imageDrafts.has(from)) {
            imageDrafts.set(to,imageDrafts.get(from));
            imageDrafts.delete(from);
          }
          continue;
        }
        for (const prefix of kind==='chat'?['','mf-browser-turn:']:['']) {
          const value=readDraft(prefix+from);
          if (value===null) continue;
          storeDraft(prefix+to,value);
          storeDraft(prefix+from,null);
        }
      }
    }
  }

  function openPageMerge(pageId) {
    const pages=mergeWorkspaces(ui.snap), source=pages.get(pageId);
    if (!source) return showToast('来源工作区已变化，请重新选择');
    for (const [id,page] of pages) {
      if (id===pageId || page.groupKey!==source.groupKey) pages.delete(id);
    }
    if (!pages.size) return openModal(`${formHead('暂无可合并的工作区','flow')}
      <div class="mf-body">「${esc(source.label)}」所在的项目分组没有其他工作区。请先在同一分组打开或新建另一个工作区。</div>
      <footer class="mf-foot"><button class="icon-pill-btn" data-action="close-modal">知道了</button></footer>`,{compact:true});
    const count=p=>p.nodes.length+' 个节点';
    const summary=target=>`合并后共 ${source.nodes.length+target.nodes.length} 个节点`;
    const row=(page,role)=>`<div class="merge-row">
      <span>${role}</span><b>${esc(page.name)}</b><span class="merge-count">${count(page)}</span>
      <small>${esc(page.directory)}</small></div>`;
    openModal(`${formHead('合并工作区','flow',source.group)}
      <div class="mf-body merge-workspaces">
        ${row(source,'来源画布')}
        <div class="merge-row merge-destination">
          <label for="merge-target">保留画布</label>
          <div class="merge-choice">
            <select id="merge-target" data-autofocus aria-describedby="merge-directory merge-count">
              <option value="">选择同一分组的工作区</option>
              ${[...pages.values()].map(p=>`<option value="${esc(p.id)}">${esc(p.name)}（${count(p)}）</option>`).join('')}
            </select>
            <b id="merge-name" aria-hidden="true"></b>
          </div>
          <span class="merge-count" id="merge-count"></span>
          <small id="merge-directory"></small>
        </div>
        <div class="merge-outcome" aria-live="polite"><strong id="merge-total"></strong><span>包含总览未显示的空闲节点</span></div>
        <dl class="merge-effects">
          <dt>已有节点</dt><dd>保留原对话和执行目录</dd>
          <dt>新任务</dt><dd>默认使用保留画布的目录</dd>
          <dt>移除范围</dt><dd>仅移除来源画布，原项目和磁盘文件不变</dd>
        </dl>
        <div id="merge-error" tabindex="-1" role="alert"></div>
      </div>
      <footer class="mf-foot">${formCancel}<button type="button" class="icon-pill-btn primary" id="merge-review" disabled>核对合并</button></footer>`);
    const select=byId('merge-target'), review=byId('merge-review'), error=byId('merge-error');
    select.onchange=()=>{
      const target=pages.get(select.value);
      review.disabled=!target;
      error.textContent='';
      byId('merge-count').textContent=target?count(target):'';
      byId('merge-name').textContent=target?.name || '';
      byId('merge-directory').textContent=target?.directory || '';
      byId('merge-total').textContent=target?summary(target):'';
    };
    review.onclick=async()=>{
      const target=pages.get(select.value);
      if (!target || review.disabled) return;
      const detail=()=>`<div class="merge-workspaces">
        ${row(source,'移除画布')}${row(target,'保留画布')}
        <div class="merge-outcome"><strong>${summary(target)}</strong></div>
        <div>原对话和执行目录保留，磁盘文件不变。</div>
      </div>`;
      const panel=byId('modal-panel');
      const block=e=>e.preventDefault();
      review.disabled=true;
      modal.addEventListener('cancel',block);
      try {
        if (!await askAction('确认合并工作区？',detail,'确认合并',true)) return;
        const current=mergeWorkspaces(ui.snap);
        if ([source,target].some(p=>JSON.stringify(current.get(p.id))!==JSON.stringify(p))) {
          error.textContent='工作区或节点已变化，请关闭后重新核对。';
          select.disabled=true;
          return;
        }
        const pending=p=>p.nodes.some(id=>pendingNodeCreates.has(id) || pendingNodeEdits.has(id) ||
          resolvingAttachments.has(draftKey(id,'images',p.id)));
        if (pending(source) || pending(target)) {
          error.textContent='节点或附件正在保存，请稍后重试。';
          return;
        }
        error.textContent='';
        review.textContent='合并中…';
        panel.inert=true;
        const snapshot=await callHub('mindflow.mutate',{op:'mergePage',pageId,targetPageId:target.id});
        if (!snapshot?.pages?.some(p=>p.id===target.id) || snapshot.pages.some(p=>p.id===pageId)) throw Error('未收到合并后的工作区，请刷新核对');
        movePageDrafts(source,target.id);
        acceptChatSnapshot(snapshot);
        closeModal();
        displayPage(target.id);
        showToast('已合并到「'+target.label+'」');
      } catch (err) {
        error.textContent='合并失败 · '+err.message;
      } finally {
        modal.removeEventListener('cancel',block);
        panel.inert=false;
        review.disabled=select.disabled;
        review.textContent='核对合并';
        if (modal.open) (error.textContent?error:review).focus();
      }
    };
  }
