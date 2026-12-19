  // A self-contained playback. The seven cards never become workspace nodes.
  function openExample() {
    const roles=[
      {icon:'branch',name:'研发',task:'离线存储',ask:'断网时保留每次编辑，恢复连接后再同步。',
        work:'已写入本地草稿，正在合并重连后的修改。',result:'重连后自动同步。同一条笔记有冲突时保留两个版本。',file:'sync.patch',end:13},
      {icon:'check',name:'测试',task:'断网回归',ask:'覆盖断网、重启、重连和双端冲突。',
        work:'断网重启后草稿仍在，正在验证双端冲突。',result:'24 项用例全部通过。重复重连没有产生重复笔记。',file:'回归报告.md',end:15},
      {icon:'pencil',name:'文档',task:'发布说明',ask:'告诉用户怎样判断保存状态、处理冲突。',
        work:'已写完离线提示，正在补充冲突处理步骤。',result:'离线时显示「已存到本机」。重连后可对比并合并两份笔记。',file:'更新日志.md',end:12}
    ];
    const cards=[
      ['feishu','飞书需求','离线编辑','产品需求 · PRD'],
      ['github','GitHub 仓库','star-note','main · v2.3'],
      ['flow','主控 Agent','按职责自动派发',''],
      ...roles.map(r=>[r.icon,r.name,r.task,'']),
      ['file','主控汇总','飞书稿与版本包','']
    ];
    const edges=[[0,2],[1,2],[2,3],[2,4],[2,5],[3,6],[4,6],[5,6]];
    openModal(formHead('StarNote v2.4 · 离线编辑','flow','示例画布 · 不耗额度，不连接服务，不写配置')+`
      <div class="mf-body" id="mf-demo">
        <div class="demo-bar">
          <b id="demo-stage" role="status"></b>
          <button type="button" class="icon-pill-btn" id="demo-play"></button>
          <button type="button" id="demo-finish">查看结果</button>
        </div>
        <div class="demo-map">
          <svg aria-hidden="true">${edges.map(()=>'<path/>').join('')}</svg>
          ${cards.map(([icon,name,title,caption],i)=>`<button type="button" data-demo="${i}" aria-controls="demo-thread">
            <span>${ICONS[icon]}${name}</span><b>${title}</b><small>${caption}</small>
            ${roles[i-3]?'<i></i>':''}</button>`).join('')}
        </div>
        <section id="demo-thread" aria-labelledby="demo-title">
          <div><strong id="demo-title"></strong><span>点卡片查看详情</span></div>
          <div id="demo-copy"></div>
        </section>
      </div>
      <footer class="mf-foot"><button type="button" class="icon-pill-btn" id="demo-back">返回入门</button>
        <button type="button" class="icon-pill-btn primary" id="demo-next">选择我的工作区${ICONS.chevRight}</button></footer>`);

    const demo=byId('mf-demo'), map=demo.querySelector('.demo-map');
    const buttons=map.querySelectorAll('button'), paths=map.querySelectorAll('path');
    const play=byId('demo-play'), finish=byId('demo-finish');
    // Anchor both ends to measured card edges, including the vertical phone layout.
    const observer=new ResizeObserver(()=>{
      const rect=map.getBoundingClientRect();
      const vertical=getComputedStyle(map).getPropertyValue('--vertical').trim()==='1';
      const boxes=Array.from(buttons,b=>b.getBoundingClientRect());
      edges.forEach(([from,to],i)=>{
        const a=boxes[from], b=boxes[to];
        const x=(vertical?a.left+a.width/2:a.right)-rect.left;
        const y=(vertical?a.bottom:a.top+a.height/2)-rect.top;
        const u=(vertical?b.left+b.width/2:b.left)-rect.left;
        const v=(vertical?b.top:b.top+b.height/2)-rect.top;
        const dx=vertical?0:(u-x)*.6, dy=vertical?(v-y)*.6:0;
        paths[i].setAttribute('d',`M${x} ${y} C${x+dx} ${y+dy} ${u-dx} ${v-dy} ${u} ${v}`);
      });
    });
    observer.observe(map);
    buttons.forEach(b=>observer.observe(b));
    const last=18;
    let tick=8,selected=2,timer=null,preview=true;
    const line=(who,text)=>`<p><b>${who}</b>${text}</p>`;
    function inspect(i) {
      selected=i;
      buttons.forEach((b,j)=>b.setAttribute('aria-pressed',String(j===i)));
      const role=roles[i-3], done=tick===last;
      byId('demo-title').textContent=cards[i][1]+(role || i===2?' · 对话':'');
      let copy;
      if (i===0) copy=line('需求','用户在地铁里也能编辑笔记，退出再打开时内容仍在。')+line('验收','联网后自动同步，双端修改不能互相覆盖。');
      if (i===1) copy=line('基线','star-note · main · v2.3')+line('范围','复用现有同步模块，新增离线草稿和冲突处理。');
      if (i===2) copy=line('你','根据飞书需求和仓库准备 v2.4，分工完成后交给我确认。')+
        line('主控',done?'已汇总三个线程的结果。飞书稿待确认，版本包未发布。':tick<3?'正在核对需求和代码，准备按职责派发。':'已并行派发给研发、测试和文档。点任一角色查看独立对话。');
      if (role) copy=line('主控',role.ask)+line(role.name,tick<3?'等待派发':tick>=role.end?role.result:
        tick<7?'已接收任务，正在核对需求和仓库。':role.work)+(tick>=role.end?line('产出',role.file):'');
      if (i===6) copy=done?line('飞书稿','已拟好发布说明，待确认后再写入飞书。')+
        line('版本包','star-note-2.4.zip · 补丁、回归报告（24 项通过）和更新日志。')+
        line('试一试','任务左端接飞书或 GitHub，右端派生子任务并分配职责。'):
        line('目标','主控收齐三份结果后，整理飞书发布稿和版本包，等待你确认。');
      const body=byId('demo-copy');
      if (body.innerHTML!==copy) body.innerHTML=copy;
    }
    function paint() {
      demo.dataset.playing=String(Boolean(timer));
      const done=tick===last;
      const running=roles.filter(r=>tick>=3 && tick<r.end).length;
      const stage=done?'已汇总 · 待确认':tick<3?'主控正在派发':!running?'主控正在汇总':
        running===3?'3 个 Agent 并行':'剩余 '+running+' 个进行中';
      const status=byId('demo-stage'), label=preview?'并行预览 · 3 个 Agent':stage;
      if (status.textContent!==label) status.textContent=label;
      play.textContent=preview?'运行演示':done?'重播':timer?'暂停':'继续';
      finish.hidden=done;
      buttons[2].querySelector('small').textContent=tick<3?'核对资料':done?'汇总完成':'已派发 3 个任务';
      buttons[6].querySelector('small').textContent=done?'待确认 · 未发布':'已收到 '+roles.filter(r=>r.end<=tick).length+' / 3';
      roles.forEach((r,j)=>{
        const b=buttons[j+3], percent=Math.max(0,Math.min(100,Math.round((tick-2)*100/(r.end-2))));
        b.dataset.state=tick<3?'idle':percent===100?'done':'running';
        b.querySelector('small').textContent=tick<3?'待派发':percent===100?'已完成':'进行中 '+percent+'%';
        b.style.setProperty('--progress',percent+'%');
      });
      edges.forEach(([a,b],i)=>paths[i].classList.toggle('live',a<2?tick<3:b===6?tick>=roles[a-3].end:buttons[b].dataset.state==='running'));
      inspect(selected);
    }
    function pause() {
      clearInterval(timer);
      timer=null;
    }
    function complete() {
      pause();
      preview=false;
      tick=last;
      selected=6;
      paint();
    }
    function dispose() {
      pause();
      observer.disconnect();
      modal.removeEventListener('close',dispose);
    }
    modal.addEventListener('close',dispose);
    buttons.forEach((b,i)=>b.onclick=()=>inspect(i));
    play.onclick=()=>{
      if (timer) pause();
      else {
        if (preview || tick===last) {tick=0;selected=2;preview=false;}
        timer=setInterval(()=>{
          if (!demo.isConnected || !modal.open) return dispose();
          if (++tick===last) complete();
          else paint();
        },800);
      }
      paint();
    };
    finish.onclick=()=>{complete();play.focus();};
    byId('demo-back').onclick=()=>{dispose();welcomeUI.open();};
    byId('demo-next').onclick=()=>{dispose();openAddWorkspaceModal();};
    paint();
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
    function openTeam() {
      if (ui.activeOverview || !directoryKey(activePage()?.workDir)) return openAddWorkspaceModal();
      closeModal();
      void runUiTask(()=>openPlans(null,true));
    }
    function open() {
      const local=clientLocal(ui.snap);
      const page=activePage(), ready=!ui.activeOverview && directoryKey(page?.workDir);
      const hosts=ui.snap.catalog?.hosts || [];
      const device=hosts.find(h=>h.id===(page?.projectHost || 'local')) || hosts.find(h=>h.online) || hosts[0];
      const suggested=!ready && projectGroups(ui.snap).flatMap(g=>g.items)
        .find(item=>item.dir && item.host==='local' && item.project);
      const description=ui.activeOverview?'总览只展示活跃任务，请先打开具体工作区。':
        ready || '请先选择包含项目文件的工作目录。未指定时，Agent 可能读不到项目。';
      openModal(formHead('欢迎使用 MindFlow','flow','连接飞书、GitHub 与本地文件，让多个 Agent 并行协作。')+`
        <div class="mf-body">
          <button id="guide-demo" type="button"><span>示例画布 · 零 Token</span><b>看研发、测试和文档如何并行准备发布</b>${ICONS.chevRight}</button>
          <section class="mf-section"><strong>${ui.activeOverview?'活跃总览':esc(page?.title || '我的工作区')}</strong>
            <small>${esc(description)}</small>
            ${suggested?`<button class="proj-item guide-project" id="guide-project">
              <span><b>${esc(suggested.label)}</b><small>${esc(suggested.dir)}</small></span><span>使用此工作区</span></button>`:''}
            <div class="client-bar"><button class="icon-pill-btn ${ready || suggested?'':'primary'}" id="guide-workspace">打开工作区</button>
              ${ready?'<button class="icon-pill-btn" id="guide-task">新建任务</button>':''}</div></section>
          <section class="mf-section"><strong>让多个 Agent 接力完成任务</strong>
            <small>在「派活」选「开发需求」，写下目标，分别给规划、实施和验收选模型。每一步会收到前面的结果。</small>
            <small>核对设备和目录后再点「派发」。运行会消耗模型额度，实施步骤可能修改项目文件。</small>
            ${ready?'<div class="client-bar"><button class="icon-pill-btn primary" id="guide-team">打开派活草稿</button></div>':''}
          </section>
          <section class="mf-section"><strong>${device?.directEngines?esc(device.label || device.id)+' · 直连引擎':local?'本机 Agent 与模型':'Agent 与模型'}</strong>
            <div id="guide-agents" role="status">正在检查…</div>
            <small id="guide-login"></small></section>
          <section class="mf-section"><strong>添加资料与查看结果</strong>
            <small>从任务左侧连接上游资料。飞书和私有 GitHub 仓库需在运行设备上用有读取权限的账号授权。链接本身不授予访问权限，请勿粘贴令牌。</small>
            <small>点任务卡看对话，点「产出」看本轮文件或历史归档。</small></section>
        </div>
        ${local?'<footer class="mf-foot"><button class="icon-pill-btn" id="guide-client">客户端与版本</button></footer>':''}`);
      if (suggested) byId('guide-project').onclick=()=>{closeModal();void runUiTask(()=>openProject(suggested));};
      byId('guide-workspace').onclick=()=>openAddWorkspaceModal();
      if (ready) byId('guide-team').onclick=openTeam;
      if (ready) byId('guide-task').onclick=()=>{closeModal();void runUiTask(addRootTask);};
      byId('guide-demo').onclick=openExample;
      if (local) byId('guide-client').onclick=()=>clientUI.open();
      const list=byId('guide-agents');
      function show(s) {
        if (!list.isConnected) return;
        const agents=s?.agents?.length?s.agents:ui.snap?.catalog?.models || [];
        list.innerHTML=agents.map(a=>`<div class="client-bar"><span>${esc(a.label || a.model)}</span>
          <small>${clientLogin(s?.agents?.length?a.login:null)}</small></div>`).join('') || '<small>暂无可用模型</small>';
        byId('guide-login').textContent=s?.agents?.length && agents.every(a=>a.login==='signed-in')?
          '新建任务时可选择已登录的模型。':
          '请在运行设备打开 Orca，登录所选模型的账号并确认能对话，再刷新画布。状态未知时请到 Orca 核对。';
      }
      if (device?.directEngines) {
        const detected=directAgentsOn(device).filter(key=>device.directStatus?.[key]!=='missing');
        list.innerHTML=['codex','antigravity'].map(key=>{
          const label=typeof directStatusLabel==='function'?directStatusLabel(device,key):
            !device.online?'设备离线':!detected.includes(key)?'未检测到':
            device.directStatus?.[key]==='signed-out'?'未登录':'已检测 · 登录状态未知';
          return `<div class="client-bar"><span>${directAgentName(key)} CLI</span><small>${label}</small></div>`;
        }).join('');
        const login=byId('guide-login');
        if (!device.online) login.textContent='请先在运行设备启动 MindFlow 服务，设备上线后刷新画布。';
        else if (!detected.length) login.textContent='请在运行设备安装并登录 Codex 或 Antigravity CLI。若终端能找到 codex 或 agy，请检查服务的 PATH 后刷新。';
        else login.textContent='模型列表可用不代表已登录。在运行设备的终端打开 codex 或 agy，按提示登录后刷新画布。若仍失败，请核对服务和终端是否使用同一系统账号。';
      } else if (local && ui.snap.hubMode==='local') clientUI.read(true).then(show,()=>show(null)); else show(null);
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
      const ready=stage==='welcome' && !ui.activeOverview && activePage()?.workDir?.trim();
      const result=stage==='link' && nodes.find(n=>n.outputs?.length);
      tip.hidden=ui.activeOverview && stage!=='welcome';
      const signature=JSON.stringify([stage,ready,activePage()?.id,result?.id,ui.activeOverview]);
      if (tip.dataset.signature===signature) return;
      tip.dataset.signature=signature;
      tip.dataset.stage=stage;
      const copy={welcome:ready?'已选工作区 · '+activePage().title:'欢迎使用 MindFlow · 先选择工作区',
        link:result?'任务已归档，展开「产出」查看文件。':'点任务卡查看对话，点「产出」查看文件。',
        derive:'给子任务指定职责，让主控按角色派发。'};
      const action=ready?'新建任务':stage==='welcome'?'开始使用':result?'查看任务':stage==='link'?'下一步':'知道了';
      tip.innerHTML=`<span>${esc(copy[stage])}</span><button class="icon-pill-btn primary" id="tip-next">${action}</button>
        ${ready?'<button class="icon-pill-btn" id="tip-team">多 Agent 派活</button>':''}
        ${stage==='welcome'?'<button class="icon-pill-btn" id="tip-demo">示例画布</button>':''}
        <button class="mini-tool" aria-label="跳过引导" id="tip-close">${ICONS.close}</button>`;
      if (ready) byId('tip-team').onclick=open;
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
