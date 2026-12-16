  // The example only changes its own DOM. Never install sample nodes into ui.snap.
  function openExample() {
    const nodes=[
      ['paperclip','上游资料','城市步行笔记','河畔 · 老街 · 市集','河边步道早晨安静，老街的书店十点开门。周末市集只在下午开放。'],
      ['flow','主控 Agent','策划周末漫游','拆解任务 · 协调分工','用步行笔记策划半日行程。让路线规划师安排时间，城市编辑撰写导览。'],
      ['spark','路线规划师','编排行程','时间与动线','09:00 河畔步道 → 10:30 老街书店 → 13:00 周末市集。全程步行约三公里。'],
      ['spark','城市编辑','撰写导览','沿途故事','从河堤上第一束晨光出发，穿过老街的书香，把午后留给市集的面包摊。'],
      ['file','交付物','漫游手册.md','两份成果已汇总','09:00 沿河堤散步，10:30 到老街书店挑一本书。午餐后，去周末市集尝尝新出炉的面包。']
    ];
    openModal(formHead('周末城市漫游','flow','示例画布 · 虚构项目 · 不消耗 Token')+`
      <div class="mf-body" id="mf-demo">
        <div class="demo-map">
          <svg aria-hidden="true" viewBox="0 0 1000 260" preserveAspectRatio="none" fill="none" stroke="currentColor" stroke-width="2">
            <path d="M200 130H300 M455 130 C525 130 475 65 550 65 M455 130 C525 130 475 195 550 195
              M700 65 C780 65 720 130 810 130 M700 195 C780 195 720 130 810 130"/>
          </svg>
          ${nodes.map(([icon,role,title,sub],i)=>`<button type="button" data-demo="${i}">
            <span>${ICONS[icon] || ICONS.paperclip}${role}</span><b>${title}</b><small>${sub}</small></button>`).join('')}
        </div>
        <section class="mf-section" aria-live="polite"><strong id="demo-title"></strong><span id="demo-copy"></span></section>
      </div>
      <footer class="mf-foot"><button type="button" class="icon-pill-btn" id="demo-back">返回入门</button>
        <button type="button" class="icon-pill-btn primary" id="demo-next"></button></footer>`);
    const cards=byId('mf-demo').querySelectorAll('[data-demo]');
    function select(i) {
      cards.forEach((el,j)=>el.setAttribute('aria-pressed',String(j===i)));
      byId('demo-title').textContent=nodes[i][2];
      byId('demo-copy').textContent=nodes[i][4];
      byId('demo-next').textContent=['查看任务','查看分工','查看文案','查看交付物','选择我的工作区'][i];
      byId('demo-next').onclick=i===nodes.length-1 ? ()=>openAddWorkspaceModal() : ()=>select(i+1);
    }
    cards.forEach((el,i)=>el.onclick=()=>select(i));
    byId('demo-back').onclick=welcomeUI.open;
    select(0);
  }

  // A new workspace is seeded with a generated ID, even before any user action.
  function hasGuideTask(page) {
    const nodes=page?.nodes || [];
    if (nodes.length!==1) return nodes.length>1;
    const n=nodes[0];
    return Boolean(n.kind==='resource' || n.parentId || n.prompt?.trim() || n.orcaSessionId ||
      n.lastAssistantMessage || n.inputs?.length || n.outputs?.length ||
      n.title!==page.title+' 主控事项' && n.id!=='node_root_1');
  }

  const welcomeUI=(()=>{
    const key='mf-guide-v1';
    const tip=byId('mf-tip');
    let stage='',scheduled=false;
    function setStage(value) {
      stage=value;
      try {localStorage.setItem(key,value);} catch {}
    }
    function open() {
      const local=clientLocal(ui.snap);
      const page=activePage(), ready=page?.workDir && !ui.activeOverview;
      const suggested=!ready && projectGroups(ui.snap).flatMap(g=>g.items)
        .find(item=>item.dir && item.host==='local' && item.project);
      const description=ui.activeOverview?'总览只展示活跃任务，请先打开具体工作区。':
        page?.workDir || '尚未指定目录。直接运行会使用默认目录，无法保证读到你的项目文件。';
      openModal(formHead('欢迎使用 MindFlow','flow','先核对工作目录，再选择已登录的模型。')+`
        <div class="mf-body">
          <section class="mf-section"><strong>${ui.activeOverview?'活跃总览':esc(page?.title || '我的工作区')}</strong>
            <small>${esc(description)}</small>
            ${suggested?`<button class="proj-item guide-project" id="guide-project">
              <span><b>${esc(suggested.label)}</b><small>${esc(suggested.dir)}</small></span><span>使用此工作区</span></button>`:''}
            <div class="client-bar"><button class="icon-pill-btn ${ready || suggested?'':'primary'}" id="guide-workspace">打开工作区</button>
              ${page && !ui.activeOverview?`<button class="icon-pill-btn ${ready?'primary':''}" id="guide-task">新建任务</button>`:''}</div></section>
          <section class="mf-section"><strong>${local?'本机 Agent 与模型':'Agent 与模型'}</strong>
            <div id="guide-agents" role="status">正在检查…</div>
            <small id="guide-login"></small></section>
          <section class="mf-section"><strong>找回任务结果</strong>
            <small>点任务卡查看回复。归档后，展开顶部「产出」打开报告或文件。</small></section>
        </div>
        <footer class="mf-foot">${local?'<button class="icon-pill-btn" id="guide-client">客户端与版本</button>':''}
          <button class="icon-pill-btn" id="guide-demo">示例画布 · 零 Token</button></footer>`);
      if (suggested) byId('guide-project').onclick=()=>{closeModal();void runUiTask(()=>openProject(suggested));};
      byId('guide-workspace').onclick=()=>openAddWorkspaceModal();
      if (byId('guide-task')) byId('guide-task').onclick=()=>{closeModal();void runUiTask(addRootTask);};
      byId('guide-demo').onclick=openExample;
      if (local) byId('guide-client').onclick=()=>clientUI.open();
      const list=byId('guide-agents');
      function show(s) {
        if (!list.isConnected) return;
        const agents=s?.agents?.length?s.agents:ui.snap?.catalog?.models || [];
        list.innerHTML=agents.map(a=>`<div class="client-bar"><span>${esc(a.label || a.model)}</span>
          <small>${clientLogin(s?.agents?.length?a.login:null)}</small></div>`).join('') || '<small>暂无可用模型</small>';
        byId('guide-login').textContent=s?.agents?.some(a=>a.login==='signed-in')?'':'请在 Orca 中登录并确认模型能正常对话，再回到这里。';
      }
      if (local) clientUI.read(true).then(show,()=>show(null)); else show(null);
    }
    function sync() {
      if (!ui.snap?.pages || ui.connecting) return;
      if (!scheduled && clientLocal(ui.snap)) {
        scheduled=true;
        setTimeout(()=>clientUI.read().catch(()=>{}),0);
      }
      if (!stage) {
        try {stage=localStorage.getItem(key);} catch {}
        const existing=ui.snap.pages.some(hasGuideTask);
        if (!stage) setStage(existing?'done':'welcome');
      }
      if (stage==='done') {tip.hidden=true;return;}
      const nodes=activePage()?.nodes || [];
      if (stage!=='derive' && nodes.some(n=>n.parentId || n.upstreamIds?.length || n.downstreamIds?.length)) setStage('derive');
      else if (stage==='welcome' && hasGuideTask(activePage())) setStage('link');
      const ready=stage==='welcome' && !ui.activeOverview && activePage()?.workDir;
      const result=stage==='link' && nodes.find(n=>n.outputs?.length);
      tip.hidden=ui.activeOverview && stage!=='welcome';
      const signature=JSON.stringify([stage,ready,activePage()?.id,result?.id,ui.activeOverview]);
      if (tip.dataset.signature===signature) return;
      tip.dataset.signature=signature;
      tip.dataset.stage=stage;
      const copy={welcome:ready?'已选工作区 · '+activePage().title:'欢迎使用 MindFlow · 先选择工作区',
        link:result?'任务已归档，展开「产出」查看文件。':'点任务卡查看回复，归档后展开「产出」。',
        derive:'打开任务，选择「派生子代理」分配工作。'};
      const action=ready?'新建任务':stage==='welcome'?'开始使用':result?'查看任务':stage==='link'?'下一步':'知道了';
      tip.innerHTML=`<span>${esc(copy[stage])}</span><button class="icon-pill-btn primary" id="tip-next">${action}</button>
        ${stage==='welcome'?'<button class="icon-pill-btn" id="tip-demo">示例画布</button>':''}
        <button class="mini-tool" aria-label="跳过引导" id="tip-close">${ICONS.close}</button>`;
      if (stage==='welcome') byId('tip-demo').onclick=openExample;
      byId('tip-close').onclick=()=>{setStage('done');tip.hidden=true;};
      byId('tip-next').onclick=()=>{
        if (ready) return void runUiTask(addRootTask);
        if (result) {
          setStage('done');
          tip.hidden=true;
          return locateTask(result.id);
        }
        if (stage==='welcome') return open();
        setStage(stage==='link'?'derive':'done');
        sync();
      };
    }
    byId('mf-guide').onclick=open;
    return {open,sync};
  })();
