  // This list belongs to a single transcript. The node's archived output rail is independent.
  const turnFiles=ui.turnFiles=(()=>{
    const panel=byId('turn-files');
    const toggle=byId('turn-files-toggle'), list=byId('turn-files-list'), more=byId('turn-files-more');
    const hint=byId('turn-files-hint');
    const limit=3;
    const deliveries=new Map();
    let owner='',requested=false,signature='',count=0,loaded=false,turn='';
    const key=(page,node)=>JSON.stringify([page.id,node.id,node.sessionHost || node.host,node.orcaSessionId]);
    function eligible(page,node) {
      return node.orcaSessionId && !node.planId && !isLegacyCodex(node) &&
        node.liveState==='done' && !node.hasPendingQuestion && !ui.busyNodes.has(node.id) &&
        !getNodeOptimisticSends(node.id).some(o=>o.pageId===page.id && !o.stopped && (o.state==='sending' || o.state==='sent'));
    }
    // A snapshot is a hint for lists and counts. Never open a file until the
    // current transcript confirms the link and its message ordinal.
    function items(page,node) {
      if (!eligible(page,node)) return [];
      const id=key(page,node), text=node.lastAssistantMessage || '';
      const cached=deliveries.get(id);
      if (cached?.text===text) return cached.files;
      if (!text) return [];
      const entries=[{role:'user',text:node.prompt},{role:'assistant',text}];
      const files=collectTurnDeliverables({entries,node,page});
      deliveries.set(id,{text,files});
      return files;
    }
    function size(page,node) {
      return items(page,node).length;
    }
    function active(page,node) {
      return requested && owner===key(page,node);
    }
    function syncPanel() {
      panel.hidden=!requested || !loaded || !count;
      if (panel.hidden && ui.menuOpen && panel.contains(menuAnchor)) closePopMenu();
      if (!panel.hidden) {
        expand(mobileMedia.matches);
        syncHint();
      }
    }
    function clear() {
      requested=loaded=false;
      owner=signature=turn='';
      count=0;
      syncPanel();
      list.replaceChildren();
    }
    function check(page,node) {
      if (owner && (owner!==key(page,node) || !eligible(page,node))) clear();
    }
    function flip(page,node) {
      if (!eligible(page,node)) return false;
      check(page,node);
      if (loaded && !count) return false;
      owner=key(page,node);
      requested=!requested;
      syncPanel();
      showTaskDetails(page,node);
      return true;
    }
    function syncHint() {
      hint.hidden=!mobileMedia.matches || panel.hidden || list.clientHeight===0 || list.scrollHeight<=list.clientHeight;
      if (!hint.hidden) hint.textContent=list.scrollTop+list.clientHeight>=list.scrollHeight-1?'向上查看更多':'滚动查看更多';
    }
    new ResizeObserver(syncHint).observe(list);
    list.addEventListener('scroll',syncHint);
    function expand(all) {
      more.hidden=mobileMedia.matches || count<=limit;
      more.setAttribute('aria-expanded',String(all));
      more.textContent=count<=limit?'':all?'收起列表':'展开其余 '+(count-limit)+' 项';
      for (const [index,row] of [...list.children].entries()) row.hidden=!all && index>=limit;
      list.scrollTop=0;
    }
    toggle.onclick=()=>{
      const page=activePage(), node=page?.nodes.find(n=>n.id===ui.inspectorNodeId);
      if (node && active(page,node)) {
        flip(page,node);
        byId('task-details').querySelector('[data-action="toggle-turn-files"]')?.focus({preventScroll:true});
      }
    };
    more.onclick=()=>expand(more.getAttribute('aria-expanded')!=='true');
    mobileMedia.addEventListener('change',syncPanel);

    function row(item) {
      const link=classifyChatLink(item.target);
      const web=item.kind==='url';
      if (link?.kind!==(web?'external':'file')) return '';
      const name=web ? item.title || link.url : link.filePath.split('/').pop() || item.title;
      const type=String(item.type || (web?'URL':'FILE')).toUpperCase();
      const tone=web?'web':/^(PDF|PPTX?)$/.test(type)?'red':/^(XLSX?|CSV|TSV)$/.test(type)?'green':
        /^(PNG|JPE?G|SVG|WEBP|GIF|MP4)$/.test(type)?'violet':'blue';
      const ordinal=Number.isSafeInteger(item.ordinal)?` data-ordinal="${item.ordinal}"`:'';
      const title=item.title && item.title!==name ? item.title+' · '+name : name;
      return `<li${ordinal} title="${esc(title)}">${chatLinkOpen(item.target)}
        <span class="turn-file-icon ${tone}" aria-hidden="true">${web?ICONS.external:ICONS.file}<b>${esc(type.slice(0,5))}</b></span>
        <span class="turn-file-name">${esc(name)}</span>${ICONS.external}</a></li>`;
    }
    function show(page,node,chat) {
      if (!ui.inspectorOpen || activePage()?.id!==page.id || ui.inspectorNodeId!==node.id) return;
      if (isDirectTask(node)) refreshDirectModelLabel(node,chat);
      if (!eligible(page,node) || chat.state!=='done' || chat.pendingQuestion) return clear();
      check(page,node);
      const user=chat.entries.findLast(e=>e.role==='user' && !isChildQuestionNotice(e,node));
      const next=JSON.stringify([chat.epoch,user?.ordinal ?? user?.text]);
      if (loaded && next!==turn) clear();
      turn=next;
      const files=collectTurnDeliverables({entries:chat.entries,node,page,cursor:chat.cursor});
      const rows=files.map(row).filter(Boolean);
      const html=rows.join('');
      if (loaded && signature===html && deliveries.get(owner)?.text===(node.lastAssistantMessage || '')) return;
      owner=key(page,node);
      loaded=true;
      signature=html;
      count=rows.length;
      deliveries.set(owner,{text:node.lastAssistantMessage || '',files});
      if (!count && requested) {
        requested=false;
        if (cleanNodeOutputs(node.outputs).length) saveInsMetaOpen(true);
        else showToast('本轮没有可打开的交付文件');
      }
      if (ui.menuOpen && panel.contains(menuAnchor)) closePopMenu();
      list.innerHTML=html;
      byId('turn-files-count').textContent=count;
      toggle.setAttribute('aria-label','收起本轮交付文件，'+count+' 项');
      syncPanel();
      renderWorkflowTrees(false);
    }
    function fallback(page,node) {
      if (!node || !active(page,node) || loaded) return;
      clear();
      if (cleanNodeOutputs(node.outputs).length) {
        saveInsMetaOpen(true);
        showTaskDetails(page,node);
      }
    }
    return {show,check,clear,size,items,active,flip,fallback};
  })();
