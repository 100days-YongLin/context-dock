  function withoutComputerQuotes(value) {
    return value.replace(/```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)/g,'')
      .replace(/^\s*[>＞].*$|“[^”]*”|「[^」]*」|『[^』]*』|"[^"\n]*"/gm,'');
  }

  function computerBlocked(chat) {
    const entries=chat.entries || [];
    const index=entries.findLastIndex(e=>e.role==='user');
    if (index<0 && chat.state!=='failed') return false;
    const diagnostic=/browser[ _-]+access[ _-]+host[ _-]+(?:is[ _-]+)?unavailable|computer[ _-]+use[ _-]+was[ _-]+not[ _-]+approved/i;
    const browser='(?:Chrome|Safari|浏览器|电脑操控|电脑操作|Computer Use)';
    const denied='(?:(?:未|没(?:有)?)(?:能|被)?(?:获得?|得到)?(?:授权|批准|允许|许可|权限|连接)|拒绝(?:访问|授权)|'+
      '无权(?:访问|控制)|不允许(?:控制|访问)|权限(?:不足|被拒绝)|不可用|无法(?:访问|连接|控制|操控|操作)|连接失败)';
    const blocked=new RegExp(browser+'.{0,22}?'+denied+'|(?:无法|不能|没法|未获授权|没有权限|无权|未被授权|未能).{0,12}?(?:控制|操控|操作|连接|访问|打开).{0,8}?'+browser,'i');
    const recovered=/(?:已(?:经)?|现已|现在|目前|成功)\s*(?:恢复|可(?:以)?(?:正常)?(?:用|连接|控制|操作|访问|打开)|获(?:得)?授权|连接成功|成功(?:连接|控制|打开)|正常(?:访问|操作|连接))|(?:问题|故障|限制)已解决|(?:access|connection) (?:is )?(?:restored|available)/i;
    function matches(value) {
      if (typeof value!=='string') return false;
      // Inline code frequently contains the actual diagnostic. Ignore quoted examples and fenced transcripts.
      const plain=withoutComputerQuotes(value).replaceAll('`','');
      const sentences=plain.split(/[。！？\n；]/).filter(s=>!/(?:引用|示例|例如|原文|假如|如果|此前|之前|上次|上一轮|曾经|历史报错|你提到|你说的|假设)/.test(s));
      return sentences.some(s=>diagnostic.test(s) || blocked.test(s)) && !sentences.some(s=>recovered.test(s));
    }
    const last=entries.slice(index+1).findLast(e=>e.role==='assistant' || e.kind==='error' || e.kind==='tool' && (e.detail || e.summary || e.text));
    return [last?.text,last?.content,last?.summary,last?.detail,chat.state==='failed' && chat.lastError].some(matches);
  }

  // Desktop threads share the native history reader. Only Codex itself executes turns.
  function desktopHost() {
    const snap=ui.snap;
    if (!clientLocal(snap) || ui.hubDisconnected) return '';
    const id=snap.hubMode==='local'?'local':snap.hubConfig?.enabled && snap.hubConfig.workerId;
    if (!id || id==='auto' || !snap.catalog?.hosts?.some(h=>h.id===id && h.online)) return '';
    return id;
  }

  function localDesktopNode(node) {
    const host=desktopHost();
    return !!host && node?.agent==='codex-desktop' && !node.planId &&
      (node.sessionHost || node.host)===host &&
      [node.host,node.launchedHost].every(h=>!h || ['local','auto',host].includes(h));
  }

  function desktopComposer() {
    return ui.inspectorOpen && activePage()?.nodes.some(n=>n.id===ui.inspectorNodeId && n.agent==='codex-desktop');
  }

  function threadInUse(sid) {
    return ui.snap.pages.some(p=>p.nodes.some(n=>n.orcaSessionId?.toLowerCase()===sid.toLowerCase()));
  }

  async function loadDesktopChoices(select,emptyLabel,host) {
    select.replaceChildren(new Option('正在读取本机 Codex 会话…',''));
    select.disabled=true;
    try {
      const rows=await callHub('mindflow.nativeSessions',{});
      if (!select.isConnected || desktopHost()!==host) return;
      const options=rows.filter(t=>t.orcaSessionId?.startsWith('codex-native:') && !threadInUse(t.orcaSessionId))
        .map(t=>{
          const date=Number(t.updatedAt);
          const summary=[t.title || '未命名',t.cwd || t.workDir,date && new Date(date).toLocaleString(),t.orcaSessionId.slice(-8)];
          return new Option(summary.filter(Boolean).join(' · '),t.orcaSessionId);
        });
      select.replaceChildren(new Option(options.length?emptyLabel:'暂无未绑定会话',''),...options);
      select.disabled=!options.length;
      return rows;
    } catch (err) {
      select.replaceChildren(new Option('读取失败，请重试',''));
      throw err;
    }
  }

  async function bindDesktopThread(pageId,nodeId,sid,host,fields={}) {
    const page=activePage(),node=page?.nodes.find(n=>n.id===nodeId);
    if (!host || host!==desktopHost() || page?.id!==pageId ||
        (nodeId && (!localDesktopNode(node) || node.orcaSessionId || ui.inspectorNodeId!==nodeId))) {
      throw Error('任务或设备已变化，请重新选择');
    }
    if (!sid?.startsWith('codex-native:') || threadInUse(sid)) throw Error('请选择未绑定的 Codex 会话');
    const snapshot=await callHub('mindflow.mutate',{...fields,op:'importSession',agent:'codex-desktop',model:'desktop',
      host,pageId,orcaSessionId:sid,...(nodeId?{nodeId}:{})});
    const saved=snapshot.pages?.find(p=>p.id===pageId)?.nodes.find(n=>n.agent==='codex-desktop' &&
      n.orcaSessionId===sid && (!nodeId || n.id===nodeId));
    if (!saved) throw Error('未确认绑定结果，请刷新画布核对');
    if (activePage()?.id!==pageId || host!==desktopHost()) return;
    acceptChatSnapshot(snapshot);
    renderAll(true);
    return saved;
  }

  function chooseDesktopThread(page,node) {
    if (!localDesktopNode(node) || node.orcaSessionId || pendingNodeCreates.has(node.id)) return;
    const host=desktopHost();
    openModal(formHead('绑定桌面会话','chat',node.title)+`
      <div class="mf-body mf-section">
        <label for="desktop-thread">本机 Codex 会话</label>
        <select id="desktop-thread"></select>
        <small>在 Codex 桌面端发送后，按标题、目录、时间和线程尾号核对。仅列出未绑定的会话，不会发送草稿。</small>
      </div>
      <footer class="mf-foot"><button class="icon-pill-btn" id="refresh-threads">刷新列表</button>
        ${formCancel}<button id="bind-thread" class="icon-pill-btn primary" disabled>确认绑定</button></footer>`);
    const select=byId('desktop-thread'),save=byId('bind-thread'),refresh=byId('refresh-threads');
    select.onchange=()=>{save.disabled=!select.value;};
    refresh.onclick=()=>runUiTask(async()=>{
      save.disabled=refresh.disabled=true;
      try { await loadDesktopChoices(select,'选择已确认的会话',host); }
      finally {refresh.disabled=false;}
    });
    save.onclick=()=>runUiTask(async()=>{
      const sid=select.value;
      save.disabled=refresh.disabled=select.disabled=true;
      try {
        const saved=await bindDesktopThread(page.id,node.id,sid,host);
        if (!saved || !save.isConnected) return;
        closeModal();
        if (ui.inspectorNodeId===node.id) await refreshInspectorChat(true);
      } finally {save.disabled=refresh.disabled=select.disabled=false;}
    });
    refresh.click();
  }

  function desktopTools(page,node) {
    const local=localDesktopNode(node),bound=!!node.orcaSessionId;
    const key=JSON.stringify([page.id,node.id,node.orcaSessionId || '',desktopHost()]);
    const tools=byId('desktop-tools');
    if (tools.dataset.key===key && tools.dataset.local===String(local)) return;
    tools.dataset.key=key;
    tools.dataset.local=String(local);
    tools.innerHTML=local?`<button type="button" class="icon-pill-btn" data-desktop-open>${ICONS.external}
        ${bound?'复制文字并打开原会话':'打开并预填'}</button>
      ${bound?'':'<button type="button" class="icon-pill-btn" data-desktop-bind>绑定桌面会话</button>'}
      ${bound?`<button type="button" class="icon-pill-btn" data-action="open-desktop" data-page-id="${esc(page.id)}" data-node-id="${esc(node.id)}" data-session-id="${esc(node.orcaSessionId)}">原桌面会话 ↗</button>`:''}
      <small role="status"></small>`:'';
    if (!local) return;
    const open=tools.querySelector('[data-desktop-open]'),bind=tools.querySelector('[data-desktop-bind]');
    const feedback=tools.querySelector('small');
    const current=()=>{
      const p=activePage(),n=p?.nodes.find(t=>t.id===ui.inspectorNodeId);
      return open.isConnected && ui.inspectorOpen && localDesktopNode(n) &&
        key===JSON.stringify([p.id,n.id,n.orcaSessionId || '',desktopHost()]) && composer.dataset.key===draftKey(n.id,'chat') && n;
    };
    if (bind) bind.onclick=()=>{const n=current();if (n) chooseDesktopThread(page,n);};
    open.onclick=()=>runUiTask(async()=>{
      const n=current();
      if (!n || open.disabled) return;
      const prompt=composer.value.trim();
      if (bound && !prompt) return showToast('请先填写要复制的文字，或点「原桌面会话」直接查看');
      if (pendingImages(composer.dataset.images).length) return showToast('请先移除附件，桌面端仅支持文字');
      open.disabled=true;
      if (bind) bind.disabled=true;
      try {
        await pendingNodeCreates.get(n.id)?.promise;
        if (!current() || composer.value.trim()!==prompt) return;
        if (bound && !await copyText(prompt,'已复制本轮文字，未发送')) return;
        if (!current() || composer.value.trim()!==prompt) return;
        const result=await requestHub('mindflow.openDesktop',{pageId:page.id,nodeId:n.id,expectedSessionId:n.orcaSessionId || '',
          ...(!bound && prompt?{prompt}:{})});
        if (!current()) return;
        if (!result?.opened) throw Error('未确认桌面窗口已打开，请检查 Codex。草稿已保留');
        feedback.textContent=bound?'已复制，请在原会话粘贴并确认发送。':
          (result.prefilled?'已预填':'未预填，请手动填写')+'。请在桌面确认发送，再回画布绑定会话。';
      } finally {open.disabled=false;if (bind) bind.disabled=false;}
    });
  }
