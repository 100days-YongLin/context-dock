  /* ================= 极简几何矢量图标库 (零卡通 Emoji) ================= */
  /*! GitHub mark from https://github.com/primer/octicons/blob/main/icons/mark-github-24.svg
MIT License

Copyright (c) 2026 GitHub Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
  */
  const ICONS = {
    shield:'<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" aria-hidden="true"><path d="M12 3 4 6v6c0 4 4 7 8 9 4-2 8-5 8-9V6Z"/><path d="m8.5 12 2.5 2.5 4.5-5"/></svg>',
    gauge:'<svg class="ico" width="13.5" height="13.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M3 18a10 10 0 1 1 18 0H3Zm9-5 5-5M6 12h1m5-7v1m5 6h1"/><circle cx="12" cy="13" r="1"/></svg>',
    github: '<svg xmlns="http://www.w3.org/2000/svg" class="ico" fill="currentColor" aria-hidden="true" viewBox="0 0 24 24"><path d="M10.226 17.284c-2.965-.36-5.054-2.493-5.054-5.256 0-1.123.404-2.336 1.078-3.144-.292-.741-.247-2.314.09-2.965.898-.112 2.111.36 2.83 1.01.853-.269 1.752-.404 2.853-.404 1.1 0 1.999.135 2.807.382.696-.629 1.932-1.1 2.83-.988.315.606.36 2.179.067 2.942.72.854 1.101 2 1.101 3.167 0 2.763-2.089 4.852-5.098 5.234.763.494 1.28 1.572 1.28 2.807v2.336c0 .674.561 1.056 1.235.786 4.066-1.55 7.255-5.615 7.255-10.646C23.5 6.188 18.334 1 11.978 1 5.62 1 .5 6.188.5 12.545c0 4.986 3.167 9.12 7.435 10.669.606.225 1.19-.18 1.19-.786V20.63a2.9 2.9 0 0 1-1.078.224c-1.483 0-2.359-.808-2.987-2.313-.247-.607-.517-.966-1.034-1.033-.27-.023-.359-.135-.359-.27 0-.27.45-.471.898-.471.652 0 1.213.404 1.797 1.235.45.651.921.943 1.483.943.561 0 .92-.202 1.437-.719.382-.381.674-.718.944-.943"/></svg>',
    feishu: '<svg class="ico" aria-hidden="true" viewBox="0 0 48 48"><path fill="#00d6b9" d="M10 7.5h19.4c3.1 2.8 5 6.7 6.4 11.5L26 26C23 19.8 17 13.1 10 7.5Z"/><path fill="#3370ff" d="M4 16.5c9.5 8.9 21.7 16.2 33.8 15.2C29 41 14.4 43.1 4 35.6Z"/><path fill="#1648a8" d="M20.2 28.4c8.1-5.2 12.2-14.8 26-10.5-4.5 3.8-4 9.7-8.4 13.8-5.8 1-12.1-.4-17.6-3.3Z"/></svg>',
    laptop: '<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><rect x="4" y="4" width="16" height="13" rx="2"/><path d="M2 18h20l-2 2H4z"/></svg>',
    mini: '<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><rect x="2" y="4" width="20" height="16" rx="4"/><path d="M2 13h20m-6 3.5h2"/></svg>',
    image:'<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="3"/><circle cx="9" cy="10" r="1.6"/><path d="m4 18 5-4 3 2 5-6 4 5"/></svg>',
    pencil: '<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 5l4 4M4 20l4.7-1 12-12a2.8 2.8 0 0 0-4-4l-12 12L4 20z"/></svg>',
    flow: '<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="12" r="2.5"/><circle cx="18" cy="7" r="2.5"/><circle cx="18" cy="17" r="2.5"/><path d="M8.5 11.2C12 10 13 7.5 15.5 7.2M8.5 12.8C12 14 13 16.5 15.5 16.8"/></svg>',
    spark: '<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l2.2 6.8L21 12l-6.8 2.2L12 21l-2.2-6.8L3 12l6.8-2.2L12 3z"/></svg>',
    bolt: '<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="M13 2L4 14h7l-1 8 9-12h-7l1-8z"/></svg>',
    hzpj: '<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="5"/><path d="m6.5 9 1.4 1.4L10.5 7.5M13.5 9H17M6.5 15l1.4 1.4 2.6-2.9M13.5 15H17"/></svg>',
    serverBadge: '<svg viewBox="0 0 24 24" class="ico" xmlns="http://www.w3.org/2000/svg" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">  <path d="M4.5 3h15A2.5 2.5 0 0 1 22 5.5v2A2.5 2.5 0 0 1 19.5 10h-15A2.5 2.5 0 0 1 2 7.5v-2A2.5 2.5 0 0 1 4.5 3Z M4.5 14h15a2.5 2.5 0 0 1 2.5 2.5v2a2.5 2.5 0 0 1-2.5 2.5h-15A2.5 2.5 0 0 1 2 18.5v-2A2.5 2.5 0 0 1 4.5 14Z"/>  <path d="M13 6.5h5M13 17.5h5"/>  <path d="M6.2 6.5h.1M6.2 17.5h.1" stroke-width="2.5"/></svg>',
    serverMark: '<svg viewBox="0 0 24 24" class="ico" xmlns="http://www.w3.org/2000/svg" fill="none" stroke="currentColor" stroke-width="1.15" stroke-linejoin="round" stroke-linecap="round" aria-hidden="true">  <path d="M4 2.75h16a2 2 0 0 1 2 2v3.5a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-3.5a2 2 0 0 1 2-2Z M4 13.75h16a2 2 0 0 1 2 2v3.5a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-3.5a2 2 0 0 1 2-2Z"/>  <path d="M5 10.25v3.5M19 10.25v3.5M5 21.25v1M19 21.25v1"/>  <path stroke-width=".85" d="M12.5 5.25v2.5M14.75 5.25v2.5M17 5.25v2.5M19.25 5.25v2.5M12.5 16.25v2.5M14.75 16.25v2.5M17 16.25v2.5M19.25 16.25v2.5"/>  <path stroke-width="1.65" d="M5.2 6.5h.02M8.1 6.5h.02M5.2 17.5h.02M8.1 17.5h.02"/></svg>',
    botBadge: '<svg viewBox="0 0 24 24" class="ico" xmlns="http://www.w3.org/2000/svg" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">  <path d="M12 6V3.5M7 6h10a4 4 0 0 1 4 4v4.5a4 4 0 0 1-4 4h-5L7 22v-3.5a4 4 0 0 1-4-4V10a4 4 0 0 1 4-4Z"/>  <circle cx="12" cy="2.6" r="1.6" fill="currentColor" stroke="none"/>  <path d="M8.6 11v2.6M15.4 11v2.6" stroke-width="2.65"/></svg>',
    botMark: '<svg viewBox="0 0 24 24" class="ico" xmlns="http://www.w3.org/2000/svg" fill="none" stroke="currentColor" stroke-width="1.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">  <path d="M12 6V3.8M7.2 6h9.6A4.2 4.2 0 0 1 21 10.2v4.1a4.2 4.2 0 0 1-4.2 4.2H12L7 22v-3.5a4.2 4.2 0 0 1-4-4.2v-4.1A4.2 4.2 0 0 1 7.2 6Z"/>  <circle cx="12" cy="2.65" r="1.2"/>  <path stroke-width=".75" d="M8.7 9h6.6a3.2 3.2 0 0 1 0 6.4H8.7a3.2 3.2 0 0 1 0-6.4ZM3 10.6H2a1 1 0 0 0-1 1v1.8a1 1 0 0 0 1 1h1m18-3.8h1a1 1 0 0 1 1 1v1.8a1 1 0 0 1-1 1h-1M9 1.3a3 3 0 0 0 0 2.8M15 1.3a3 3 0 0 1 0 2.8"/>  <path d="M9 11.35v1.7m6-1.7v1.7" stroke-width="1.65"/></svg>',
    server: '<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="6" rx="2"/><rect x="3" y="14" width="18" height="6" rx="2"/><line x1="7" y1="7" x2="7.01" y2="7"/><line x1="7" y1="17" x2="7.01" y2="17"/></svg>',
    wiki: '<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/></svg>',
    globe: '<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><line x1="3.6" y1="9" x2="20.4" y2="9"/><line x1="3.6" y1="15" x2="20.4" y2="15"/><path d="M12 3a14.5 14.5 0 0 0 0 18 14.5 14.5 0 0 0 0-18z"/></svg>',
    file: '<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>',
    branch: '<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><line x1="6" y1="3" x2="6" y2="15"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M18 9a9 9 0 0 1-9 9"/></svg>',
    play: '<svg class="ico" viewBox="0 0 24 24" fill="currentColor" stroke="none"><path d="M7 5.5v13l11-6.5-11-6.5z"/></svg>',
    arrowUp: '<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="19" x2="12" y2="5"/><polyline points="5 12 12 5 19 12"/></svg>',
    relay: '<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="17 1 21 5 17 9"/><path d="M3 11V9a4 4 0 0 1 4-4h14"/><polyline points="7 23 3 19 7 15"/><path d="M21 13v2a4 4 0 0 1-4 4H3"/></svg>',
    stop: '<svg class="ico" viewBox="0 0 24 24" fill="currentColor" stroke="none" aria-hidden="true"><rect x="6.5" y="6.5" width="11" height="11" rx="2.4"/></svg>',
    spinner: '<svg class="ico spin" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M12 3a9 9 0 1 0 9 9"/></svg>',
    plus: '<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>',
    close: '<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>',
    chevDown: '<svg class="ico chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>',
    check: '<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>',
    sun: '<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/></svg>',
    moon: '<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>',
    external: '<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>',
    chat: '<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>',
    copy: '<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>',
    stack: '<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><line x1="8" y1="6" x2="21" y2="6"/><line x1="8" y1="12" x2="21" y2="12"/><line x1="8" y1="18" x2="21" y2="18"/><line x1="3" y1="6" x2="3.01" y2="6"/><line x1="3" y1="12" x2="3.01" y2="12"/><line x1="3" y1="18" x2="3.01" y2="18"/></svg>',
    paperclip: '<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48"/></svg>',
    bell: '<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg>',
    tool: '<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/></svg>',
    zoomIn: '<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.35" y2="16.35"/><line x1="11" y1="8" x2="11" y2="14"/><line x1="8" y1="11" x2="14" y2="11"/></svg>',
    zoomOut: '<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.35" y2="16.35"/><line x1="8" y1="11" x2="14" y2="11"/></svg>',
    download: '<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>',
    chevLeft: '<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="15 18 9 12 15 6"/></svg>',
    chevRight: '<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="9 18 15 12 9 6"/></svg>'
  };
  ICONS.web = ICONS.globe;

  /* ================= 通信桥：兼容 Orca 内嵌沙箱 Frame 与独立 Web / 手机端 ================= */
  const isOrcaFrame = typeof window !== 'undefined' && Boolean(window.orca && window.orca.plugin);
  if (isOrcaFrame && window.orca.document) {
    window.orca.document.onDidChange(() => {});
  }

  async function callHub(name, input = {}) {
    // A quick send or a model change must observe an earlier rename/creation.
    const targetId=input.nodeId || input.connectToTaskId;
    if (targetId && input.op!=='addNode') {
      const pending=pendingNodeEdits.get(targetId)?.tail || pendingNodeCreates.get(targetId)?.promise;
      if (pending) await pending;
    }
    if (name==='mindflow.runNode' && hasBrowserRule(input.promptOverride)) {
      const page=ui.snap.pages.find(p=>p.id===input.pageId);
      const issue=browserDraftIssue(page,page?.nodes.find(n=>n.id===targetId),input.promptOverride);
      if (issue) throw Error(issue);
    }
    return requestHub(name,input);
  }

  async function requestHub(name,input) {
    if (ui.snap?.nativeOnly) {
      const run=name==='mindflow.runNode', queue=name==='mindflow.queue' && ['enqueue','resume','sendNow'].includes(input.op);
      if (name==='mindflow.focusNative' || input?.runtime==='orca' || input?.syncOrca)
        throw Error('原会话已保留，当前 Hub 仅支持原生执行');
      if (name==='mindflow.plan' && (input.implementRuntime==='orca' ||
          input.plan?.steps?.some(s=>s.kind!=='human' && s.runtime!=='direct')))
        throw Error('请先为原计划选择直连执行机和模型，未提交旧步骤');
      if (run || queue) {
        const node=ui.snap.pages.find(p=>p.id===input.pageId)?.nodes.find(n=>n.id===input.nodeId);
        // A reviewed hold is bound to the original SID. Never allow a plain resume
        // (which can drain the queue) or a message through the historical path.
        const review=queue && input.op==='resume' && input.reviewed===true && node?.sessionBlocked &&
          node.orcaSessionId===input.expectedSessionId && historicalQueue(node) && !historyReviewIssue(node) &&
          input.expectedQueueRevision===(node.queueRevision ?? 0) &&
          Object.keys(input).every(k=>['op','pageId','nodeId','expectedSessionId','expectedQueueRevision','reviewed'].includes(k));
        if (queue && input.op==='resume' && node && historicalQueue(node) && !review)
          throw Error('历史暂停或会话已变化，请刷新核对。原队列不能直接恢复派发。');
        if (!node || changingHosts.has(node.id) || node.executionUnconfirmed ||
            uncheckedSelections.has(selectionKey(input.pageId,node)) ||
            (!review && (nativePending(node) ? queue || input.expectedSessionId!==node.orcaSessionId ||
              nativeSwitchIssue(node) || input.steer || input.answerQuestion || !input.promptOverride?.trim() ||
              /^\s*(?:\/|【后台浏览器)/.test(input.promptOverride) || input.files?.length : !isDirectTask(node))))
          throw Error('请先核对原会话、执行设备和队列，消息未发送');
        if (run) input={...input,runtime:'direct'};
      }
    }
    const client=name==='mindflow.client', browser=name==='mindflow.browser', mobile=name==='mindflow.mobile';
    const access=name==='mindflow.getAccessMode' || name==='mindflow.setAccessMode';
    const directLogin=name==='mindflow.loginDirect';
    const desktopThread=name==='mindflow.openCodexThread';
    if (desktopThread && (!canOpenDirectLogin(input?.sessionHost) || ui.snap?.remoteUnavailable || isOrcaFrame))
      throw Error('请在已连接的本机 Dashboard 打开对话');
    if (directLogin) {
      if (input?.agent!=='antigravity' || !canOpenDirectLogin(input.host) || Object.keys(input).length!==2)
        throw Error('请在目标设备运行 agy login');
      input={agent:'antigravity',host:input.host};
    }
    const localHistory=name==='mindflow.readLocalChat';
    if (localHistory && (!clientLocal(ui.snap) || window.top!==window.self ||
        input?.sessionHost!==ui.snap.hubConfig?.workerId)) throw Error('仅限本机查看记录');
    const localQuota=name==='mindflow.getLocalQuota';
    if (localQuota && !canOpenDirectLogin(input?.host)) throw Error('请在本机查询额度');
    const execution=localQuota || name==='mindflow.getQuota' || name==='mindflow.executionCatalog' || name==='mindflow.configureExecution';
    if (access) {
      if (!accessDashboard()) throw Error('仅限本机 Dashboard 管理直连权限');
      const write=name==='mindflow.setAccessMode';
      if (!input || typeof input!=='object' || Array.isArray(input) || Object.keys(input).length!==(write?2:0) ||
          (write && (!Object.hasOwn(input,'mode') || !Object.hasOwn(input,'confirmed') ||
            !['default','full'].includes(input.mode) || input.confirmed!==true))) throw Error('无效的直连权限请求');
      input=write?{mode:input.mode,confirmed:true}:{};
    }
    if (browser) {
      if (!clientLocal(ui.snap)) throw Error('请在本机 Dashboard 操作');
      if (!['ensure','ensureDirect','status','login'].includes(input?.op) || Object.keys(input).length!==1) throw Error('无效的浏览器操作');
      input={op:input.op};
    }
    if ((client || mobile) && !clientLocal(ui.snap)) throw Error('请在本机 Dashboard 操作');
    if ((ui.hubDisconnected || ui.snap?.remoteUnavailable) && ['feishu.addUrl','mindflow.executionCatalog','mindflow.configureExecution','mindflow.previewBotCard','mindflow.testBotTarget','mindflow.createCanvasFileNode','mindflow.inspectFeishuResource','mindflow.plan','mindflow.stopNode','mindflow.runNode','mindflow.queue','mindflow.spawnSubagent','mindflow.mutate','mindflow.readChat','mindflow.readTaskFile','mindflow.readImage','mindflow.focusNative'].includes(name)) {
      throw new Error('Hub 连接中断。当前为本地只读预览，恢复后可继续操作');
    }
    let engineKey,selection;
    if (execution && !localQuota && input?.agent!==undefined && ui.snap?.hubMode==='remote-bridged') {
      const {agent,...wire}=input;
      if (ui.snap.nativeOnly!==true || !accessDashboard() || input.includeChildren!==false ||
          !['codex','antigravity'].includes(agent) || Object.hasOwn(input,'accessLimit'))
        throw Error('仅可在本机 Dashboard 为当前原生任务切换引擎');
      // Older Dashboard bridges accept neither agent nor model on catalog reads.
      // Preview the source device only. The Hub revalidates everything on save.
      if (name==='mindflow.executionCatalog') {
        const page=ui.snap.pages.find(p=>p.id===input.pageId);
        const node=page?.nodes.find(n=>n.id===input.nodeId);
        if (!node || node.orcaSessionId!==input.expectedSessionId) throw Error('原会话已变化，请刷新核对');
        const host=findHostMeta(relayTargetHost(node));
        const issue=engineSwitchIssue(page,node,host,agent);
        if (issue) throw Error(issue);
        return {workers:[{workerId:host.id,online:host.online,ready:true,models:host.directModels[agent]}]};
      }
      if (typeof wire.model!=='string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:+/-]{0,159}$/.test(wire.model) || wire.model.includes('::'))
        throw Error('无效的直连模型');
      selection={agent,model:wire.model};
      engineKey=agent+'::'+wire.model;
      input={...wire,model:engineKey};
    }
    const dispatch=name==='mindflow.runNode' || name==='mindflow.queue';
    // Both native pickers wait up to 120 seconds. Allow the bridge time to return cancellation.
    const nativePicker=name==='vault.pickFiles' || name==='vault.pickFolder';
    // The local Dashboard waits up to 55 seconds for the macOS permission dialog.
    const timeoutMs=localHistory ? 5000 : localQuota ? 20000 : name==='mindflow.setAccessMode' ? 65000 : directLogin ? 35000 : dispatch ? dispatchTimeout : nativePicker ? 125000 :
      isOrcaFrame ? 45000 : client ? clientTimeout(input.op) : name==='mindflow.getSnapshot' && (!ui.snap || input?.forceCatalog) ? 45000 :
      ['mindflow.getQuota','mindflow.testBotTarget','mindflow.createCanvasFileNode','mindflow.inspectFeishuResource',
        'mindflow.stopNode','mindflow.spawnSubagent','feishu.addUrl'].includes(name) ? 35000 : 16000;
    function checked(output) {
      if (engineKey) {
        const ack=output?.effective;
        if (ack?.model!==engineKey || ack.workerId!==input.workerId ||
            (ack.agent!==undefined && ack.agent!==selection.agent) || ack.effort!==(input.effort ?? ''))
          throw Error('引擎切换未确认，请刷新核对。草稿已保留');
        return {...output,effective:{...ack,...selection}};
      }
      if (access && (!['default','full'].includes(output?.mode) || (input.mode && input.mode!==output.mode)))
        throw Error('无法确认本机直连权限，请刷新核查');
      if (dispatch && !Array.isArray((name==='mindflow.queue'?output?.snapshot:output)?.pages))
        throw Error('Hub 回执异常，发送结果未确认');
      return output;
    }
    if (isOrcaFrame) return checked(await window.orca.plugin.request('hub.action',{name,input},{timeoutMs}));
    const resp = await fetch('/api/request', {
      redirect: localHistory || desktopThread || directLogin || access || execution || dispatch || browser || client || mobile || name==='mindflow.hzpjOverview'?'error':'follow',
      ...((localHistory || desktopThread || directLogin || mobile || access || execution) && {mode:'same-origin',cache:'no-store'}),
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
      body: JSON.stringify({ name, input })
    });
    const data = await resp.json().catch(()=>null);
    if (dispatch && !(data?.ok===false && data.error) && (!resp.ok || data?.ok!==true)) {
      if ([400,401,403,404,405,413,415,422,429].includes(resp.status)) {
        const reason=resp.status===413?'附件过大':resp.status===429?'请求过于频繁，请稍后再试':
          [401,403].includes(resp.status)?'请检查访问权限':'请求被拒绝';
        throw Error(reason+'（HTTP '+resp.status+'），消息未发送');
      }
      throw Error('Hub 回执异常（HTTP '+resp.status+'），发送结果未确认');
    }
    if (access && data?.ok!==true && data?.ok!==false) throw Error('无法确认本机直连权限，请重新读取');
    if (!data) throw Error(`HTTP ${resp.status}`);
    if (!resp.ok || !data.ok) throw new Error(data.error || `请求失败 (HTTP ${resp.status})`);
    if (engineKey && data.ok!==true) throw Error('引擎切换未确认，请刷新核对。草稿已保留');
    return checked(data.output);
  }

  /* ================= 全局状态 ================= */
  const mobileMedia = window.matchMedia('(max-width: 768px)');
  const ui = {
    snap: null,
    theme: document.documentElement.getAttribute('data-theme') || 'dark',
    activeOverview:false,overviewPinnedPageIds:[],
    listView: false,
    panX: 0,
    panY: 0,
    zoom: 1,
    inspectorOpen: false,
    insMetaOpen: false,
    inspectorNodeId: '',
    chatReqSeq: 0,
    menuOpen: false,
    menuKey: '',
    notifOpen: false,
    expandedNotifGroups: new Set(),
    linkingFromId: '',
    linkPreview: null,
    initialNavRestored: false,
    persistedNav: null,
    stoppingNodes: new Set(),
    busyNodes: new Set(),
    feishuBusy: false,
    reloadInFlight: false,
    expandedInputs: new Set(),
    expandedOutputs: new Set(),


    lastTreeSig: ''
  };

  document.body.classList.remove('list-view');
  // 完整 HTML 属性安全转义（含单引号 &#39;，彻底杜绝单引号路径截断或 XSS）
  function esc(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function stripLeadingEmoji(label) {
    return String(label || '').replace(/^[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\uFE0F]+\s*/gu, '').trim();
  }

  let toastTimer = null;
  // Limit optimistic activity to the lifetime of the request. A late finally
  // from a stopped request must not clear the next dispatch on the same node.
  const dispatchTimers=new Map();
  // Includes the 105s bridge deadline plus upload and response overhead.
  const dispatchTimeout=125000;
  function clearDispatch(id) {
    clearTimeout(dispatchTimers.get(id));
    dispatchTimers.delete(id);
    ui.busyNodes.delete(id);
  }
  function beginDispatch(id) {
    clearDispatch(id);
    ui.busyNodes.add(id);
    ui.wakePoll?.();
    const timer=setTimeout(()=>{
      finish();
      renderAll(true);
    },dispatchTimeout+1000);
    dispatchTimers.set(id,timer);
    function finish() {
      if (dispatchTimers.get(id)===timer) clearDispatch(id);
    }
    return finish;
  }

  function showToast(msg) {
    if (byId('sync-note')?.open && !byId('modal-backdrop')?.open) return;
    const el = document.getElementById('toast');
    el.textContent = String(msg || '');
    el.style.display = 'block';
    el.showPopover?.();
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidePopover?.();el.style.display = 'none'; }, 3000);
  }

  async function runUiTask(fn) {
    try {
      await fn();
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    }
  }

  /* ================= 主题、导图视图与激活页面持久化（支持 Orca isolated 沙箱 storage + localStorage 双通道） ================= */
  const chatWidthKey = 'mindflow_chat_width_v1';
  function restoreChatWidth(value) {
    const width = Number(value);
    const style = document.documentElement.style;
    if (value==='') style.removeProperty('--user-chat-width');
    else if (Number.isFinite(width) && width>=320 && width<=3200) style.setProperty('--user-chat-width',width+'px');
  }

  function savePersistedChatWidth(width) {
    const value = String(width ?? '');
    restoreChatWidth(value);
    try { localStorage.setItem(chatWidthKey,value); } catch {}
    if (window.orca?.storage?.set) Promise.resolve(window.orca.storage.set(chatWidthKey,value)).catch(()=>{});
  }

  const fileModeKey='mindflow_chat_file_mode_v1';
  let chatFileMode='orca';
  function saveChatFileMode(mode) {
    chatFileMode=mode;
    try { localStorage.setItem(fileModeKey,mode); } catch {}
    if (window.orca?.storage?.set) Promise.resolve(window.orca.storage.set(fileModeKey,mode)).catch(()=>{});
  }

  const insMetaKey = 'mindflow_ins_meta_open_v1';
  function saveInsMetaOpen(open) {
    ui.insMetaOpen = open;
    try { localStorage.setItem(insMetaKey,String(open)); } catch {}
    if (window.orca?.storage?.set) Promise.resolve(window.orca.storage.set(insMetaKey,String(open))).catch(()=>{});
  }

  async function loadPersistedTheme() {
    try { if (localStorage.getItem(fileModeKey)==='system') chatFileMode='system'; } catch {}
    try { ui.insMetaOpen = localStorage.getItem(insMetaKey)==='true'; } catch {}
    try { restoreChatWidth(localStorage.getItem(chatWidthKey)); } catch {}
    try {
      const localNav = localStorage.getItem('mindflow_client_nav_v1');
      if (localNav) ui.persistedNav = JSON.parse(localNav);
    } catch {}
    if (isOrcaFrame && window.orca?.storage?.get) {
      try {
        const [saved, savedNav, savedWidth, savedMeta, savedMode] = await Promise.all([
          window.orca.storage.get('mindflow_theme'),
          window.orca.storage.get('mindflow_client_nav_v1'),
          Promise.resolve(window.orca.storage.get(chatWidthKey)).catch(()=>null),
          Promise.resolve(window.orca.storage.get(insMetaKey)).catch(()=>null),
          Promise.resolve(window.orca.storage.get(fileModeKey)).catch(()=>null)
        ]);
        if (savedMode==='system' || savedMode==='orca') chatFileMode=savedMode;
        restoreChatWidth(savedWidth);
        if (savedMeta!=null) ui.insMetaOpen = String(savedMeta)==='true';
        if (saved === 'light' || saved === 'dark') {
          ui.theme = saved;
          document.documentElement.setAttribute('data-theme', saved);
          syncThemeButton();
        }
        if (savedNav) {
          const parsedNav = typeof savedNav === 'string' ? JSON.parse(savedNav) : savedNav;
          if (parsedNav && typeof parsedNav === 'object') {
            if (!ui.persistedNav || Number(parsedNav.updatedAt || 0) >= Number(ui.persistedNav.updatedAt || 0)) {
              ui.persistedNav = parsedNav;
            }
          }
        }
      } catch {}
    }
  }

  function savePersistedNavState(explicitPageId) {
    if (!ui.snap || !Array.isArray(ui.snap.pages)) return;
    const pid = explicitPageId || ui.viewPageId || ui.snap.activePageId || '';
    const page = ui.snap.pages.find((p) => p.id === pid) || ui.snap.pages[0];
    if (!page) return;
    const payload = {
      activeOverview:Boolean(ui.activeOverview),
      pageId: page.id,
      workDir: page.workDir || '',
      projectHost: page.projectHost || '',
      selectedNodeId: ui.inspectorNodeId || page.selectedNodeId || ui.snap.selectedNodeId || '',
      inspectorOpen: Boolean(ui.inspectorOpen),
      updatedAt: Date.now()
    };
    ui.persistedNav = payload;
    const raw = JSON.stringify(payload);
    try { localStorage.setItem('mindflow_client_nav_v1', raw); } catch {}
    if (isOrcaFrame && window.orca?.storage?.set) {
      Promise.resolve(window.orca.storage.set('mindflow_client_nav_v1', raw)).catch(() => {});
    }
  }

  function restoreInitialNavFromSnapshot() {
    if (ui.initialNavRestored || !ui.snap || !Array.isArray(ui.snap.pages) || !ui.snap.pages.length) return;
    ui.initialNavRestored = true;
    const nav = ui.persistedNav;
    if (!nav || typeof nav !== 'object') {
      ui.viewPageId = ui.snap.activePageId || ui.snap.pages[0].id;
      return;
    }
    const norm = (p) => String(p || '').normalize('NFC').replace(/\/+$/, '');
    const hitPage =
      (nav.pageId && ui.snap.pages.find((p) => p.id === nav.pageId)) ||
      (nav.workDir &&
        ui.snap.pages.find(
          (p) =>
            norm(p.workDir) === norm(nav.workDir) &&
            (!nav.projectHost || !p.projectHost || p.projectHost === nav.projectHost)
        )) ||
      (nav.workDir && ui.snap.pages.find((p) => norm(p.workDir) === norm(nav.workDir))) ||
      ui.snap.pages.find((p) => p.id === ui.snap.activePageId) ||
      ui.snap.pages[0];

    if (!hitPage) return;
    ui.activeOverview=nav.activeOverview===true;
    ui.viewPageId = hitPage.id;
    if (nav.selectedNodeId && hitPage.nodes?.some((n) => n.id === nav.selectedNodeId)) {
      hitPage.selectedNodeId = nav.selectedNodeId;
      ui.snap.selectedNodeId = nav.selectedNodeId;
      if (nav.inspectorOpen) {
        ui.inspectorNodeId = nav.selectedNodeId;
        ui.inspectorOpen = true;
        document.getElementById('inspector')?.classList.remove('closed');
      }
    }
    if (ui.snap.activePageId !== hitPage.id) {
      callHub('mindflow.mutate', { op: 'selectPage', pageId: hitPage.id }).catch(() => {});
    }
  }

  function savePersistedTheme(theme) {
    try { localStorage.setItem('mindflow_theme', theme); } catch {}
    if (isOrcaFrame && window.orca?.storage?.set) {
      Promise.resolve(window.orca.storage.set('mindflow_theme', theme)).catch(() => {});
    }
  }

  function toggleTheme() {
    ui.theme = ui.theme === 'dark' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', ui.theme);
    savePersistedTheme(ui.theme);
    syncThemeButton();
    requestAnimationFrame(drawEdges);
  }

  function syncThemeButton() {
    const btn = document.getElementById('theme-toggle-btn');
    if (ui.theme === 'dark') {
      btn.innerHTML = `${ICONS.moon}<span class="hide-mobile-text">深色</span>`;
    } else {
      btn.innerHTML = `${ICONS.sun}<span class="hide-mobile-text">浅色</span>`;
    }
  }

  mobileMedia.addEventListener('change', () => {
    if (ui.snap) renderAll(true);
  });

  function initStaticIcons() {
    document.getElementById('brand-icon').innerHTML = ICONS.flow;
    const addGroup = byId('add-group-tab-btn');
    addGroup.innerHTML = ICONS.plus;
    addGroup.onclick = openQuickGroup;
    document.getElementById('add-ws-tab-btn').innerHTML = ICONS.plus;
    document.getElementById('ins-copy-sid-btn').innerHTML = `${ICONS.copy}<span>会话 ID</span>`;
    document.getElementById('ins-orca-btn').innerHTML = `${ICONS.external}<span>Orca 视图</span>`;
    document.querySelector('.ins-edit-btn').innerHTML = ICONS.pencil;
    document.getElementById('ins-close-btn').innerHTML = ICONS.close;
    syncThemeButton();

  }

  /* ================= 画布平移与以鼠标为中心的滚轮缩放 ================= */
  let planeEl,zoomReadoutEl,lastZoomPct,viewportFrame,layoutZoom=1;
  function applyViewportTransform() {
    planeEl ??= document.getElementById('canvas-plane');
    // WebKit magnifies cached layer pixels with scale(). Rasterize enlarged
    // cards and SVG labels at display size, keeping pan in screen pixels.
    const factor=ui.zoom>1 && 'zoom' in planeEl.style ? ui.zoom : 1;
    const resized=factor!==layoutZoom;
    if (resized) {
      layoutZoom=factor;
      planeEl.style.zoom=factor===1?'':String(factor);
    }
    planeEl.style.transform = `translate3d(${(ui.panX/factor).toFixed(2)}px,${(ui.panY/factor).toFixed(2)}px,0) scale(${(ui.zoom/factor).toFixed(3)})`;
    ui.appliedZoom=ui.zoom;
    if (resized) drawEdges();
    const pct=Math.round(ui.zoom*100);
    if (lastZoomPct!==pct) {
      zoomReadoutEl ??= document.getElementById('zoom-readout');
      zoomReadoutEl.textContent=pct+'%';
      lastZoomPct=pct;
    }
    if (ui.linkPreview) queueLinkPreview();
  }

  function queueViewportTransform() {
    if (!viewportFrame) viewportFrame=requestAnimationFrame(()=>{
      viewportFrame=0;
      applyViewportTransform();
    });
  }

  function stepZoom(delta, centerClientX, centerClientY) {
    const stage = document.getElementById('map-area');
    const rect = stage.getBoundingClientRect();
    const cx = typeof centerClientX === 'number' ? centerClientX - rect.left : rect.width / 2;
    const cy = typeof centerClientY === 'number' ? centerClientY - rect.top : rect.height / 2;
    const prevZoom = ui.zoom;
    const nextZoom = Math.min(1.4, Math.max(0.55, Number((prevZoom + delta).toFixed(3))));
    if (nextZoom === prevZoom) return;

    // 围绕指针位置补偿 panX / panY，避免深层节点缩放时飞出视野
    const worldX = (cx - ui.panX) / prevZoom;
    const worldY = (cy - ui.panY) / prevZoom;
    ui.zoom = nextZoom;
    ui.panX = cx - worldX * nextZoom;
    ui.panY = cy - worldY * nextZoom;

    queueViewportTransform();
  }

  function resetViewport() {
    ui.panX = 0;
    ui.panY = 0;
    ui.zoom = 1;
    applyViewportTransform();
  }

  function setupCanvasGestures() {
    const stage = document.getElementById('stage');
    let isPanning = false;
    let startX = 0;
    let startY = 0;
    let originPanX = 0;
    let originPanY = 0;

    stage.addEventListener('wheel', (e) => {
      if (draggingTask) return;
      if (e.target.closest('.inspector-drawer, .out-rail, textarea')) return;
      e.preventDefault();
      closePopMenu();
      if (e.ctrlKey || e.metaKey) {
        const factor = e.deltaY < 0 ? 0.06 : -0.06;
        stepZoom(factor, e.clientX, e.clientY);
      } else {
        ui.panX -= e.deltaX;
        ui.panY -= e.deltaY;
        queueViewportTransform();
      }
    }, { passive: false });

    stage.addEventListener('pointerdown', (e) => {
      if (draggingTask) return;
      if (ui.linkingFromId || (e.button !== 0 && e.button !== 1)) return;
      if (e.target.closest('.wf-node, .inspector-drawer, .edge-above-label, .zoom-hud, #mf-tip, #overview-empty, #first-task, .partition-jump')) return;
      closePopMenu();
      isPanning = true;
      startX = e.clientX;
      startY = e.clientY;
      originPanX = ui.panX;
      originPanY = ui.panY;
      stage.classList.add('panning');
      try { stage.setPointerCapture(e.pointerId); } catch {}
    });

    stage.addEventListener('pointermove', (e) => {
      if (!isPanning) return;
      ui.panX = originPanX + (e.clientX - startX);
      ui.panY = originPanY + (e.clientY - startY);
      queueViewportTransform();
    });

    const endPan = () => {
      isPanning = false;
      stage.classList.remove('panning');
    };
    stage.addEventListener('pointerup', endPan);
    stage.addEventListener('pointercancel', endPan);

    // 监听节点尺寸任何动态变化（如展开更多产出胶囊、窗口缩放）自动零误差重绘连线
    if (typeof ResizeObserver !== 'undefined') {
      let width,height;
      const ro = new ResizeObserver(([{contentRect:r}])=>{
        if (width===r.width && height===r.height) return;
        width=r.width;
        height=r.height;
        requestAnimationFrame(drawEdges);
      });
      ro.observe(document.getElementById('trees-root'));
    }
  }

  /* ================= 数据查询辅助 ================= */
