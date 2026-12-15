  const dropCreate=byId('drop-create-popover');
  let frozenLink=null;
  function closeDropCreate() {
    if (dropCreate.hidden) return;
    frozenLink=null;
    dropCreate.hidden=true;
    dropCreate.onclick=dropCreate.oncontextmenu=null;
    queueLinkPreview();
  }

  function showEndpointMenu(html,{clientX,clientY},choose) {
    dropCreate.innerHTML=html;
    dropCreate.hidden=false;
    const right=Math.min(innerWidth,byId('map-area').getBoundingClientRect().right);
    const w=dropCreate.offsetWidth,h=dropCreate.offsetHeight;
    const x=clientX+w+16<=right?clientX+8:clientX-w-8;
    const y=clientY+h+16<=innerHeight?clientY+8:clientY-h-8;
    dropCreate.style.left=Math.max(8,Math.min(x,right-w-8))+'px';
    dropCreate.style.top=Math.max(8,Math.min(y,innerHeight-h-8))+'px';
    const choices=[...dropCreate.querySelectorAll('button')];
    choices[0].focus({preventScroll:true});
    dropCreate.onkeydown=e=>{
      if (e.key==='Tab') closeDropCreate();
      if (!['ArrowDown','ArrowUp'].includes(e.key)) return;
      e.preventDefault();
      choices[(choices.indexOf(e.target)+(e.key==='ArrowDown'?1:-1)+choices.length)%choices.length].focus();
    };
    dropCreate.onclick=dropCreate.oncontextmenu=e=>{
      const button=e.target.closest('button');
      if (!button) return;
      e.preventDefault();
      e.stopPropagation();
      const edit=e.type==='contextmenu';
      if (edit && !button.dataset.targetId && !button.dataset.botId) return;
      closeDropCreate();
      void runUiTask(()=>choose(button.dataset,edit));
    };
  }

  function openDownstreamAt(src,target,point,input=false) {
    if (!src || !target?.closest('#map-area') || target.closest('.zoom-hud,.wf-node,button')) return;
    if (src.kind==='resource') {
      openTaskModal('create-from-resource',src);
      return;
    }
    const page=activePage(),targets=resolveDeployTargets(ui.snap);
    const direction=input?'upstream':'downstream';
    frozenLink={fromId:src.id,clientX:point.clientX,clientY:point.clientY};
    const docs=`<button data-drop-choice="resource"><span class="mf-symbol feishu">${ICONS.feishu}</span>
      <span>${input?'添加上游输入资料':'连接飞书文档 / GitHub 仓库'}<small>${input?'飞书云文档 · GitHub 仓库 · 本地文件':'设为下游输出目标'}</small></span></button>`;
    showEndpointMenu(`<small>${input?'输入到':'从'}「${esc(src.title)}」${input?'':'继续'}</small>
      ${input?docs:`<button data-drop-choice="agent"><span class="mf-symbol">${ICONS.spark}</span>
        <span>新建下游 Agent<small>选模型与强度 · 待命或立即执行</small></span></button>`}
      <section><b>${input?'上游环境参考服务器':'绑定部署服务器'}</b>
        <div class="mf-chips">${targets.map(t=>deployChip(t)).join('')}<button class="server-chip" data-add-server title="新增服务器并连接">＋</button></div></section>
      ${input?'':`<section><b>绑定飞书机器人通知</b>${botChoices()}</section>`+docs}`,point,(data,edit)=>{
        if (page.id!==activePage()?.id) return;
        if (data.dropChoice==='agent') return openTaskModal('create-child',src);
        if (data.dropChoice==='resource') return openResourceModal(src,input);
        if (data.addServer!==undefined) return editDeployTarget({},false,{id:src.id,direction});
        if (data.addBot!==undefined) return editBot(null,{page,taskId:src.id});
        if (data.botId) return edit?editBot(botById(data.botId),{page,taskId:src.id}):placeBot(page,data.botId,src.id);
        const t=targets.find(t=>t.id===data.targetId);
        if (t) return edit?editDeployTarget(t):placeServer(page,t,src.id,null,direction);
      });
    queueLinkPreview();
  }

  document.addEventListener('pointerdown',e=>{
    if (!dropCreate.contains(e.target)) closeDropCreate();
  },true);
  window.addEventListener('resize',closeDropCreate);
  byId('stage').addEventListener('dblclick',e=>{
    if (ui.activeOverview || ui.linkingFromId || e.target.closest('.wf-node,.zoom-hud,.inspector-drawer,button')) return;
    const page=activePage();
    if (!page) return;
    const rect=byId('trees-root').getBoundingClientRect();
    const offset={x:(e.clientX-rect.left)/ui.zoom-138,y:(e.clientY-rect.top)/ui.zoom-48};
    showEndpointMenu(`<button data-drop-choice="root">${ICONS.spark} 新建 AI 根任务</button>
      <button data-drop-choice="input">${ICONS.paperclip} 添加输入资料 · 飞书、GitHub、文件</button>
      <section><b>放置飞书机器人</b>${botChoices()}</section>`,e,(data,edit)=>{
        if (activePage()?.id!==page.id) return;
        if (data.addBot!==undefined) return editBot(null,{page,offset});
        if (data.botId) return edit?editBot(botById(data.botId),{page,offset}):placeBot(page,data.botId,null,offset);
        return data.dropChoice==='root'?openTaskModal('create-root',null,offset):openResourceModal(null,false,offset);
      });
  });
