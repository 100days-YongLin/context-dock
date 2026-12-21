  const imageDrafts=new Map(),imagePreviewCache=new Map(),wsFileCache=new Map();
  const compose=document.querySelector('.compose');
  const imagePicker=byId('chat-image-input');
  const imageTray=byId('compose-images');
  const atPopover=byId('at-file-popover');
  const maxChatImages=10, maxChatFiles=8;
  const imageTypes=['image/png','image/jpeg','image/webp','image/gif'];
  const pendingImages=key=>imageDrafts.get(key) || [];

  function formatFileSize(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1).replace(/\.0$/, '') + ' KB';
    if (n>=1024**3) return (n/1024**3).toFixed(1)+' GB';
    return (n / (1024 * 1024)).toFixed(1) + ' MB';
  }

  function sniffBase64ImageMime(b64) {
    try {
      const bin = atob(String(b64 || '').slice(0, 24));
      if (bin.startsWith('\x89PNG\r\n\x1a\n')) return 'image/png';
      if (bin.startsWith('\xff\xd8\xff')) return 'image/jpeg';
      if (/^GIF8[79]a/.test(bin)) return 'image/gif';
      if (bin.startsWith('RIFF') && bin.slice(8, 12) === 'WEBP') return 'image/webp';
    } catch {}
    return '';
  }

  function normalizeAttachmentDataUrl(item, rawDataUrl) {
    const m = /^data:([^;,]*);base64,(.*)$/.exec(String(rawDataUrl || ''));
    if (!m) return rawDataUrl;
    const b64 = m[2];
    const sniffed = item.size <= 5 * 1024 * 1024 ? sniffBase64ImageMime(b64) : '';
    if (sniffed) {
      item.isImage = true;
      item.mimeType = sniffed;
      return `data:${sniffed};base64,${b64}`;
    }
    item.isImage = false;
    const safeMime = m[1] || item.mimeType || 'application/octet-stream';
    item.mimeType = safeMime;
    return `data:${safeMime};base64,${b64}`;
  }

  function cleanImageDisplayName(rawName, index = 0) {
    const base = String(rawName || '').split(/[\\/]/).pop().trim();
    if (!base || /^(?:mindflow-paste|orca-paste)-\d+-[a-z0-9-]+(?:\.[a-z0-9]+)?$/i.test(base) || /^image(?:\.[a-z0-9]+)?$/i.test(base)) {
      return `附图 ${index + 1}`;
    }
    return base;
  }

  function detectDataUrlFormatLabel(dataUrl, fallbackName = '') {
    const m = /^data:image\/([a-z0-9+.-]+);/i.exec(String(dataUrl || ''));
    if (m) return m[1].replace('jpeg', 'jpg').toUpperCase();
    const ext = /\.([a-z0-9]{2,5})$/i.exec(fallbackName);
    return ext ? ext[1].toUpperCase() : 'IMG';
  }

  /* ================= 全屏毛玻璃图片预览灯箱 (Quick Look 风格) ================= */
  const lbDialog = byId('image-lightbox');
  const lbImg = byId('lb-img');
  const lbStage = byId('lb-stage');
  const lbTitle = byId('lb-title');
  const lbSpec = byId('lb-spec');
  const lbCounter = byId('lb-counter');
  const lbZoomVal = byId('lb-zoom-val');
  const lbPrev = byId('lb-prev');
  const lbNext = byId('lb-next');
  const lbStrip = byId('lb-strip');
  const lbState = { items: [], idx: 0, scale: 1, panX: 0, panY: 0, dragging: false, moved: false, startX: 0, startY: 0, basePanX: 0, basePanY: 0 };

  if (lbDialog) {
    byId('lb-zoom-out').innerHTML = ICONS.zoomOut;
    byId('lb-zoom-in').innerHTML = ICONS.zoomIn;
    byId('lb-download').innerHTML = ICONS.download;
    byId('lb-close').innerHTML = ICONS.close;
    lbPrev.innerHTML = ICONS.chevLeft;
    lbNext.innerHTML = ICONS.chevRight;
  }

  function applyLightboxTransform(animate = false) {
    if (!lbImg) return;
    if (lbState.scale <= 1.001) {
      lbState.scale = 1;
      lbState.panX = 0;
      lbState.panY = 0;
    }
    lbImg.classList.toggle('is-zoomed', lbState.scale > 1.01);
    lbImg.classList.toggle('is-panning', lbState.dragging);
    lbImg.style.transition = animate ? 'transform 0.18s cubic-bezier(0.2, 0.8, 0.2, 1)' : 'none';
    lbImg.style.transform = `translate3d(${lbState.panX}px, ${lbState.panY}px, 0) scale(${lbState.scale})`;
    if (lbZoomVal) {
      lbZoomVal.textContent = lbState.scale === 1 ? '适应' : `${Math.round(lbState.scale * 100)}%`;
    }
  }

  function setLightboxScale(nextScale, animate = true) {
    const clamped = Math.min(5, Math.max(0.5, Number(nextScale) || 1));
    if (clamped <= 1) {
      lbState.scale = clamped;
      lbState.panX = 0;
      lbState.panY = 0;
    } else {
      const ratio = clamped / lbState.scale;
      lbState.panX *= ratio;
      lbState.panY *= ratio;
      lbState.scale = clamped;
    }
    applyLightboxTransform(animate);
  }

  function syncLightboxSlide() {
    if (!lbDialog || !lbState.items.length) return;
    const item = lbState.items[lbState.idx] || lbState.items[0];
    const multi = lbState.items.length > 1;
    lbState.scale = 1;
    lbState.panX = 0;
    lbState.panY = 0;
    applyLightboxTransform(false);

    lbTitle.textContent = item.name || cleanImageDisplayName(item.rawName, lbState.idx);
    lbSpec.hidden = true;
    lbSpec.textContent = '';
    lbCounter.hidden = !multi;
    if (multi) lbCounter.textContent = `${lbState.idx + 1} / ${lbState.items.length}`;
    lbPrev.hidden = !multi;
    lbNext.hidden = !multi;

    lbImg.onload = () => {
      const fmt = detectDataUrlFormatLabel(item.dataUrl, item.rawName || item.name);
      if (lbImg.naturalWidth && lbImg.naturalHeight) {
        lbSpec.textContent = `${lbImg.naturalWidth} × ${lbImg.naturalHeight} · ${fmt}`;
        lbSpec.hidden = false;
      }
    };
    lbImg.alt = lbTitle.textContent;
    lbImg.src = item.dataUrl;

    lbStrip.hidden = !multi;
    if (multi) {
      lbStrip.innerHTML = lbState.items.map((it, i) => `
        <button type="button" class="lb-strip-item${i === lbState.idx ? ' active' : ''}" data-lb-idx="${i}" aria-label="查看第 ${i + 1} 张">
          <img src="${esc(it.dataUrl)}" alt="">
        </button>
      `).join('');
    } else {
      lbStrip.innerHTML = '';
    }
  }

  function openLightbox(items, startIndex = 0) {
    const valid = (items || []).filter(x => x?.dataUrl);
    if (!valid.length) return;
    if (!lbDialog) {
      openModal(`<div class="picker-head"><strong>${esc(valid[0].name || '图片预览')}</strong><button class="mini-tool" data-action="close-modal">${ICONS.close}</button></div><img class="image-large" alt="">`);
      byId('modal-panel').querySelector('img').src = valid[0].dataUrl;
      return;
    }
    closePopMenu();
    if (typeof closeNotifPopover === 'function') closeNotifPopover();
    lbState.items = valid;
    lbState.idx = Math.min(valid.length - 1, Math.max(0, Number(startIndex) || 0));
    syncLightboxSlide();
    if (!lbDialog.open) {
      lbDialog.showModal();
      lbDialog.focus({ preventScroll: true });
    }
  }

  function magnifyImage(dataUrl, name) {
    openLightbox([{ dataUrl, name: cleanImageDisplayName(name, 0), rawName: name }], 0);
  }

  if (lbDialog) {
    lbDialog.addEventListener('close',()=>{
      if (lbDialog.open) return;
      lbState.items=[];
      lbImg.onload=null;
      lbImg.removeAttribute('src');
      lbStrip.replaceChildren();
    });
    lbDialog.addEventListener('click', (ev) => {
      const stripBtn = ev.target.closest('[data-lb-idx]');
      if (stripBtn) {
        lbState.idx = Number(stripBtn.dataset.lbIdx) || 0;
        syncLightboxSlide();
        return;
      }
      const actionBtn = ev.target.closest('[data-lb]');
      if (!actionBtn) return;
      const act = actionBtn.dataset.lb;
      if (act === 'close') lbDialog.close();
      else if (act === 'zoom-in') setLightboxScale(lbState.scale < 1 ? 1 : lbState.scale * 1.35);
      else if (act === 'zoom-out') setLightboxScale(lbState.scale <= 1.2 ? 1 : lbState.scale / 1.35);
      else if (act === 'zoom-reset') {
        if (lbState.scale !== 1) setLightboxScale(1);
        else {
          const rect = lbImg.getBoundingClientRect();
          const nativeRatio = rect.width > 0 && lbImg.naturalWidth > rect.width ? lbImg.naturalWidth / rect.width : 2;
          setLightboxScale(Math.min(4, Math.max(1.75, nativeRatio)));
        }
      } else if (act === 'prev' && lbState.items.length > 1) {
        lbState.idx = (lbState.idx - 1 + lbState.items.length) % lbState.items.length;
        syncLightboxSlide();
      } else if (act === 'next' && lbState.items.length > 1) {
        lbState.idx = (lbState.idx + 1) % lbState.items.length;
        syncLightboxSlide();
      } else if (act === 'download') {
        const cur = lbState.items[lbState.idx];
        if (!cur?.dataUrl) return;
        const ext = detectDataUrlFormatLabel(cur.dataUrl, cur.rawName || cur.name).toLowerCase();
        const rawBase = String(cur.rawName || cur.name || 'mindflow-image').replace(/\.[a-z0-9]+$/i, '');
        const a = document.createElement('a');
        a.href = cur.dataUrl;
        a.download = `${rawBase}.${ext}`;
        document.body.append(a);
        a.click();
        a.remove();
      }
    });

    lbStage.addEventListener('wheel', (ev) => {
      ev.preventDefault();
      const factor = ev.deltaY < 0 ? 1.14 : 1 / 1.14;
      const next = Math.min(5, Math.max(1, lbState.scale * factor));
      setLightboxScale(next, false);
    }, { passive: false });

    lbImg.addEventListener('dblclick', (ev) => {
      ev.preventDefault();
      if (lbState.scale > 1.02) {
        setLightboxScale(1, true);
      } else {
        const rect = lbImg.getBoundingClientRect();
        const cx = rect.left + rect.width / 2;
        const cy = rect.top + rect.height / 2;
        lbState.scale = 2.2;
        lbState.panX = (cx - ev.clientX) * 0.9;
        lbState.panY = (cy - ev.clientY) * 0.9;
        applyLightboxTransform(true);
      }
    });

    lbStage.addEventListener('pointerdown', (ev) => {
      if (ev.target.closest('[data-lb]')) return;
      lbState.moved = false;
      lbState.startX = ev.clientX;
      lbState.startY = ev.clientY;
      if (ev.target === lbImg && lbState.scale > 1.01) {
        ev.preventDefault();
        lbState.dragging = true;
        lbState.basePanX = lbState.panX;
        lbState.basePanY = lbState.panY;
        lbImg.classList.add('is-panning');
        lbStage.setPointerCapture?.(ev.pointerId);
      }
    });

    lbStage.addEventListener('pointermove', (ev) => {
      if (Math.hypot(ev.clientX - lbState.startX, ev.clientY - lbState.startY) > 5) lbState.moved = true;
      if (!lbState.dragging) return;
      lbState.panX = lbState.basePanX + (ev.clientX - lbState.startX);
      lbState.panY = lbState.basePanY + (ev.clientY - lbState.startY);
      applyLightboxTransform(false);
    });

    const endLightboxPointer = (ev) => {
      const wasDragging = lbState.dragging;
      lbState.dragging = false;
      lbImg?.classList.remove('is-panning');
      if (wasDragging) return;
      if (!lbState.moved && (ev.target === lbStage || ev.target === lbDialog)) {
        lbDialog.close();
      }
    };
    lbStage.addEventListener('pointerup', endLightboxPointer);
    lbStage.addEventListener('pointercancel', () => { lbState.dragging = false; lbImg?.classList.remove('is-panning'); });

    lbDialog.addEventListener('keydown', (ev) => {
      if (ev.key === 'ArrowLeft' && lbState.items.length > 1) {
        ev.preventDefault();
        lbState.idx = (lbState.idx - 1 + lbState.items.length) % lbState.items.length;
        syncLightboxSlide();
      } else if (ev.key === 'ArrowRight' && lbState.items.length > 1) {
        ev.preventDefault();
        lbState.idx = (lbState.idx + 1) % lbState.items.length;
        syncLightboxSlide();
      } else if (ev.key === '+' || ev.key === '=') {
        ev.preventDefault();
        setLightboxScale(lbState.scale * 1.3);
      } else if (ev.key === '-') {
        ev.preventDefault();
        setLightboxScale(lbState.scale <= 1.2 ? 1 : lbState.scale / 1.3);
      } else if (ev.key === '0') {
        ev.preventDefault();
        setLightboxScale(1);
      }
    });
  }

  function renderImages(key) {
    if (key!==composer.dataset.images) return;
    const items=pendingImages(key);
    updateSendAvailability();
    imageTray.hidden=!items.length;
    imageTray.replaceChildren();
    const loadedDraftImgs = items.filter(x => x.isImage && x.dataUrl);
    let imgIdx = 0;
    for (const item of items) {
      const card=document.createElement('span');
      if (item.isImage) {
        const curImgIdx = imgIdx++;
        const friendly = cleanImageDisplayName(item.name, curImgIdx);
        card.className='att-img-wrap';
        card.innerHTML=`<button type="button" class="image-thumb draft-thumb" aria-label="预览 ${esc(friendly)}" disabled>${ICONS.spinner}</button>
          <button type="button" class="image-remove" title="移除" aria-label="移除 ${esc(friendly)}">${ICONS.close}</button>`;
        const thumb=card.firstElementChild;
        if (item.dataUrl) {
          const img=new Image();
          img.src=item.dataUrl;
          img.alt=friendly;
          const badge=document.createElement('span');
          badge.className='img-zoom-badge';
          badge.innerHTML=ICONS.zoomIn;
          thumb.disabled=false;
          thumb.replaceChildren(img, badge);
          const galleryPos = loadedDraftImgs.indexOf(item);
          thumb.onclick=()=>openLightbox(
            loadedDraftImgs.map((d, idx) => ({ dataUrl: d.dataUrl, name: cleanImageDisplayName(d.name, idx), rawName: d.name })),
            Math.max(0, galleryPos)
          );
        }
        card.lastElementChild.onclick=()=>{
          removeImage(key,item);
          composer.focus();
        };
      } else {
        card.className='att-file-chip';
        card.innerHTML=`${item.dataUrl || item.localPath ? ICONS.file : ICONS.spinner}<span class="att-file-name" title="${esc(item.localPath || item.name)}">${esc(item.name)}</span><small>${esc(formatFileSize(item.size))}</small><button type="button" class="att-file-rm" aria-label="移除 ${esc(item.name)}">${ICONS.close}</button>`;
        card.querySelector('.att-file-rm').onclick=()=>{
          removeImage(key,item);
          composer.focus();
        };
      }
      imageTray.append(card);
    }
  }

  function clearChatAttachments(key) {
    if (imageDrafts.delete(key)) renderImages(key);
  }

  function removeImage(key,item) {
    const remaining=pendingImages(key).filter(x=>x!==item);
    if (remaining.length) imageDrafts.set(key,remaining);
    else imageDrafts.delete(key);
    renderImages(key);
  }

  function checkAttachmentLimits(existing, incoming) {
    const nextAll = [...existing, ...incoming];
    const nextImgs = nextAll.filter(x => x.isImage);
    const nextFiles = nextAll.filter(x => !x.isImage);
    if (nextImgs.length > maxChatImages) { showToast(`每条消息最多添加 ${maxChatImages} 张图片`); return false; }
    if (nextFiles.length > maxChatFiles) { showToast(`每条消息最多添加 ${maxChatFiles} 个文件`); return false; }
    if (incoming.some(f => f.isImage && f.size > 5 * 1024 * 1024)) { showToast('单张预览图片不能超过 5MB'); return false; }
    if (incoming.some(f => !f.isImage && !f.localPath && f.size > uploadFileLimit)) { showToast(uploadLimitHint); return false; }
    if (nextImgs.reduce((s, x) => s + (x.size || 0), 0) > 8 * 1024 * 1024) { showToast('图片总大小不能超过 8MB'); return false; }
    if (nextFiles.filter(x=>!x.localPath).reduce((s, x) => s + (x.size || 0), 0) > 24 * 1024 * 1024) { showToast('附件文件总大小不能超过 24MB'); return false; }
    return true;
  }

  function chatAttachmentTarget() {
    const page=activePage();
    return attachmentTarget(page,page?.nodes.find(n=>n.id===ui.inspectorNodeId));
  }

  const resolvingAttachments=new Map();
  function addImages(files) {
    if (composer.readOnly) return showToast('旧节点仅可查看历史或移除');
    const key=composer.dataset.images;
    if (!key || compose.hidden || !files.length) return;
    if (files.length>maxChatImages+maxChatFiles) return showToast(`每条消息最多添加 ${maxChatImages} 张图片和 ${maxChatFiles} 个文件`);
    resolvingAttachments.set(key,(resolvingAttachments.get(key)||0)+1);
    void runUiTask(async()=>{
      try { await stageChatFiles(files,chatAttachmentTarget()); }
      finally {
        const remaining=resolvingAttachments.get(key)-1;
        if (remaining) resolvingAttachments.set(key,remaining);
        else resolvingAttachments.delete(key);
      }
    });
  }

  const isChatPreview=file=>!file.filePath && file.size<=5*1024*1024 && (imageTypes.includes(file.type) || (!file.type && /\.(png|jpe?g|webp|gif)$/i.test(file.name)));

  async function stageChatFiles(files,target) {
    const key=composer.dataset.images;
    if (!key || compose.hidden || !files?.length) return;
    const refs=files.filter(file=>!isChatPreview(file));
    if (refs.length>maxChatFiles) throw Error(`每条消息最多添加 ${maxChatFiles} 个文件`);
    const batch=await resolveFileBatch(refs,target);
    const staged = files.map(file => {
      const ref=batch[refs.indexOf(file)];
      if (ref?.filePath) return {name:ref.name,size:ref.size,localPath:ref.filePath,host:ref.host,isImage:false,mimeType:'application/octet-stream'};
      const looksImg=!ref;
      return { rawFile: file, name: file.name || 'attachment', size: file.size || 0, mimeType: file.type || 'application/octet-stream', isImage: looksImg };
    });
    if (!checkAttachmentLimits(pendingImages(key), staged)) return;
    for (const s of staged) {
      if (s.localPath) {
        imageDrafts.set(key,[...pendingImages(key),s]);
        continue;
      }
      const item={name:s.name,size:s.size,mimeType:s.mimeType,isImage:s.isImage};
      imageDrafts.set(key,[...pendingImages(key),item]);
      const reader=new FileReader();
      reader.onload=()=>{
        item.dataUrl=normalizeAttachmentDataUrl(item, reader.result);
        renderImages(key);
      };
      reader.onerror=()=>{removeImage(key,item);showToast('文件读取失败，请重新选择');};
      reader.readAsDataURL(s.rawFile);
    }
    renderImages(key);
  }

  function addPreloadedAttachments(items) {
    if (composer.readOnly) return false;
    const key = composer.dataset.images;
    if (!key || compose.hidden || !Array.isArray(items) || !items.length) return false;
    const normalized = items.map(x => {
      const entry = {
        name: x.name || 'clipboard-file',
        size: Number(x.size) || 0,
        mimeType: x.mimeType || 'application/octet-stream',
        isImage: Boolean(x.isImage || imageTypes.includes(x.mimeType))
      };
      if (x.localPath) Object.assign(entry,{isImage:false,localPath:x.localPath,host:x.host});
      else entry.dataUrl = normalizeAttachmentDataUrl(entry, x.dataUrl);
      return entry;
    });
    if (normalized.some(item=>!item.localPath && !item.dataUrl)) {
      showToast('附件不完整，请核对后再试');
      return false;
    }
    if (!checkAttachmentLimits(pendingImages(key), normalized)) return false;
    imageDrafts.set(key, [...pendingImages(key), ...normalized]);
    renderImages(key);
    return true;
  }

  byId('add-chat-image').innerHTML=ICONS.paperclip || ICONS.image;
  byId('add-chat-image').onclick=()=>runUiTask(async()=>{
    if (composer.readOnly) return;
    const key=composer.dataset.images;
    const items=await pickReferenceFiles(chatAttachmentTarget(),imagePicker,true);
    if (key===composer.dataset.images && items.length) addPreloadedAttachments(items);
  });
  imagePicker.onchange=()=>{addImages([...imagePicker.files]);imagePicker.value='';};

  compose.addEventListener('paste',ev=>{
    const data=ev.clipboardData;
    if (!data) return;
    if (composer.readOnly) return;
    let files=[...data.items || []].filter(i=>i.kind==='file').map(i=>i.getAsFile()).filter(Boolean);
    if (!files.length) files=[...data.files || []];
    files=transferFiles(data,files,isChatPreview);
    const rawPlain=data.getData('text/plain');
    const text=rawPlain.trim();
    if (files.length) {
      const onlyFilenames = !text || /^file:\/\/\//i.test(text) || text.split(/\r?\n/).every(line =>
        files.some(f => f.name === line.trim()) ||
        (/^[^\n\/\\]+\.[a-z0-9]{1,12}$/i.test(line.trim()) && files.length > 0)
      );
      if (onlyFilenames) ev.preventDefault();
      addImages(files);
      return;
    }
    const types = [...(data.types || [])];
    const looksLikeNativeFileCopy =
      !rawPlain ||
      types.includes('Files') ||
      types.includes('text/uri-list') ||
      (text.length > 0 && text.length <= 400 && text.split(/\r?\n/).every(line => /^[^\r\n\/\\]{1,200}\.[a-z0-9]{1,12}$/i.test(line.trim())));
    if (!looksLikeNativeFileCopy) return;
    ev.preventDefault();
    const key=composer.dataset.images;
    void (async () => {
      try {
        const res = await callHub('clipboard.readFiles', {
          hintText: rawPlain,
          host: chatAttachmentTarget().host
        });
        if (res?.files?.length) {
          if (key===composer.dataset.images) addPreloadedAttachments(res.files.map(f=>({...f,host:res.host})));
          return;
        }
      } catch (error) {
        if (!rawPlain || /每条消息最多添加|图片总大小不能超过/.test(error.message)) return showToast(error.message || '无法读取剪贴板文件');
      }
      if (rawPlain && key===composer.dataset.images) {
        const start = composer.selectionStart ?? composer.value.length;
        const end = composer.selectionEnd ?? composer.value.length;
        composer.setRangeText(rawPlain, start, end, 'end');
        composer.dispatchEvent(new Event('input'));
      }
    })();
  });

  const fileDrag=ev=>ev.dataTransfer.types.includes('Files') && !ev.dataTransfer.types.includes('application/x-mindflow-ctx');
  compose.addEventListener('dragover',ev=>{
    if (!fileDrag(ev)) return;
    ev.preventDefault();
    compose.classList.add('drop-hover');
  });
  compose.addEventListener('dragleave',ev=>{
    if (!compose.contains(ev.relatedTarget)) compose.classList.remove('drop-hover');
  });
  compose.addEventListener('drop',ev=>{
    compose.classList.remove('drop-hover');
    if (!fileDrag(ev)) return;
    ev.preventDefault();
    addImages(transferFiles(ev.dataTransfer,undefined,isChatPreview));
  });

  /* ================= @ 引用工作区文件与资料联想菜单 ================= */
  let atState = { open: false, startIdx: -1, endIdx: -1, items: [], activeIdx: 0 };

  function closeAtPopover() {
    atState.open = false;
    if (atPopover) {
      atPopover.hidden = true;
      atPopover.innerHTML = '';
    }
  }

  async function loadWorkspaceFilesForNode(page, node) {
    const host = node?.sessionHost || node?.host || page?.projectHost || 'local';
    const workDir = node?.workDir || page?.workDir || '';
    if (!workDir) return [];
    const cacheKey = `${host}::${workDir}`;
    const hit = wsFileCache.get(cacheKey);
    if (hit && Date.now() - hit.at < 30000) return hit.files;
    try {
      const res = await callHub('mindflow.listWorkspaceFiles', { host, workDir });
      const list = Array.isArray(res?.files) ? res.files : [];
      wsFileCache.set(cacheKey, { at: Date.now(), files: list });
      return list;
    } catch {
      return [];
    }
  }

  function applyAtCandidate(idx) {
    const item = atState.items[idx];
    if (!item) return;
    const insertText = item.kind === 'session'
      ? `orca_session_id:${item.orcaSessionId} `
      : item.kind === 'shelf'
        ? `@[${item.label}] `
        : `@${item.path} `;
    composer.setRangeText(insertText, atState.startIdx, atState.endIdx, 'end');
    if (item.kind === 'shelf' && item.shelfItem) {
      const page = activePage();
      const node = page?.nodes?.find(n => n.id === ui.inspectorNodeId);
      if (node) void quickMountShelfItem(item.shelfItem, node);
    }
    closeAtPopover();
    composer.focus();
    composer.dispatchEvent(new Event('input'));
  }

  function renderAtPopover() {
    if (!atPopover || !atState.open || !atState.items.length) {
      closeAtPopover();
      return;
    }
    atPopover.hidden = false;
    atPopover.innerHTML = atState.items.map((it, idx) => `
      <button type="button" class="at-item ${idx === atState.activeIdx ? 'active' : ''}" data-at-idx="${idx}">
        ${it.kind === 'session' ? ICONS.chat : it.kind === 'shelf' ? ICONS.wiki : ICONS.file}
        <span class="at-item-path">${esc(it.label)}</span>
        <small>${esc(it.sub || '')}</small>
      </button>
    `).join('');
  }

  atPopover?.addEventListener('mousedown', (ev) => {
    const btn = ev.target.closest('[data-at-idx]');
    if (!btn) return;
    ev.preventDefault();
    applyAtCandidate(Number(btn.dataset.atIdx));
  });

  composer.addEventListener('input', () => {
    if (composer.readOnly) return closeAtPopover();
    const pos = composer.selectionStart ?? 0;
    const before = composer.value.slice(0, pos);
    const m = /(?:^|[\s(])@([^\s@]{0,80})$/.exec(before);
    if (!m) {
      if (atState.open) closeAtPopover();
      return;
    }
    const query = m[1].toLowerCase();
    const atStart = pos - m[1].length - 1;
    const page = activePage();
    const node = page?.nodes?.find(n => n.id === ui.inspectorNodeId);
    void (async () => {
      const files = await loadWorkspaceFilesForNode(page, node);
      if (composer.readOnly || (composer.selectionStart ?? 0) !== pos) return;
      const seenSids = new Set();
      const sessionCandidates = [];
      for (const p of [page, ...(ui.snap?.pages || []).filter(x => x && x.id !== page?.id)]) {
        for (const n of p?.nodes || []) {
          if (!n?.orcaSessionId || isDirectTask(n) || isLegacyCodex(n) || n.id === ui.inspectorNodeId || seenSids.has(n.orcaSessionId)) continue;
          seenSids.add(n.orcaSessionId);
          sessionCandidates.push({ node: n, samePage: p.id === page?.id, pageTitle: p.title || '' });
        }
      }
      const sessionHits = sessionCandidates
        .filter(({ node: n, pageTitle }) => !query || `${n.title || ''} ${pageTitle} ${n.orcaSessionId}`.toLowerCase().includes(query))
        .slice(0, 4)
        .map(({ node: n, samePage, pageTitle }) => ({
          kind: 'session',
          orcaSessionId: n.orcaSessionId,
          label: `${n.title || '会话'} (${n.orcaSessionId.slice(0, 8)}…)`,
          sub: samePage ? '引用同页对话' : `引用对话 · ${pageTitle}`
        }));
      const fileHits = files
        .filter(f => !query || f.toLowerCase().includes(query))
        .slice(0, 6)
        .map(f => ({ kind: 'file', path: f, label: f, sub: '工作区文件' }));
      const shelfHits = (ui.snap?.shelf || [])
        .filter(s => !query || String(s.title || '').toLowerCase().includes(query))
        .slice(0, 3)
        .map(s => ({ kind: 'shelf', label: s.title, sub: '上下文资料', shelfItem: s }));
      const merged = [...sessionHits, ...fileHits, ...shelfHits].slice(0, 9);
      if (!merged.length) {
        closeAtPopover();
        return;
      }
      atState = { open: true, startIdx: atStart, endIdx: pos, items: merged, activeIdx: 0 };
      renderAtPopover();
    })();
  });

  composer.addEventListener('blur', () => {
    setTimeout(() => { if (atState.open) closeAtPopover(); }, 150);
  });

  function fileAttachmentMarkup(files = []) {
    if (!files.length) return '';
    return `<div class="msg-files">${files.map(f => `<span class="att-file-chip msg-chip" title="${esc(f.path)}">${ICONS.file}<span class="att-file-name">${esc(f.name || f.path.split('/').pop())}</span></span>`).join('')}</div>`;
  }

  function imageMarkup(images,viewId) {
    if (!images?.length) return '';
    const cards = images.slice(0,10).map((img, idx) => {
      if (img?.unavailable || typeof img?.path!=='string' || !img.path.startsWith('/') ||
          img.path.length>4096 || /[\x00-\x1f\\]|(?:^|\/)\.{1,2}(?:\/|$)/.test(img.path))
        return `<span class="image-thumb is-error"><span class="img-skeleton">${ICONS.image}<span>附图 ${idx+1} 暂不可用</span></span>`;
      const rawName = img.path.includes('/.mindflow-mobile-images/') ? '' : img.name || img.path.split('/').pop() || '';
      const friendly = cleanImageDisplayName(rawName, idx);
      return `<button type="button" disabled class="image-thumb is-loading" data-preview="${esc(img.path)}"${viewId==null?'':' data-view-id="'+esc(viewId)+'"'} data-name="${esc(rawName)}" data-idx="${idx}" aria-label="${esc(friendly)}">
        <span class="img-skeleton">${ICONS.image}<span>${esc(friendly)}</span></span>
      </button>`;
    }).join('');
    return `<div class="msg-gallery" data-count="${Math.min(images.length,10)}">${cards}</div>`;
  }

  function previewRequest(box) {
    const page=activePage(),node=page?.nodes.find(n=>n.id===ui.inspectorNodeId);
    if (!node || !ui.inspectorOpen) return;
    const sessionHost=box.stepSid ? box.panelPlan?.steps?.find(s=>s.sid===box.stepSid)?.host : node.sessionHost || node.host;
    const expectedSessionId=box.stepSid || node.orcaSessionId;
    if (expectedSessionId) return {pageId:page.id,nodeId:node.id,sessionHost,expectedSessionId};
  }

  function previewScope(box) {
    return JSON.stringify([box.dataset.stream,box.history?.epoch,previewRequest(box),
      ui.snap.hubMode,ui.snap.hubConfig?.hubUrl,ui.snap.hubConfig?.workerId]);
  }

  function syncPreviewScope(box) {
    const scope=previewScope(box);
    if (box.previewScope===scope) return false;
    box.previewScope=scope;
    imagePreviewCache.clear();
    return true;
  }

  const previewCacheKey=button=>JSON.stringify([button.dataset.viewId,button.dataset.preview]);
  function prunePreviews(box) {
    const buttons=[...box.querySelectorAll('[data-preview]')];
    const keys=new Set(buttons.map(previewCacheKey));
    for (const key of imagePreviewCache.keys()) if (!keys.has(key)) imagePreviewCache.delete(key);
    if (lbDialog?.open && lbState.items.some(item=>item.history && !buttons.some(b=>b._imgItem===item)))
      lbDialog.close();
  }

  function validPreview(dataUrl) {
    const max=5*1024*1024;
    if (typeof dataUrl!=='string' || dataUrl.length>4*Math.ceil(max/3)+23) return false;
    const prefix=/^data:(image\/(?:png|jpeg|webp|gif));base64,/.exec(dataUrl);
    if (!prefix) return false;
    const body=dataUrl.slice(prefix[0].length);
    const bytes=body.length/4*3-(body.endsWith('==')?2:body.endsWith('=')?1:0);
    return bytes<=max && body.length%4===0 && sniffBase64ImageMime(body)===prefix[1];
  }

  async function loadPreviews(box,root=box,retry=false) {
    const request=previewRequest(box),scope=box.previewScope;
    if (!request || scope!==previewScope(box)) return;
    const targets=root.matches?.('[data-preview]')?[root]:root.querySelectorAll('[data-preview]');
    for (const button of targets) {
      if (!button.isConnected || button._imgItem || button._loading || button.classList.contains('is-error')!==retry) continue;
      const group=button.closest('.image-views');
      if (group && (!group.open || root===box && !retry)) continue;
      const current=()=>button.isConnected && box.contains(button) && box.previewScope===scope && previewScope(box)===scope;
      if (!current()) return;
      const path=button.dataset.preview;
      const idx=Number(button.dataset.idx) || 0;
      const hintName=button.dataset.name || '';
      const key=previewCacheKey(button);
      button._loading=true;
      button.disabled=true;
      button.classList.remove('is-error');
      button.classList.add('is-loading');
      let pending=imagePreviewCache.get(key);
      try {
        if (!pending) {
          if (imagePreviewCache.size>=16) imagePreviewCache.delete(imagePreviewCache.keys().next().value);
          pending=callHub('mindflow.readImage',{...request,path});
          imagePreviewCache.set(key,pending);
        }
        const {dataUrl,name}=await pending;
        if (!current()) continue;
        if (!validPreview(dataUrl)) throw Error();
        const rawName = hintName && !/^image(?:\.[a-z0-9]+)?$/i.test(hintName) ? hintName : (name || hintName);
        const displayName = cleanImageDisplayName(rawName, idx);
        const img=new Image();
        img.alt=displayName;
        button.setAttribute('aria-label',displayName);
        img.src=dataUrl;
        await img.decode();
        if (!current()) continue;
        const badge=document.createElement('span');
        badge.className='img-zoom-badge';
        badge.innerHTML=ICONS.zoomIn;
        button.classList.remove('is-loading','is-error');
        button.disabled=false;
        button._imgItem={dataUrl,name:displayName,rawName,history:true};
        button.replaceChildren(img,badge);
        button.onclick=()=>{
          if (!current()) return;
          const gallery=button.closest('.msg-gallery');
          const peers=gallery?[...gallery.querySelectorAll('.image-thumb')].filter(b=>b._imgItem):[button];
          const items=peers.map(b=>b._imgItem);
          const pos=Math.max(0,peers.indexOf(button));
          openLightbox(items,pos);
        };
      } catch {
        if (imagePreviewCache.get(key)===pending) imagePreviewCache.delete(key);
        if (current()) {
          button.classList.remove('is-loading');
          button.classList.add('is-error');
          button.disabled=false;
          button.setAttribute('aria-label','重试加载附图 '+(idx+1));
          button.innerHTML=`<span class="img-skeleton">${ICONS.image}<span>图片暂不可用 · 重试</span></span>`;
          button.onclick=()=>{ if (current()) void loadPreviews(box,button,true); };
        }
      } finally { button._loading=false; }
    }
  }
