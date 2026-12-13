  /* ================= 极简几何矢量图标库 (零卡通 Emoji) ================= */
  const ICONS = {
    flow: '<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="12" r="2.5"/><circle cx="18" cy="7" r="2.5"/><circle cx="18" cy="17" r="2.5"/><path d="M8.5 11.2C12 10 13 7.5 15.5 7.2M8.5 12.8C12 14 13 16.5 15.5 16.8"/></svg>',
    spark: '<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l2.2 6.8L21 12l-6.8 2.2L12 21l-2.2-6.8L3 12l6.8-2.2L12 3z"/></svg>',
    bolt: '<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="M13 2L4 14h7l-1 8 9-12h-7l1-8z"/></svg>',
    server: '<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="6" rx="2"/><rect x="3" y="14" width="18" height="6" rx="2"/><line x1="7" y1="7" x2="7.01" y2="7"/><line x1="7" y1="17" x2="7.01" y2="17"/></svg>',
    wiki: '<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/></svg>',
    globe: '<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><line x1="3.6" y1="9" x2="20.4" y2="9"/><line x1="3.6" y1="15" x2="20.4" y2="15"/><path d="M12 3a14.5 14.5 0 0 0 0 18 14.5 14.5 0 0 0 0-18z"/></svg>',
    file: '<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>',
    branch: '<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><line x1="6" y1="3" x2="6" y2="15"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M18 9a9 9 0 0 1-9 9"/></svg>',
    play: '<svg class="ico" viewBox="0 0 24 24" fill="currentColor" stroke="none"><path d="M7 5.5v13l11-6.5-11-6.5z"/></svg>',
    arrowUp: '<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="19" x2="12" y2="5"/><polyline points="5 12 12 5 19 12"/></svg>',
    relay: '<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="17 1 21 5 17 9"/><path d="M3 11V9a4 4 0 0 1 4-4h14"/><polyline points="7 23 3 19 7 15"/><path d="M21 13v2a4 4 0 0 1-4 4H3"/></svg>',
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
    tool: '<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/></svg>'
  };

  /* ================= 通信桥：兼容 Orca 内嵌沙箱 Frame 与独立 Web / 手机端 ================= */
  const isOrcaFrame = typeof window !== 'undefined' && Boolean(window.orca && window.orca.plugin);
  if (isOrcaFrame && window.orca.document) {
    window.orca.document.onDidChange(() => {});
  }

  async function callHub(name, input = {}) {
    if (ui.snap?.remoteUnavailable && ['mindflow.runNode','mindflow.mutate','mindflow.readChat','mindflow.focusNative'].includes(name)) {
      throw new Error('Hub 连接中断。当前为本地只读预览，恢复后可继续操作');
    }
    if (isOrcaFrame) {
      return await window.orca.plugin.request('hub.action', { name, input });
    }
    const resp = await fetch('/api/request', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(name === 'mindflow.runNode' || name === 'feishu.addUrl' ? 35000 : 16000),
      body: JSON.stringify({ name, input })
    });
    const data = await resp.json().catch(() => ({ ok: false, error: `HTTP ${resp.status}` }));
    if (!resp.ok || !data.ok) throw new Error(data.error || `请求失败 (HTTP ${resp.status})`);
    return data.output;
  }

  /* ================= 全局状态 ================= */
  const mobileMedia = window.matchMedia('(max-width: 768px)');
  const ui = {
    snap: null,
    theme: document.documentElement.getAttribute('data-theme') || 'dark',
    mobileStack: mobileMedia.matches,
    userToggledMobileStack: false,
    panX: 0,
    panY: 0,
    zoom: 1,
    inspectorOpen: false,
    inspectorNodeId: '',
    chatReqSeq: 0,
    menuOpen: false,
    menuKey: '',
    busyNodes: new Set(),
    feishuBusy: false,
    reloadInFlight: false,
    expandedInputs: new Set(),
    expandedOutputs: new Set(),

    draftTitles: new Map(),
    lastTreeSig: ''
  };

  if (ui.mobileStack) {
    document.body.classList.add('mobile-stack');
  }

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
  function showToast(msg) {
    const el = document.getElementById('toast');
    el.textContent = String(msg || '');
    el.style.display = 'block';
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.style.display = 'none'; }, 3000);
  }

  async function runUiTask(fn) {
    try {
      await fn();
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    }
  }

  /* ================= 主题持久化（支持 Orca isolated 沙箱 storage + localStorage 双通道） ================= */
  async function loadPersistedTheme() {
    if (isOrcaFrame && window.orca?.storage?.get) {
      try {
        const saved = await window.orca.storage.get('mindflow_theme');
        if (saved === 'light' || saved === 'dark') {
          ui.theme = saved;
          document.documentElement.setAttribute('data-theme', saved);
          syncThemeButton();
        }
      } catch {}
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
      btn.innerHTML = `${ICONS.moon}<span class="hide-mobile-text">曜石深色</span>`;
    } else {
      btn.innerHTML = `${ICONS.sun}<span class="hide-mobile-text">纸感浅色</span>`;
    }
  }

  function toggleMobileStack() {
    ui.userToggledMobileStack = true;
    ui.mobileStack = !ui.mobileStack;
    document.body.classList.toggle('mobile-stack', ui.mobileStack);
    syncMobileLayoutButton();
    applyViewportTransform();
    requestAnimationFrame(drawEdges);
  }

  function syncMobileLayoutButton() {
    const btn = document.getElementById('mobile-layout-btn');
    btn.innerHTML = ui.mobileStack ? `${ICONS.flow}<span>导图</span>` : `${ICONS.stack}<span>单列</span>`;
  }

  mobileMedia.addEventListener('change', (ev) => {
    if (!ui.userToggledMobileStack) {
      ui.mobileStack = ev.matches;
    } else if (!ev.matches) {
      ui.mobileStack = false;
    }
    document.body.classList.toggle('mobile-stack', ui.mobileStack);
    syncMobileLayoutButton();
    applyViewportTransform();
    requestAnimationFrame(drawEdges);
  });

  function initStaticIcons() {
    document.getElementById('brand-icon').innerHTML = ICONS.flow;
    document.getElementById('add-ws-tab-btn').innerHTML = ICONS.plus;
    document.getElementById('dock-wiki-ico').innerHTML = ICONS.wiki;
    document.getElementById('add-feishu-btn').innerHTML = `${ICONS.plus}<span class="hide-mobile-text">飞书链接</span>`;
    document.getElementById('mobile-add-root-btn').innerHTML = `${ICONS.plus}<span>主事项</span>`;
    document.getElementById('add-root-btn').innerHTML = `${ICONS.plus}<span>主事项</span>`;
    document.getElementById('ins-orca-btn').innerHTML = `${ICONS.external}<span>Orca 视图</span>`;
    document.getElementById('ins-close-btn').innerHTML = ICONS.close;
    syncThemeButton();
    syncMobileLayoutButton();
  }

  /* ================= 画布平移与以鼠标为中心的滚轮缩放 ================= */
  function applyViewportTransform() {
    const plane = document.getElementById('canvas-plane');
    if (ui.mobileStack && mobileMedia.matches) {
      plane.style.transform = '';
      return;
    }
    plane.style.transform = `translate(${Math.round(ui.panX)}px, ${Math.round(ui.panY)}px) scale(${ui.zoom.toFixed(3)})`;
    document.getElementById('zoom-readout').textContent = `${Math.round(ui.zoom * 100)}%`;
  }

  function stepZoom(delta, centerClientX, centerClientY) {
    const stage = document.getElementById('stage');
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

    applyViewportTransform();
    requestAnimationFrame(drawEdges);
  }

  function resetViewport() {
    ui.panX = 0;
    ui.panY = 0;
    ui.zoom = 1;
    applyViewportTransform();
    requestAnimationFrame(drawEdges);
  }

  function setupCanvasGestures() {
    const stage = document.getElementById('stage');
    let isPanning = false;
    let startX = 0;
    let startY = 0;
    let originPanX = 0;
    let originPanY = 0;

    stage.addEventListener('wheel', (e) => {
      if (ui.mobileStack && mobileMedia.matches) return;
      if (e.target.closest('.inspector-drawer, .out-rail, textarea')) return;
      e.preventDefault();
      closePopMenu();
      if (e.ctrlKey || e.metaKey) {
        const factor = e.deltaY < 0 ? 0.06 : -0.06;
        stepZoom(factor, e.clientX, e.clientY);
      } else {
        ui.panX -= e.deltaX;
        ui.panY -= e.deltaY;
        applyViewportTransform();
      }
    }, { passive: false });

    stage.addEventListener('pointerdown', (e) => {
      if (ui.mobileStack && mobileMedia.matches) return;
      if (e.button !== 0 && e.button !== 1) return;
      if (e.target.closest('.wf-node, .inspector-drawer, .zoom-hud')) return;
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
      applyViewportTransform();
    });

    const endPan = () => {
      isPanning = false;
      stage.classList.remove('panning');
    };
    stage.addEventListener('pointerup', endPan);
    stage.addEventListener('pointercancel', endPan);

    // 监听节点尺寸任何动态变化（如展开更多产出胶囊、窗口缩放）自动零误差重绘连线
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(() => requestAnimationFrame(drawEdges));
      ro.observe(document.getElementById('trees-root'));
    }
  }

  /* ================= 数据查询辅助 ================= */
