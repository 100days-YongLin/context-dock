  const groupHistory = new Map();
  const directoryKey = path => String(path || '').normalize('NFC').replace(/\/+$/, '');
  const groupTitle = text => text.split(' - ')[0].trim();
  let openingProject = false;

  // Match old workspaces by directory before falling back to their first node's host.
  function projectGroups(snapshot) {
    const projects = snapshot.catalog?.projects || [];
    const groups = new Map();
    function add(key, title, order, item) {
      if (!groups.has(key)) groups.set(key,{key,title,order,items:[]});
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
          order:p.projectOrder ?? 999,host,dir});
      }
    }
    for (const page of remaining) {
      add('custom','其他工作区',1000,{page,title:page.title,dir:page.workDir || '',order:999});
    }
    const sorted = [...groups.values()].sort((a,b) => a.order-b.order);
    for (const g of sorted) {
      g.label = groupTitle(g.title);
      if (sorted.some(other => other !== g && groupTitle(other.title) === g.label)) {
        g.label += ' · ' + (g.items[0].project?.hostLabel || g.items[0].host);
      }
      g.items.sort((a,b)=>a.order-b.order);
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

  async function openProject(item) {
    if (!item || openingProject) return;
    openingProject = true;
    try {
      if (item.page) {
        if (item.page.id !== activePage()?.id) await selectPage(item.page.id);
        return;
      }
      const p = item.project;
      ui.snap = await callHub('mindflow.mutate',{op:'addPage',reuseProject:true,
        title:p.title,workDir:p.workDir,host:p.hostId || 'local'});
      closeInspector();
      resetViewport();
      renderAll(true);
    } finally { openingProject = false; }
  }

  function paintTabs(track,rows,activeIndex,select) {
    const signature = JSON.stringify([activeIndex,rows]);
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
      button.onclick = () => runUiTask(()=>select(i));
      return button;
    });
    track.replaceChildren(...buttons);
    const focus = buttons[activeIndex];
    if (focus) track.scrollLeft += focus.getBoundingClientRect().left - track.getBoundingClientRect().left -
      (track.clientWidth-focus.offsetWidth)/2;
    track.onwheel = e => {
      if (track.scrollWidth <= track.clientWidth || Math.abs(e.deltaX) >= Math.abs(e.deltaY)) return;
      e.preventDefault();
      track.scrollLeft += e.deltaY;
    };
  }

  function renderProjectTabs(page) {
    const groups = projectGroups(ui.snap);
    const selected = groups.find(g => g.items.some(i => i.page === page));
    if (!selected) return;
    groupHistory.set(selected.key,page.id);
    const preferred = group => group.items.find(i=>i.page?.id && i.page.id === groupHistory.get(group.key))
      || group.items.find(i=>i.page) || group.items[0];
    paintTabs(byId('group-tabs'),groups.map(g=>({
      label:g.label,tooltip:g.title,count:g.items.length,target:preferred(g).page?.id || preferred(g).dir,
      key:g.key,busy:g.items.some(i=>i.page?.runningCount)
    })),groups.indexOf(selected),i=>openProject(preferred(groups[i])));
    paintTabs(byId('ws-tabs'),selected.items.map(i=>({
      label:i.label,tooltip:[i.project?.fullName || i.title,i.dir,i.project?.hostLabel].filter(Boolean).join('\n'),
      key:i.page?.id || i.host + i.dir,busy:i.page?.runningCount
    })),selected.items.findIndex(i=>i.page === page),i=>openProject(selected.items[i]));
  }
