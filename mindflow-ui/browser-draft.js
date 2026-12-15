  const changingHosts=new Set();
  const browserMarker='【后台浏览器 · 仅本轮】';
  const browserRule='仅使用 mindflow_browser Playwright MCP 的独立无头浏览器，不接管现有窗口。工具不可用时停止，禁止回退到 Orca 电脑操控。未登录时停止并提示我。如已成功打开浏览器，任务结束时调用 browser_close 释放配置。';

  function hasBrowserRule(text) {
    return text?.includes(browserMarker) || text?.includes(browserRule);
  }

  function emptyBrowserDraft(value) {
    const text=value.trim();
    return hasBrowserRule(text) &&
      !text.replace(browserMarker,'').replace(browserRule,'').replace(/^\s*>.*$/gm,'').trim();
  }

  function browserTarget(page,node) {
    const snap=ui.snap;
    if (!page || node?.agent!=='codex' || changingHosts.has(node.id) || isLegacyCodex(node) || node.planId || ui.hubDisconnected ||
        snap?.remoteUnavailable || !['local','remote-bridged'].includes(snap?.hubMode) ||
        (!isOrcaFrame && !clientLocal(snap))) return '';
    const bridged=snap.hubMode==='remote-bridged';
    const local=bridged ? snap.hubConfig?.workerId : 'local';
    const host=relayTargetHost(node) || page.projectHost || 'auto';
    const owner=node.sessionHost || node.launchedHost;
    if (host==='auto' && findHostMeta(host).id!==local) return '';
    if (!local || (bridged && !snap.hubConfig?.enabled) ||
        !(host===local || (!bridged && host==='auto')) ||
        (node.orcaSessionId && owner && owner!==local) ||
        !snap.catalog?.hosts?.some(h=>h.id===local && h.online)) return '';
    return JSON.stringify([page.id,node.id,node.orcaSessionId,local]);
  }

  function browserDraftIssue(page,node,text) {
    if (!hasBrowserRule(text)) return '';
    if (!text.includes(browserMarker)) return '浏览器说明不完整，请取消本轮后重新选择';
    if (emptyBrowserDraft(text)) return '请填写本轮浏览器任务';
    if (!browserTarget(page,node) || isOrcaFrame) return '后台浏览器仅适用于本机 Dashboard 的托管 Codex，草稿已保留';
    if (browserService.state!=='ready') return '请先完成浏览器准备并关闭登录窗口';
    return '';
  }

  function browserDraftButton(page,node) {
    const target=browserTarget(page,node);
    if (!target) return '';
    if (isOrcaFrame) return `<button type="button" class="tactile-pill" data-action="open-external-url"
      data-url="http://127.0.0.1:18960/" title="请在本机 Dashboard 使用后台浏览器">本机 Dashboard ↗</button>`;
    return `<button type="button" class="tactile-pill" data-action="background-browser"
      data-target="${esc(target)}" title="按需下载 Chromium 并注册 MCP，添加本轮说明，不会发送">后台浏览器</button>`;
  }

  // The local profile is shared. Only an explicit button click can start login.
  const browserService={state:'idle',message:'',registeredNow:false,busy:false,timer:null};
  const browserStates={idle:'尚未准备',preparing:'正在准备',ready:'已就绪',opening:'正在打开登录窗口',login:'等待关窗',error:'准备失败'};
  const browserPrefix=browserMarker+'\n'+browserRule+'\n';
  const skippedBrowserTurns=new Set();

  function browserContext() {
    const page=activePage(), node=page?.nodes.find(n=>n.id===ui.inspectorNodeId);
    if (!ui.inspectorOpen || !node || composer.dataset.key!==draftKey(node.id,'chat')) return null;
    const target=browserTarget(page,node);
    const key=JSON.stringify(['mf-browser-v1',composer.dataset.key,ui.snap.hubConfig?.workerId || 'local']);
    return {target,key,node,page};
  }

  function rememberBrowser(key) {
    try { return localStorage.getItem(key)==='1'; } catch { return false; }
  }

  async function browserRequest(op) {
    const service=browserService;
    if (!clientLocal(ui.snap) || ui.hubDisconnected || service.busy) return false;
    if (op==='login' && service.state!=='ready') return false;
    if (op==='ensure' && ['preparing','opening','login'].includes(service.state)) return false;
    clearTimeout(service.timer);
    service.timer=null;
    service.busy=true;
    if (op!=='status') {
      service.state=op==='login'?'opening':'preparing';
      service.message='';
      renderBrowserTools();
      updateSendAvailability();
    }
    try {
      const result=await requestHub('mindflow.browser',{op});
      if (!Object.hasOwn(browserStates,result?.state)) throw Error('无法读取浏览器状态');
      if (result.state==='idle') throw Error('服务已重启，请重新准备');
      service.state=result.state;
      service.message=result.message || '';
      service.registeredNow ||= result.registeredNow===true;
    } catch (err) {
      service.state='error';
      service.message=err.message || '请检查本机服务后重试';
    } finally {
      service.busy=false;
    }
    if (['preparing','opening','login'].includes(service.state)) {
      service.timer=setTimeout(()=>{service.timer=null;void browserRequest('status');},1200);
    }
    renderBrowserTools();
    updateSendAvailability();
    return service.state==='ready';
  }

  let browserDraftRevision=0;
  function browserInputChanged() {
    const ctx=browserContext();
    browserDraftRevision++;
    if (ctx && !hasBrowserRule(composer.value) && rememberBrowser(ctx.key)) skippedBrowserTurns.add(ctx.key);
    renderBrowserTools();
  }

  function addBrowserPrefix() {
    if (hasBrowserRule(composer.value)) return;
    composer.setRangeText(browserPrefix,0,0,'end');
    composer.oninput();
  }

  function insertBrowserDraft(button) {
    const ctx=browserContext();
    if (!ctx?.target || isOrcaFrame || ctx.target!==button.dataset.target) {
      return showToast('当前任务或设备已变化，请重新选择');
    }
    skippedBrowserTurns.delete(ctx.key);
    addBrowserPrefix();
    composer.focus();
    return browserRequest('ensure');
  }

  function syncBrowserDraft(page,node,nextTurn=false) {
    const ctx=browserContext();
    if (!ctx || ctx.page.id!==page.id || ctx.node.id!==node.id) return;
    if (nextTurn) skippedBrowserTurns.delete(ctx.key);
    if (ctx.target && !isOrcaFrame) {
      if (!skippedBrowserTurns.has(ctx.key) && rememberBrowser(ctx.key)) addBrowserPrefix();
      if (composer.value.includes(browserMarker) && !browserService.timer && !browserService.busy) {
        if (browserService.state==='idle') void browserRequest('ensure');
        else if (['login','opening','preparing'].includes(browserService.state)) void browserRequest('status');
      }
    }
    renderBrowserTools();
  }

  // Recheck the shared profile at send time. A different tab can start login.
  async function confirmBrowserDraft(page,node,input) {
    const target=browserTarget(page,node), before=input.value, revision=browserDraftRevision;
    const media=pendingImages(input.dataset.images).slice();
    if (!target || !await browserRequest('status')) return false;
    const current=pendingImages(input.dataset.images);
    if (current.length!==media.length || current.some((item,i)=>item!==media[i])) return false;
    const ctx=browserContext();
    return ctx?.target===target && revision===browserDraftRevision && before===input.value &&
      !browserDraftIssue(ctx.page,ctx.node,before);
  }

  function renderBrowserTools() {
    const panel=byId('browser-tools');
    if (!panel) return;
    const ctx=browserContext(), service=browserService;
    const marked=hasBrowserRule(composer.value);
    const local=ctx?.target && !isOrcaFrame;
    const remember=local && rememberBrowser(ctx.key);
    panel.hidden=!ctx || (!marked && !remember);
    if (panel.hidden) return;
    const state=!local?'away':!marked?'paused':service.state;
    const label=state==='away'?'请切回本机托管 Codex':state==='paused'?'本轮已取消':browserStates[state];
    const pending=['preparing','opening','login'].includes(state);
    const hint=state==='ready'?'':state==='login'?'请在独立空白窗口自行输入网址并登录。关窗后自动恢复。':
      state==='away'?'可取消本轮后继续普通聊天。':state==='paused'?'下轮将自动添加说明。':service.message;
    const html=`<div role="status"><strong>${pending?ICONS.spinner:''}后台浏览器 · ${label}</strong>
      ${hint?`<span>${esc(hint)}</span>`:''}</div>
      ${local && marked && service.registeredNow?'<small>首次注册完成，已有会话可能需要新开才能使用。</small>':''}
      <div class="browser-actions">
        ${local?`<label><input type="checkbox" ${remember?'checked':''}>此任务默认使用</label>`:''}
        ${state==='ready'?'<button type="button" data-browser="login">打开登录窗口</button>':''}
        ${['idle','error'].includes(state)?'<button type="button" data-browser="ensure">重试准备</button>':''}
        ${marked?'<button type="button" data-browser="cancel">取消本轮</button>':''}
      </div>`;
    if (panel.dataset.key===ctx.key && panel.dataset.target===ctx.target && panel.dataset.html===html) return;
    panel.dataset.target=ctx.target;
    panel.dataset.key=ctx.key;
    panel.dataset.html=html;
    panel.innerHTML=html;
    panel.onchange=ev=>{
      if (!local || browserContext()?.target!==ctx.target) return;
      try {
        if (ev.target.checked) localStorage.setItem(ctx.key,'1');
        else localStorage.removeItem(ctx.key);
      } catch {
        ev.target.checked=remember;
        showToast('浏览器无法保存偏好，仅本轮生效');
      }
      renderBrowserTools();
    };
    panel.onclick=ev=>{
      const op=ev.target.closest('button')?.dataset.browser;
      const current=browserContext();
      if (!op || current?.key!==ctx.key) return;
      if (op==='cancel') {
        skippedBrowserTurns.add(ctx.key);
        composer.value=composer.value.includes(browserPrefix)
          ? composer.value.replace(browserPrefix,'')
          : composer.value.replace(browserMarker,'').replace(browserRule,'');
        composer.oninput();
        composer.focus();
      } else if (local && current.target===ctx.target && ['ensure','login'].includes(op)) {
        void browserRequest(op);
      }
    };
  }
