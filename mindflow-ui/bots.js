  function newTargetId(prefix) {
    return prefix+'_'+Array.from(crypto.getRandomValues(new Uint8Array(16)),v=>v.toString(16).padStart(2,'0')).join('');
  }

  const botById=id=>ui.snap?.botTargets?.find(b=>b.id===id);
  function botLabel(bot) {
    if (!bot) return '配置失效';
    if (bot.status==='failed') return '推送失败';
    if (!bot.notifyOnDone && !bot.notifyOnQuestion) return '已暂停';
    return bot.status==='ready'?'已就绪':'未测试';
  }

  function botChoices() {
    const bots=ui.snap.botTargets || [];
    return `<div class="mf-chips bot-choices">${bots.map(b=>`<button class="bot-chip" data-bot-id="${esc(b.id)}"
      title="${esc(b.name+' · '+botLabel(b)+' · 右键编辑')}">${ICONS.botBadge}<span>${esc(b.name)}</span></button>`).join('')}
      <button class="bot-chip add" data-add-bot>＋ ${bots.length?'配机器人':'配置飞书机器人（完成自动发消息）'}</button></div>`;
  }

  function botManager() {
    return `<section class="mf-section"><div class="deploy-line"><b>飞书通知机器人</b>
      <button class="mf-action-pill" data-action="add-bot">＋ 配机器人</button></div>
      ${(ui.snap.botTargets || []).map(b=>`<button class="deploy-line" data-action="edit-bot" data-bot-id="${esc(b.id)}">
        ${ICONS.botBadge}<span>${esc(b.name)}<small>${b.mode==='app'?'应用':'Webhook'} · ${esc(b.maskedToken)}</small></span>${botLabel(b)} ${ICONS.pencil}</button>`).join('')}</section>`;
  }

  async function placeBot(page,botId,taskId,offset) {
    const bot=botById(botId);
    if (!bot || page.id!==activePage()?.id) throw Error('目标已变更，请重新选择');
    const node=page.nodes.find(n=>n.botId===botId);
    if (node && taskId && page.nodes.find(n=>n.id===taskId)?.downstreamIds?.includes(node.id)) return showToast('已连接');
    await resourceMutation(page.id,'addResourceNode',{resourceType:'feishu-bot',botId,connectToTaskId:taskId,connectDirection:'downstream',offset});
    showToast(taskId?'已绑定飞书通知 · '+bot.name:'已添加机器人，连接任务后生效');
  }

  function botImpact(id) {
    const count=ui.snap.pages.reduce((sum,p)=>{
      const ids=p.nodes.filter(r=>r.botId===id).map(r=>r.id);
      return sum+p.nodes.filter(n=>n.downstreamIds?.some(r=>ids.includes(r))).length;
    },0);
    return '共享配置 · 影响 '+count+' 个任务';
  }

  function renderBotPreview(box,{card,sample}) {
    const body=esc(card.elements[0].text.content).replace(/\*\*([^*\n]+)\*\*/g,'<strong>$1</strong>');
    box.innerHTML=`<article><header>${esc(card.header.title.content)}</header><div>${body}</div>
      <footer>${esc(card.elements[1].elements[0].content)}</footer></article>
      <small>${sample?'示例内容 · ':''}本地沙箱预览 · 未向飞书群发送任何消息</small>`;
    box.hidden=false;
    box.scrollIntoView({block:'nearest'});
  }

  function editBot(bot=null,{page=activePage(),taskId,offset,hook='',nodeId}={}) {
    const id=bot?.id;
    const password=(key,label)=>`<label for="${key}">${label}</label><input id="${key}" type="password" autocomplete="new-password" spellcheck="false" placeholder="${id?'已保存的凭据留空沿用':'仅保存在当前服务端'}">`;
    openModal(`${formHead(id?'编辑飞书机器人':'配置飞书机器人','botBadge',id?botImpact(id):taskId?'保存后自动连接当前任务':'连接任务后自动通知')}
      <div class="mf-body">
        <section class="mf-section">
          <label for="bot-name">群或机器人名称</label><input id="bot-name" data-autofocus maxlength="40" value="${esc(bot?.name || '')}" placeholder="研发进度群">
          <label for="bot-mode">接入方式</label><select id="bot-mode" ${id?'disabled':''}><option value="webhook">群自定义机器人</option><option value="app">应用机器人</option></select>
          <div id="bot-hook-fields" class="bot-fields">${password('bot-hook','Webhook 地址或裸 Token')}
            <details><summary>加签设置${bot?.hasSignSecret?' · 已启用':''}</summary>
              ${password('bot-sign','加签密钥（可选）')}
              ${bot?.hasSignSecret?'<label><input type="checkbox" id="bot-clear"> 清除加签密钥</label>':''}
            </details></div>
          <div id="bot-app-fields" class="bot-fields"><label for="bot-app">App ID</label><input id="bot-app" value="${esc(bot?.appId || '')}">
            ${password('bot-secret','App Secret')}<label for="bot-chat">接收群 chat_id</label><input id="bot-chat" value="${esc(bot?.chatId || '')}"></div>
        </section>
        <section class="mf-section">
          <label for="bot-preset">群汇报预制规范</label>
          <textarea id="bot-preset" class="mf-textarea" rows="2" maxlength="400" placeholder="留空使用默认规范">${esc(botPreset(bot?.presetPrompt))}</textarea>
          <label><input type="checkbox" id="bot-done" ${bot?.notifyOnDone===false?'':'checked'}> 任务完成时自动推送摘要</label>
          <label><input type="checkbox" id="bot-question" ${bot?.notifyOnQuestion===false?'':'checked'}> 待确认时提醒我</label>
          <div class="bot-preview-actions"><button type="button" class="mf-action-pill" id="bot-preview">${ICONS.botBadge} 预览卡片（不发群）</button>
            <small>仅预览排版与内容清洗，规范在下一轮对话生效。</small></div>
          <div id="bot-card-preview" hidden></div>
          <small id="bot-feedback" aria-live="polite"></small>
        </section>
        ${nodeId?`<section class="mf-section" id="res-links" data-id="${esc(nodeId)}"></section>`:''}
      </div>
      <footer class="mf-foot">${id?'<button class="mf-danger-btn" id="bot-delete">删除机器人</button>':formCancel}
        <button class="icon-pill-btn" id="bot-test">发测试到真实群</button>
        <button class="icon-pill-btn primary" id="bot-save">${taskId?'保存并绑定':offset?'保存并放置':'保存'}</button></footer>`);
    if (nodeId) refreshResourceLinks(nodeId);
    const panel=byId('modal-panel'),mode=byId('bot-mode'),feedback=byId('bot-feedback');
    const save=byId('bot-save'),test=byId('bot-test'),remove=byId('bot-delete');
    const val=key=>byId('bot-'+key).value.trim();
    mode.value=bot?.mode || 'webhook';
    byId('bot-hook').value=hook;
    hook='';
    const secrets=[...panel.querySelectorAll('input[type="password"]')];
    modal.addEventListener('close',()=>secrets.forEach(el=>el.value=''),{once:true});
    const preview=byId('bot-preview'),box=byId('bot-card-preview');
    let revision=0,busy=false,verified=bot?.status==='ready';
    preview.onclick=()=>runUiTask(async()=>{
      if (busy) return;
      busy=true;
      refresh();
      try {
        const result=await callHub('mindflow.previewBotCard',{pageId:page.id,taskId,botId:id});
        if (box.isConnected) renderBotPreview(box,result);
      } finally {busy=false;if (save.isConnected) refresh();}
    });
    function refresh() {
      const app=mode.value==='app';
      byId('bot-hook-fields').hidden=app;
      byId('bot-app-fields').hidden=!app;
      const valid=val('name') && (app?val('app') && val('chat') && (id || val('secret')):id || val('hook'));
      preview.disabled=busy;
      test.disabled=save.disabled=busy || !valid;
      if (remove) remove.disabled=busy;
    }
    panel.querySelector('.mf-body').oninput=()=>{
      revision++;
      feedback.textContent=!byId('bot-done').checked && !byId('bot-question').checked?'已暂停，保留连线':'';
      refresh();
    };
    feedback.textContent=bot?.lastError || (bot?.lastSentAt?'最近发送 · '+new Date(bot.lastSentAt).toLocaleString():'');
    refresh();
    async function submit(testing) {
      if (busy) return;
      if (testing && verified && !await askAction('向真实飞书群发送测试？','该机器人已就绪，测试消息会发给群内所有成员。仅看样式请点「预览卡片（不发群）」。','仍要发送',true)) return;
      if (!save.isConnected) return;
      const current=revision;
      const data={botId:id,name:val('name'),presetPrompt:val('preset'),mode:mode.value,notifyOnDone:byId('bot-done').checked,notifyOnQuestion:byId('bot-question').checked,
        ...(mode.value==='app'?{appId:val('app'),appSecret:val('secret'),chatId:val('chat')}:
          {webhookUrl:val('hook'),signSecret:val('sign'),clearSignSecret:byId('bot-clear')?.checked})};
      busy=true;
      refresh();
      feedback.textContent=testing?'发送中…':'保存中…';
      try {
        if (testing) {
          await callHub('mindflow.testBotTarget',data);
          verified=true;
          if (revision===current) feedback.textContent='测试成功，请在目标群查收';
        } else {
          const botId=id || newTargetId('bot');
          const placeOnCanvas=Boolean(taskId || offset);
          const updated=await resourceMutation(page.id,'upsertBotTarget',{
            ...data,createId:botId,connectToTaskId:taskId,offset,placeOnCanvas
          });
          if (placeOnCanvas) {
            const sink=updated?.nodes.find(n=>n.botId===botId);
            if (!sink || (taskId && !updated.nodes.find(n=>n.id===taskId)?.downstreamIds?.includes(sink.id))) {
              throw Error('机器人已保存，但未连接。请更新远端 Hub 后从任务端点选择已保存的机器人。');
            }
          }
          if (save.isConnected) closeModal();
          showToast((taskId?'已绑定飞书通知 · ':offset?'已放置飞书机器人 · ':'已保存飞书机器人 · ')+data.name);
        }
      } catch (err) {
        if (!save.isConnected) throw err;
        if (current===revision) feedback.textContent=err.message;
      } finally {busy=false;if (save.isConnected) refresh();}
    }
    save.onclick=()=>runUiTask(()=>submit(false));
    test.onclick=()=>runUiTask(()=>submit(true));
    if (remove) remove.onclick=()=>runUiTask(async()=>{
      if (!await askAction('删除共享机器人？',botImpact(id)+'，将移除所有画布上的对应机器人和通知连接。','删除',true)) return;
      await resourceMutation(page.id,'removeBotTarget',{botId:id});
      closeModal();
    });
  }
