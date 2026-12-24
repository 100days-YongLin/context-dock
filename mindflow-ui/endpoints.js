  const dropCreate=byId('drop-create-popover');
  let frozenLink=null;
  dropCreate.addEventListener('pointermove',()=>dropCreate.classList.remove('keyboard-nav'));
  function closeDropCreate() {
    if (dropCreate.hidden) return;
    frozenLink=null;
    dropCreate.hidden=true;
    dropCreate.onclick=dropCreate.oncontextmenu=dropCreate.onkeydown=null;
    queueLinkPreview();
  }

  function dropRow({title,detail,icon,variant='',attrs,items}) {
    return `<button type="button" role="menuitem" ${attrs}${items?' aria-haspopup="menu"':''}>
      <span class="mf-symbol${variant?' '+variant:''}">${ICONS[icon]}</span>
      <span class="drop-copy" title="${esc(title+' · '+detail)}">${esc(title)}<small>${esc(detail)}</small></span>
      ${items?`<span class="drop-chev" aria-hidden="true">${ICONS.chevRight}</span>`:''}
    </button>`;
  }

  function serverDropRow(src,input,targets) {
    const direction=input?'upstream':'downstream';
    const add=()=>editDeployTarget({},false,{id:src.id,direction});
    const row={
      title:input?'上游环境参考服务器':'绑定部署服务器',variant:'server',icon:'serverBadge',
      detail:targets.length?targets.map(t=>t.name).join(' · '):'绑定算力设备或新增 SSH 服务器',
      attrs:'data-drop-choice="server"',select:add
    };
    if (targets.length) {
      row.items=targets.map(t=>({
        title:t.name,variant:'server',icon:'serverBadge',attrs:`data-target-id="${esc(t.id)}"`,
        detail:[t.status,t.sshTarget || t.deviceId,t.deployPath].filter(Boolean).join(' · ')+'（右键编辑）',
        select:page=>placeServer(page,t,src.id,null,direction),edit:()=>editDeployTarget(t)
      }));
      row.items.push({title:'新增 SSH 服务器',detail:'填写主机地址与部署目录并连接',
        variant:'server',icon:'plus',attrs:'data-add-server',select:add});
    }
    return row;
  }

  function botDropRow(src,offset,bots) {
    const add=page=>editBot(null,{page,taskId:src?.id,offset});
    const row={
      title:src?'绑定飞书机器人通知':'放置飞书机器人',variant:'bot',icon:'botBadge',
      detail:src?'完成自动推送摘要 · 待确认提醒':'配置群机器人，连接任务后自动通知',
      attrs:'data-drop-choice="bot"',select:add
    };
    if (bots.length) {
      const first=bots[0];
      const policy=first.notifyOnDone?'完成自动推送':first.notifyOnQuestion?'待确认提醒':'已暂停';
      row.detail=bots.length===1?first.name+' · '+policy:first.name+' 等 '+bots.length+' 个已配机器人';
      row.items=bots.map(b=>({
        title:b.name,variant:'bot',icon:'botBadge',attrs:`data-bot-id="${esc(b.id)}"`,
        detail:`${botLabel(b)} · ${b.mode==='app'?'应用':'Webhook'} ${b.maskedToken}（右键编辑）`,
        select:page=>placeBot(page,b.id,src?.id || null,offset),
        edit:page=>editBot(b,{page,taskId:src?.id,offset})
      }));
      row.items.push({title:'新增飞书机器人',detail:'配置群 Webhook 或应用机器人',
        variant:'bot',icon:'plus',attrs:'data-add-bot',select:add});
    }
    return row;
  }

  function endpointRows(src,input,offset,snap) {
    const inputs='网页 · 飞书文档 · GitHub 仓库 · 本地文件';
    const downstream=src && !input;
    const hzpj={title:downstream?'连接 HZPJ 项目':'添加 HZPJ 项目',detail:hzpjUsage(downstream?'downstream':input?'upstream':null),
      variant:'hzpj',icon:'hzpj',attrs:'data-drop-choice="hzpj"',
      select:page=>openHzpj(page,{taskId:src?.id,offset,direction:downstream?'downstream':'upstream'})};
    if (!src) return [
      {title:'新建 AI 根任务',detail:'选设备、模型与思考强度',icon:'spark',attrs:'data-drop-choice="root"',
        select:()=>openTaskModal('create-root',null,offset)},
      {title:'添加输入资料',detail:inputs,variant:'feishu',icon:'paperclip',attrs:'data-drop-choice="input"',
        select:()=>openResourceModal(null,false,offset)},
      botDropRow(null,offset,snap.botTargets || []),hzpj
    ];
    if (isLegacyCodex(src)) return [];
    const server=serverDropRow(src,input,resolveDeployTargets(snap));
    const docs={title:input?'添加上游输入资料':'连接飞书文档 / GitHub 仓库',detail:input?inputs:'设为下游输出目标',
      variant:'feishu',icon:'feishu',attrs:'data-drop-choice="resource"',select:()=>openResourceModal(src,input)};
    if (input) return [docs,server,hzpj,...(src.runtime==='direct' && inboxTask(src)?[{
      title:'发布到飞书',detail:'上游应用机器人 · 群内 @ 与追问',variant:'bot',icon:'botBadge',
      attrs:'data-drop-choice="feishu-inbox"',select:page=>publishFeishu(page,page.nodes.find(n=>n.id===src.id))
    }]:[])];
    return [
      {title:'新建下游 Agent',detail:'选模型与强度 · 待命或立即执行',icon:'spark',attrs:'data-drop-choice="agent"',
        select:()=>openTaskModal('create-child',src)},
      server,botDropRow(src,null,snap.botTargets || []),hzpj,
      ...(clientLocal(snap)?[{title:'连接 MindFlow 客户端',detail:'在本机定制界面与功能',icon:'flow',variant:'client',
        attrs:'data-drop-choice="client"',select:page=>clientUI.bind(page,src,offset)}]:[]),docs
    ];
  }

  function showEndpointMenu({clientX,clientY},src=null,input=false,offset) {
    const pageId=activePage()?.id;
    if (!pageId) return;
    const rows=endpointRows(src,input,offset,ui.snap);
    const origin=src?(input?'输入到':'从')+'「'+src.title+'」'+(input?'':'继续'):'';
    let anchor;
    dropCreate.classList.remove('keyboard-nav');
    // Keep the same panel and wire while browsing. Only a terminal action closes it.
    function paint(parent=null,focusIndex=0) {
      const current=parent?parent.items:rows;
      const header=parent?`<button type="button" role="menuitem" class="drop-back" data-drop-back>${ICONS.chevLeft}<span>返回 · ${esc(parent.title)}</span></button>`
        :origin?`<small>${esc(origin)}</small>`:'';
      dropCreate.setAttribute('aria-label',parent?.title || origin || '在画布上新建');
      dropCreate.innerHTML=header+current.map(dropRow).join('');
      dropCreate.hidden=false;
      dropCreate.scrollTop=0;
      const right=Math.min(innerWidth,byId('map-area').getBoundingClientRect().right);
      const w=dropCreate.offsetWidth,h=dropCreate.offsetHeight;
      anchor ??= {
        x:clientX+w+16<=right?clientX+8:clientX-w-8,
        y:clientY+h+16<=innerHeight?clientY+8:clientY-h-8
      };
      dropCreate.style.left=Math.max(8,Math.min(anchor.x,right-w-8))+'px';
      dropCreate.style.top=Math.max(8,Math.min(anchor.y,innerHeight-h-8))+'px';
      const buttons=[...dropCreate.querySelectorAll('button')];
      const rowFor=button=>current[buttons.indexOf(button)-(parent?1:0)];
      const back=()=>paint(null,rows.indexOf(parent));
      buttons[focusIndex].focus({preventScroll:true});
      dropCreate.onkeydown=e=>{
        if (e.key==='Tab') return closeDropCreate();
        dropCreate.classList.add('keyboard-nav');
        if (parent && ['ArrowLeft','Backspace'].includes(e.key)) {
          e.preventDefault();
          return back();
        }
        const row=rowFor(e.target);
        if (e.key==='ArrowRight' && row?.items) {
          e.preventDefault();
          return paint(row);
        }
        if (!['ArrowDown','ArrowUp'].includes(e.key)) return;
        e.preventDefault();
        buttons[(buttons.indexOf(e.target)+(e.key==='ArrowDown'?1:-1)+buttons.length)%buttons.length].focus();
      };
      dropCreate.onclick=dropCreate.oncontextmenu=e=>{
        const button=e.target.closest('button');
        if (!button) return;
        e.preventDefault();
        e.stopPropagation();
        if (e.detail) dropCreate.classList.remove('keyboard-nav');
        const edit=e.type==='contextmenu';
        const row=rowFor(button);
        if (edit && !row?.edit) return;
        if (button.hasAttribute('data-drop-back')) return back();
        if (!edit && row.items) return paint(row);
        const page=activePage();
        closeDropCreate();
        if (page?.id===pageId) void runUiTask(()=>edit?row.edit(page):row.select(page));
      };
    }
    paint();
  }

  function openDownstreamAt(src,target,point,input=false) {
    if (!src || !target?.closest('#map-area') || target.closest('.zoom-hud,.wf-node,button')) return;
    if (isLegacyCodex(src)) return showToast('旧节点仅可查看历史或移除');
    if (src.kind==='resource') return openTaskModal('create-from-resource',src);
    frozenLink={fromId:src.id,clientX:point.clientX,clientY:point.clientY};
    showEndpointMenu(point,src,input,endpointOffset(point));
    queueLinkPreview();
  }

  document.addEventListener('pointerdown',e=>{
    if (!dropCreate.contains(e.target)) closeDropCreate();
  },true);
  window.addEventListener('resize',closeDropCreate);
  function endpointOffset({clientX,clientY}) {
    const rect=byId('trees-root').getBoundingClientRect();
    return {x:(clientX-rect.left)/ui.zoom-138,y:(clientY-rect.top)/ui.zoom-48};
  }

  byId('stage').addEventListener('dblclick',e=>{
    if (ui.activeOverview || ui.linkingFromId || e.target.closest('.wf-node,.edge-above-label,.zoom-hud,.inspector-drawer,button')) return;
    showEndpointMenu(e,null,false,endpointOffset(e));
  });
