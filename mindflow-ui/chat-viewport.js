  // The drawer reuses one scroll box. A network refresh never resumes following.
  // Keep a visible row at its screen coordinate through redraws and image decodes.
  function chatViewport(box) {
    if (box.viewport) return box.viewport;
    let following=true, top=box.scrollTop, anchor=null, rows=[];
    // Changing scrollHeight while the native thumb is held moves the reader
    // even with a stationary pointer. Coalesce only the visual update.
    let dragging=false, pending=null, timer, wheelUntil=0;
    let settleFrame=0;
    function cancelSettle() {
      if (settleFrame) cancelAnimationFrame(settleFrame);
      settleFrame=0;
    }
    for (const type of ['pointerdown','touchstart','keydown','wheel']) {
      box.addEventListener(type,cancelSettle,{passive:true,capture:true});
    }
    function flush() {
      clearTimeout(timer);
      if (dragging) return;
      const paint=pending;
      pending=null;
      if (paint && ui.inspectorOpen) {
        readScroll();
        paint();
      }
    }
    function release() {
      if (!dragging) return;
      dragging=false;
      flush();
      nearStart();
    }
    // WKWebView may deliver wheel after the history response, while the native
    // scroll is already in flight. Give it a turn before replacing the rows.
    function schedule() {
      clearTimeout(timer);
      const deadline=performance.now()+400;
      function settle() {
        const remaining=Math.min(deadline,wheelUntil)-performance.now();
        if (remaining>0) timer=setTimeout(settle,remaining);
        else flush();
      }
      timer=setTimeout(settle,48);
    }
    box.addEventListener('pointerdown',event=>{
      if (event.target!==box || event.button!==0 || event.pointerType!=='mouse') return;
      const x=event.clientX-box.getBoundingClientRect().left;
      if (x>=box.clientWidth && box.scrollHeight>box.clientHeight) dragging=true;
    });
    for (const type of ['pointerup','pointercancel','blur']) window.addEventListener(type,release);
    window.addEventListener('pointermove',event=>{
      if (dragging && !event.buttons) release();
    });
    function remember() {
      top=box.scrollTop;
      anchor=null;
      if (following) return;
      const bounds=box.getBoundingClientRect();
      // Rows are in vertical order. Avoid scanning the entire loaded history per wheel tick.
      let lo=0, hi=rows.length;
      while (lo<hi) {
        const mid=(lo+hi)>>>1;
        if (rows[mid].getBoundingClientRect().bottom<=bounds.top) lo=mid+1;
        else hi=mid;
      }
      const row=rows[lo];
      if (!row) return;
      const y=row.getBoundingClientRect().top;
      if (y<bounds.bottom) anchor={row,key:row.dataset.chatRow ?? row.dataset.optCard,y};
    }
    function readScroll() {
      // A render can precede the next scroll event.
      if (box.scrollTop===top) return;
      // WebKit can report a temporary zero while replacing the scroll contents.
      if (settleFrame && following && box.scrollTop===0 && !hasChatSelection(box)) return;
      const atEnd=box.scrollHeight-box.clientHeight-box.scrollTop<1;
      // Shrinking content may clamp scrollTop without any user gesture.
      if (box.scrollTop<top && atEnd) return;
      following=atEnd;
      remember();
    }
    function restore() {
      // Even writing the current offset can interrupt a native scroll gesture.
      // Adjacent tool groups may merge across pages and remove the anchor.
      let target=prepend ? prepend.offset+box.scrollHeight-prepend.height : top;
      if (following && box.scrollHeight-box.clientHeight-box.scrollTop>1 && hasChatSelection(box)) following=false;
      if (following) target=Math.max(0,box.scrollHeight-box.clientHeight);
      else if (anchor) {
        const row=anchor.row.isConnected ? anchor.row :
          box.querySelector('[data-chat-row="'+CSS.escape(anchor.key)+'"],[data-opt-card="'+CSS.escape(anchor.key)+'"]');
        if (row) target=box.scrollTop+row.getBoundingClientRect().top-anchor.y;
      }
      // WebKit truncates fractional scroll offsets on prepend.
      if (prepend) target=Math.round(target);
      if (Math.abs(target-box.scrollTop)>=0.5) box.scrollTop=target;
      remember();
    }
    const observer=new ResizeObserver(()=>{
      readScroll();
      restore();
    });
    // A stream update can arrive between wheel and the compositor's first scroll.
    // Pause immediately, leaving movement and nested scrolling to the browser.
    box.addEventListener('wheel',event=>{
      if (!event.deltaY || event.ctrlKey || event.metaKey) return;
      for (let el=event.target;el && el!==box;el=el.parentElement) {
        if (el.scrollTop>0 && /auto|scroll/.test(getComputedStyle(el).overflowY)) return;
      }
      wheelUntil=performance.now()+140;
      if (!following || event.deltaY>0 || box.scrollTop<=0) return;
      following=false;
      remember();
    },{passive:true});
    // Stay on the same visible row as the next page is prepended. A short
    // page (e.g. collapsed tools) may never generate a scroll event.
    // Leave roughly one viewport of reading time for the round trip.
    const preloadDistance=()=>Math.min(1200,Math.max(240,box.clientHeight));
    let olderFrame=0, prepend=null;
    // A short prepend can leave the restored row inside the preload zone.
    // Only a new upward movement should request the next scrollable page.
    function nearStart() {
      if (olderFrame || !box.history?.cursor) return;
      const cursor=box.history.cursor;
      olderFrame=requestAnimationFrame(()=>{
        olderFrame=0;
        if (cursor!==box.history?.cursor || !ui.inspectorOpen || dragging || !box.clientHeight || box.scrollTop>preloadDistance() ||
            (following && box.scrollHeight>box.clientHeight+1) || !box.history?.cursor ||
            box.querySelector('[data-history-edge]')==null) return;
        void fetchEarlierChat(box);
      });
    }
    box.addEventListener('scroll',()=>{
      const upward=box.scrollTop<top && top>0;
      readScroll();
      if (upward && !box.olderPending && box.scrollTop<=preloadDistance()) nearStart();
    },{passive:true});
    return box.viewport={
      hold(paint,refresh) {
        if (!dragging && !pending && !refresh) return false;
        // Continuous input or streaming must not starve the latest update.
        if (!pending && !dragging) schedule();
        pending=paint;
        return true;
      },
      before(mode) {
        if (mode) {
          cancelSettle();
          clearTimeout(timer);
          wheelUntil=0;
          dragging=false;
          pending=null;
        }
        readScroll();
        if (mode==='open' || mode==='end' || mode==='start') {
          if (mode==='open' && hasChatSelection(box)) window.getSelection().removeAllRanges();
          following=mode!=='start';
          top=box.scrollTop;
          anchor=null;
          if (!following) box.scrollTop=top=0;
          else if (mode==='open') restore();
        } else if (mode==='older') {
          prepend={height:box.scrollHeight,offset:Math.max(0,box.scrollTop)};
          following=false;
          remember();
        }
      },
      after(changed) {
        if (changed) {
          rows=box.querySelectorAll('[data-chat-row],[data-opt-card]');
          observer.disconnect();
          observer.observe(box);
          for (const row of box.children) observer.observe(row);
        }
        restore();
        prepend=null;
        if (changed && box.history?.cursor && box.scrollHeight<=box.clientHeight) nearStart();
        if (changed && following && !settleFrame) settleFrame=requestAnimationFrame(()=>{
          readScroll();
          settleFrame=0;
          if (following && ui.inspectorOpen) restore();
        });
      }
    };
  }
