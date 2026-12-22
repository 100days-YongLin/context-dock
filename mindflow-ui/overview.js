  const ACTIVE_WINDOW_MS=60*60*1000;

  function collectActiveOverviewPartitions(snapshot,now=Date.now(),{
    groups=projectGroups(snapshot),busy=new Set(),dismissed=new Set(),finishedAt={}
  }={}) {
    const sessions=new Map(), plans=new Map((snapshot.plans || []).map(p=>[p.id,p]));
    const hosts=snapshot.catalog?.hosts || [];
    const stamp=v=>Number(v) || Date.parse(v || '') || 0;
    for (const s of snapshot.orcaSessions || []) {
      const sid=s.orcaSessionId;
      if (!sessions.has(sid)) sessions.set(sid,[]);
      sessions.get(sid).push(s);
    }
    const parts=[];
    for (const group of groups) for (const item of group.items) {
      const page=item.page;
      if (!page) continue;
      const nodes=page.nodes.filter(n=>n.kind!=='resource');
      const ids=new Set(nodes.map(n=>n.id)), children=new Map(), visited=new Set(), trees=[];
      const resources=new Set(), activeNodesSet=new Set(), owner=new Map();
      for (const n of nodes) {
        if (!children.has(n.parentId)) children.set(n.parentId,[]);
        children.get(n.parentId).push(n);
      }
      // Start with true roots. Any remaining component has a cycle, so break
      // one edge in the overview copy only, never in the workspace graph.
      function collect(root) {
        if (visited.has(root.id)) return;
        const stack=[root], members=[];
        let latestAt=stamp(finishedAt['tree:'+page.id+':'+root.id]), hasLive=false, hasQueue=false;
        while (stack.length) {
          const n=stack.pop();
          if (visited.has(n.id)) continue;
          visited.add(n.id);
          members.push(n);
          stack.push(...(children.get(n.id) || []));
          const hostId=n.sessionHost || (n.host && n.host!=='auto'?n.host:page.projectHost);
          const host=hosts.find(h=>h.id===hostId) || {};
          const plan=plans.get(n.planId) || null;
          const candidates=sessions.get(n.orcaSessionId) || [];
          const session=candidates.find(s=>s.host===hostId) || (candidates.length===1?candidates[0]:null);
          hasQueue ||= Boolean(n.messageQueue?.length);
          hasLive ||= Boolean((n.messageQueue?.length && !n.queuePaused && n.liveState!=='failed') || busy.has(n.id) ||
            selfNodeRunning(n,host,plan,false,dismissed));
          latestAt=Math.max(latestAt,stamp(session?.updatedAt),stamp(session?.lastActivityAt),
            stamp(plan?.updated),stamp(n.updatedAt),stamp(n.createdAt),stamp(finishedAt[deskKey(n)]));
        }
        const tree={root,hasLive,latestAt,members,related:[]};
        for (const n of members) owner.set(n.id,tree);
        if (hasLive || hasQueue || (latestAt && now-latestAt<=ACTIVE_WINDOW_MS)) trees.push(tree);
      }
      for (const n of nodes) if (!ids.has(n.parentId)) collect(n);
      for (const n of nodes) collect(n);
      if (!trees.length) continue;
      // Preserve the primary forest and include inactive trees linked to an
      // active one through a shared child. Never render the same card twice.
      for (const n of nodes) for (const id of n.extraParentIds || []) {
        const a=owner.get(n.id), b=owner.get(id);
        if (!b || a===b) continue;
        a.related.push(b);
        b.related.push(a);
      }
      const included=new Set(trees);
      for (const tree of included) {
        for (const other of tree.related) included.add(other);
        for (const n of tree.members) {
          activeNodesSet.add(n.id);
          for (const id of [...n.upstreamIds || [],...n.downstreamIds || []]) resources.add(id);
        }
      }
      const roots=nodes.filter(n=>included.has(owner.get(n.id)) && owner.get(n.id).root===n);
      parts.push({page,groupLabel:group.label,itemLabel:item.label,activeNodesSet,
        hasFailure:nodes.some(n=>activeNodesSet.has(n.id) && n.liveState==='failed'),
        roots,hasLive:trees.some(t=>t.hasLive),latestAt:Math.max(...trees.map(t=>t.latestAt)),
        attachedResources:page.nodes.filter(n=>n.kind==='resource' && resources.has(n.id))});
    }
    return parts;
  }

  function pinOverviewParts(parts,pinned) {
    const byId=new Map(parts.map(part=>[part.page.id,part]));
    const ids=pinned.filter(id=>byId.has(id));
    const existing=new Set(ids);
    for (const id of byId.keys()) if (!existing.has(id)) ids.push(id);
    pinned.splice(0,pinned.length,...ids);
    return ids.map(id=>byId.get(id));
  }

  function overviewPage(part) {
    const roots=new Set(part.roots.map(n=>n.id));
    const nodes=part.page.nodes.filter(n=>part.activeNodesSet.has(n.id) && !roots.has(n.id));
    return {...part.page,nodes:[...part.roots,...nodes,...part.attachedResources].map(n=>({
      ...n,offset:null,freePosition:false,parentId:roots.has(n.id)?null:n.parentId
    }))};
  }

  function findNodeOwnerPage(nodeId) {
    return ui.snap?.pages.find(p=>p.nodes.some(n=>n.id===nodeId));
  }

  function useOverviewOwner(pageId,{keepInspector=false}={}) {
    if (!ui.activeOverview || !pageId || pageId===activePage()?.id) return;
    if (ui.inspectorOpen && !keepInspector) closeInspector();
    ui.viewPageId=pageId;
    savePersistedNavState();
  }

  function openActiveOverview() {
    if (ui.activeOverview) return focusPartition();
    navigationVersion++;
    pendingProject=null;
    byId('stage').inert=false;
    byId('project-loading').hidden=true;
    closeInspector();
    closePopMenu();
    closeNotifPopover();
    cancelLinkMode();
    closeDropCreate();
    ui.overviewPinnedPageIds=[];
    ui.activeOverview=true;
    savePersistedNavState();
    resetViewport();
    renderAll(true);
    ui.wakePoll?.(true);
  }

  function focusPartition(pageId) {
    const plane=byId('canvas-plane');
    const target=[...byId('trees-root').children].find(el=>el.dataset.pageId===pageId);
    if (!target || !pageId) return resetViewport();
    const map=byId('map-area').getBoundingClientRect(), box=target.getBoundingClientRect();
    ui.panX+=map.left+30-box.left;
    ui.panY+=map.top+56-box.top;
    const from=plane.style.transform;
    applyViewportTransform();
    if (!matchMedia('(prefers-reduced-motion: reduce)').matches) {
      plane.animate([{transform:from},{transform:plane.style.transform}],{duration:280,easing:'ease-out'});
    }
  }

  function paintPartitionTabs(track,parts) {
    const signature=JSON.stringify(parts.map(p=>[p.page.id,p.groupLabel,p.itemLabel,p.hasLive]));
    if (track.dataset.signature===signature) return;
    track.dataset.signature=signature;
    track.replaceChildren(...[null,...parts].map(part=>{
      const button=document.createElement('button');
      button.className='ws-tab'+(part?.hasLive?' is-running':'');
      button.textContent=part?part.itemLabel:'全部活跃分区 ('+parts.length+')';
      button.onclick=()=>focusPartition(part?.page.id);
      if (part) {
        button.dataset.pageId=part.page.id;
        button.title=part.groupLabel+' · '+part.itemLabel+' · 双击进入画布';
        button.ondblclick=()=>selectPage(part.page.id);
      }
      return button;
    }));
  }

  function partitionHtml(part,body) {
    const title=[part.groupLabel,part.itemLabel].filter(Boolean).join(' · ');
    return `<section class="overview-partition ${part.hasLive?'has-live':''}" data-page-id="${esc(part.page.id)}">
      <div class="partition-head-row"><div class="partition-badge">
        ${part.hasLive?'<span class="dot working run-orbit"></span>':''}<span>${esc(title)}</span>
        <button type="button" class="partition-jump" data-action="enter-partition-page" data-page-id="${esc(part.page.id)}">进入画布 ↗</button>
        <button type="button" class="partition-jump" data-action="merge-page" data-page-id="${esc(part.page.id)}">合并到…</button>
      </div></div>
      <div class="partition-frame">${body}</div></section>`;
  }

  function renderOverview(container,force) {
    const parts=ui.overviewParts;
    const pages=parts.map(overviewPage);
    const sig=JSON.stringify([activePage()?.id,ui.inspectorNodeId])+JSON.stringify(parts.map((part,i)=>[part.groupLabel,part.itemLabel,part.hasLive,computeTreeSignature(pages[i])]));
    if (!force && ui.lastTreeSig===sig) return;
    ui.lastTreeSig=sig;
    ui.overviewPages=pages;
    const restore=replaceQuestionTrees(container,parts.map((part,i)=>partitionHtml(part,taskTreeHtml(pages[i],
      activePage()?.id===part.page.id?ui.inspectorNodeId:''))).join(''));
    byId('overview-empty').hidden=Boolean(parts.length);
    for (const [i,section] of [...container.children].entries()) bindNodeCardEvents(section,parts[i].page,restore);
    requestAnimationFrame(drawEdges);
  }
