  const changingHosts=new Set();
  const browserMarker='【后台浏览器 · 仅本轮】';
  const browserRule='仅使用 mindflow_browser Playwright MCP 的独立无头浏览器，不接管现有窗口。工具不可用时停止，禁止回退到 Orca 电脑操控。未登录时停止并提示我。如已成功打开浏览器，任务结束时调用 browser_close 释放配置。';

  function emptyBrowserDraft(value) {
    const text=value.trim();
    return text.includes(browserMarker) &&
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
    if (!text?.includes(browserMarker)) return '';
    if (emptyBrowserDraft(text)) return '请填写本轮浏览器任务';
    if (!browserTarget(page,node)) return '后台浏览器仅适用于本机托管的 Codex，草稿已保留';
    return '';
  }

  function browserDraftButton(page,node) {
    const target=browserTarget(page,node);
    return target ? `<button type="button" class="tactile-pill" data-action="background-browser"
      data-target="${esc(target)}" title="仅将独立无头浏览器说明加入本轮草稿，不会发送">后台浏览器</button>` : '';
  }

  function insertBrowserDraft(button) {
    const page=activePage(), node=page?.nodes.find(n=>n.id===ui.inspectorNodeId);
    const target=browserTarget(page,node);
    if (!ui.inspectorOpen || !target || target!==button.dataset.target || composer.dataset.key!==draftKey(node.id,'chat')) {
      return showToast('当前任务或设备已变化，请重新选择');
    }
    if (!composer.value.includes(browserMarker)) {
      composer.setRangeText(browserMarker+'\n'+browserRule+'\n',0,0,'end');
      composer.oninput();
    }
    composer.focus();
  }
