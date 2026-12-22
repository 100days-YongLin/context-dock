package app.mindflow.mobile;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Intent;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.text.TextUtils;
import android.view.Gravity;
import android.view.View;
import android.view.WindowInsets;
import android.view.inputmethod.InputMethodManager;
import android.widget.*;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.OutputStream;
import java.util.Arrays;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Map;
import java.util.Set;

import static app.mindflow.mobile.WorkspaceProtocol.*;
import static app.mindflow.mobile.WorkspaceWidgets.*;

/** One approved canvas at a time. The activity owns the connection and its grant lifetime. */
public final class WorkspaceView extends FrameLayout {
    private static final int SAVE_FILE=0x4d46;
    private static final String UNCERTAIN="操作结果未确认，请先核对会话，勿重复发送。";
    private final Activity activity;
    private final LanClient lan;
    private final CloudClient cloud;
    private final Runnable exit;
    private final Handler handler=new Handler(Looper.getMainLooper());
    private final WorkspaceWidgets w;
    private final LinearLayout content, cover, bar, commands, titles, header;
    private final ScrollView approval;
    private final HorizontalScrollView suggestions;
    private final TextView title, subtitle, badge, details, guidance, notice, coverText;
    private final View headerRule;
    private final Button stop, send, back, latest, continueCodex, refresh, leaveButton, reconnect;
    private final EditText editor;
    private final WorkspaceComposer toolbar;
    private final WorkspaceImages images;
    private final View[] optionalRows;
    private boolean fittingComposer;
    private final WorkspaceOverview overview;
    private final ActiveOverview activeOverview;
    private final WorkspaceFeed feed;
    private final Map<String,LinearLayout> pendingForms=new HashMap<>();
    private final Map<String,String> drafts=new HashMap<>();
    private final Set<String> uncertain=new HashSet<>(), answered=new HashSet<>();
    private static final long POLL_MS=3500;
    private long snapshotUntil;
    private String suggestionKey="";
    private boolean checkingWrite;
    private final Object workspaceKey;
    private boolean retained,verifying;
    private final Runnable checkGrant=this::checkExpiry;
    private WorkspaceTaskState task;
    // A parallel history response stays hidden until the snapshot verifies
    // the same page, connection, task, runtime and session.
    private WorkspaceRead opening;
    private final Runnable poll=this::refresh;
    private JSONObject page,node,chat;
    private String snapshotConnection="";
    private JSONArray badgeNodes;
    private String badgeNodeId;
    private boolean activeBelow;
    private JSONArray canvasIndex;
    private final CanvasTabs canvasTabs;
    private CanvasPicker picker;
    private boolean paused=true, closed, reading, writing, downloading, follow, changing;
    private volatile int generation;
    private String formKey="", pendingFile="", pendingOwner="";
    private Uri destination;
    private WorkspaceTextFile textFile;
    private int textFileGeneration;
    private AlertDialog dialog;
    private final WorkspaceTaskMenu taskMenu;
    private final Button taskActions;
    private boolean managing;
    private boolean configuring,catalogPending,executionSupported,executionEnabled;
    private String catalogKey="",confirmedThread="";
    private boolean openCatalog,accessOnly;
    private final EngineSwitch engines=new EngineSwitch();
    private String draftSource="",draftTarget="";
    private JSONObject executionCatalog,executionControls;

    public WorkspaceView(Activity activity, LanClient client, Runnable onExit) {
        this(activity,client,null,onExit);
    }

    public WorkspaceView(Activity activity, CloudClient client, Runnable onExit) {
        this(activity,null,client,onExit);
    }

    private WorkspaceView(Activity activity, LanClient lan, CloudClient cloud, Runnable onExit) {
        super(activity);
        this.activity=activity;
        this.lan=lan;
        this.cloud=cloud;
        workspaceKey=cloud==null?null:cloud.workspaceKey();
        this.exit=onExit;
        // Cloud callbacks always run in a later main-loop turn. Overlap the
        // first snapshot with inflation. LAN can reject synchronously.
        if (cloud!=null) resume();
        w=new WorkspaceWidgets(activity);
        setBackgroundColor(w.bg);
        setSaveFromParentEnabled(false);
        content=w.box(true);
        addView(content,-1,-1);
        canvasTabs=new CanvasTabs(w,this::showPicker,this::switchCanvas);
        content.addView(canvasTabs,-1,-2);
        header=w.box(false);
        header.setBackgroundColor(w.surface);
        w.pad(header,8,7);
        back=w.button(exitLabel(),false,()->{ if (!back()) leave(); });
        ActionIcon.apply(back,cloud==null?ActionIcon.Symbol.EXIT:ActionIcon.Symbol.DEVICES);
        header.addView(back);
        titles=w.box(true);
        w.pad(titles,8,0);
        title=w.text("",16,w.fg,true);
        title.setSingleLine();
        title.setEllipsize(TextUtils.TruncateAt.END);
        subtitle=w.line("",12,w.muted,false);
        badge=w.line("",12,w.muted,true);
        LinearLayout meta=w.box(false);
        meta.setPadding(0,w.dp(3),0,0);
        LinearLayout.LayoutParams badgeParams=new LinearLayout.LayoutParams(-2,-2);
        badgeParams.setMarginEnd(w.dp(6));
        meta.addView(badge,badgeParams);
        meta.addView(subtitle,grow());
        titles.addView(title);
        titles.addView(meta);
        header.addView(titles,grow());
        stop=w.button("停止",false,this::confirmStop);
        stop.setTextColor(w.warning);
        header.addView(ActionIcon.apply(stop,ActionIcon.Symbol.STOP));
        refresh=w.button("刷新",false,this::refresh);
        header.addView(ActionIcon.apply(refresh,ActionIcon.Symbol.REFRESH));
        taskMenu=new WorkspaceTaskMenu(w,opened->{
            dialog=opened;
            opened.setOnDismissListener(d->{ if (dialog==opened) dialog=null; });
        },this::manageTask);
        taskActions=ActionIcon.apply(w.button("任务菜单",false,this::showTaskMenu),ActionIcon.Symbol.MORE);
        taskActions.setVisibility(GONE);
        header.addView(taskActions);
        content.addView(header);
        details=w.text("",12,w.muted,false);
        details.setBackgroundColor(w.surface);
        details.setLineSpacing(w.dp(3),1);
        details.setMaxLines(3);
        details.setEllipsize(TextUtils.TruncateAt.END);
        details.setPadding(w.dp(16),0,w.dp(16),w.dp(8));
        content.addView(details);
        headerRule=new View(activity);
        headerRule.setBackgroundColor(w.border);
        content.addView(headerRule,-1,Math.max(1,w.dp(1)));
        guidance=w.text("",13,w.warning,false);
        w.pad(guidance,16,6);
        content.addView(guidance);
        overview=new WorkspaceOverview(w,this::open);
        feed=new WorkspaceFeed(w,this::open,this::chooseFile);
        feed.pictures.reader=this::api;
        FrameLayout body=new FrameLayout(activity);
        body.addView(overview,-1,-1);
        activeOverview=new ActiveOverview(w,canvasTabs,this::showActive,
            target->switchCanvas(target.pageId,target),this::switchCanvas);
        overview.addView(activeOverview.singleEntry,0,new LinearLayout.LayoutParams(-1,w.dp(48)));
        body.addView(activeOverview,-1,-1);
        body.addView(feed.list,-1,-1);
        latest=w.button("↓ 最新",false,feed::latest);
        latest.setVisibility(GONE);
        LayoutParams jump=new LayoutParams(-2,-2,Gravity.BOTTOM|Gravity.END);
        jump.setMargins(0,0,w.dp(12),w.dp(8));
        body.addView(latest,jump);
        feed.list.setOnScrollChangeListener((v,x,y,ox,oy)->updateJump());
        feed.list.setOnScrollListener(new AbsListView.OnScrollListener(){
            public void onScrollStateChanged(AbsListView v,int state) { updateJump(); }
            public void onScroll(AbsListView v,int first,int count,int total) { updateJump(); }
        });
        content.addView(body,new LinearLayout.LayoutParams(-1,0,1));
        notice=w.text("",13,w.muted,false);
        notice.setVisibility(GONE);
        notice.setGravity(Gravity.CENTER);
        w.pad(notice,12,5);
        content.addView(notice);
        approval=new ScrollView(activity) {
            @Override protected void onMeasure(int width,int height) {
                int limit=Math.max(w.dp(80),WorkspaceView.this.getHeight()*2/5);
                super.onMeasure(width,MeasureSpec.makeMeasureSpec(limit,MeasureSpec.AT_MOST));
            }
        };
        approval.setBackgroundColor(w.surface);
        content.addView(approval,-1,-2);
        suggestions=new HorizontalScrollView(activity);
        commands=w.box(false);
        suggestions.addView(commands);
        content.addView(suggestions,-1,-2);
        bar=w.box(true);
        bar.setBackgroundColor(w.surface);
        w.pad(bar,10,5);
        editor=w.editor("输入消息",this::edited);
        editor.setMaxLines(3);
        send=w.button("发送",true,this::sendMessage);
        toolbar=new WorkspaceComposer(w,editor,send,this::showAccessInfo,this::pickTextFile);
        toolbar.bindStop(stop);
        toolbar.bindQueue(this::changeQueue,this::emptyForWithdrawal);
        images=new WorkspaceImages(w,this::updateSend,this::status);
        continueCodex=w.button("用 Codex 继续",true,this::showExecution);
        continueCodex.setVisibility(GONE);
        bar.addView(continueCodex,-1,-2);
        bar.addView(toolbar.queueTray(),-1,-2);
        bar.addView(images.tray(),-1,-2);
        bar.addView(editor,-1,-2);
        bar.addView(toolbar,-1,-2);
        content.addView(bar,-1,-2);
        optionalRows=new View[]{continueCodex,images.tray(),notice,guidance,suggestions,toolbar.queueTray(),header,canvasTabs};
        cover=w.box(true);
        cover.setGravity(Gravity.CENTER);
        w.pad(cover,28,14);
        coverText=w.text("正在核对连接…",16,w.fg,true);
        coverText.setGravity(Gravity.CENTER);
        w.pad(coverText,0,16);
        cover.addView(coverText);
        LinearLayout actions=w.box(false);
        actions.addView(leaveButton=w.button(exitLabel(),false,this::leave));
        actions.addView(reconnect=w.button("重新连接",true,this::refresh));
        cover.addView(actions,-2,-2);
        addView(cover,-1,-1);
        content.setVisibility(GONE);
        if (cloud==null) resume();
    }

    // Repaint in place. Do not run paintControls, resume, poll or rebind a session here.
    void refreshTheme(boolean dark) {
        boolean warning=details.getCurrentTextColor()==w.warning;
        w.palette(dark);
        setBackgroundColor(w.bg);
        content.setBackgroundColor(node==null?w.bg:w.surface);
        header.setBackgroundColor(w.surface);
        headerRule.setBackgroundColor(w.border);
        approval.setBackgroundColor(w.surface);
        title.setTextColor(w.fg);
        subtitle.setTextColor(node==null && canvasIndex!=null?w.accent:w.muted);
        details.setBackgroundColor(w.surface);
        details.setTextColor(warning?w.warning:w.muted);
        guidance.setTextColor(w.warning);
        notice.setTextColor(w.muted);
        coverText.setTextColor(w.fg);
        w.refreshBadge(badge);
        for (Button b:new Button[]{back,stop,refresh,taskActions,leaveButton,latest}) w.style(b,false);
        stop.setTextColor(w.warning);
        ActionIcon.apply(stop,ActionIcon.Symbol.STOP);
        ActionIcon.apply(refresh,ActionIcon.Symbol.REFRESH);
        ActionIcon.apply(taskActions,ActionIcon.Symbol.MORE);
        ActionIcon.apply(back,node!=null?ActionIcon.Symbol.BACK:cloud==null?ActionIcon.Symbol.EXIT:ActionIcon.Symbol.DEVICES);
        w.style(continueCodex,true);
        w.style(reconnect,true);
        for (int i=0;i<commands.getChildCount();i++) w.style((Button)commands.getChildAt(i),false);
        for (LinearLayout form:pendingForms.values()) w.refreshForm(form);
        toolbar.refreshTheme();
        images.refreshTheme();
        canvasTabs.refreshTheme();
        if (picker!=null) picker.refreshTheme();
        overview.refreshTheme();
        activeOverview.refreshTheme();
        feed.notifyDataSetChanged();
    }

    // MainActivity consumes the insets at the root. Read them there, including
    // on tall screens where resize alone still leaves room for both tracks.
    private boolean keyboardVisible() {
        WindowInsets insets=getRootWindowInsets();
        if (insets==null) return false;
        if (android.os.Build.VERSION.SDK_INT>=30)
            return insets.isVisible(WindowInsets.Type.ime());
        return insets.getSystemWindowInsetBottom()-insets.getStableInsetBottom()>w.dp(72);
    }

    @Override protected void onMeasure(int widthSpec,int heightSpec) {
        if (canvasIndex!=null)
            canvasTabs.setVisibility(node!=null && keyboardVisible()?GONE:VISIBLE);
        // adjustResize can leave only a few hundred dp above the keyboard.
        // Scroll the draft internally before sacrificing the action row.
        int height=MeasureSpec.getSize(heightSpec);
        boolean shortWindow=MeasureSpec.getMode(heightSpec)!=MeasureSpec.UNSPECIFIED && height<w.dp(410);
        int lines=shortWindow?(height<w.dp(350)?1:2):3;
        if (editor.getMaxLines()!=lines) editor.setMaxLines(lines);
        if (node!=null && task!=null && bar.getVisibility()==VISIBLE)
            details.setVisibility(shortWindow || details.length()==0?GONE:VISIBLE);
        fitComposer(shortWindow && node!=null && bar.getVisibility()==VISIBLE,
            MeasureSpec.getSize(widthSpec),height);
        super.onMeasure(widthSpec,heightSpec);
    }

    // Allocate the editor and action row first. A tray may be rebound while the
    // IME is open, so keep its logical visibility and only constrain its height.
    private void fitComposer(boolean limited,int width,int height) {
        if (!limited && !fittingComposer) return;
        fittingComposer=limited;
        int inner=width;
        int remaining=Integer.MAX_VALUE;
        if (limited) {
            LinearLayout.LayoutParams margins=(LinearLayout.LayoutParams)bar.getLayoutParams();
            inner=Math.max(0,width-margins.leftMargin-margins.rightMargin
                -bar.getPaddingLeft()-bar.getPaddingRight());
            remaining=height-margins.topMargin-margins.bottomMargin-bar.getPaddingTop()
                -bar.getPaddingBottom()-headerRule.getLayoutParams().height
                -naturalHeight(editor,inner)-naturalHeight(toolbar,inner);
        }
        // Keep the header attached so the toolbar can still forward Stop.
        for (View row:optionalRows) {
            int need=limited && row.getVisibility()!=GONE
                ?naturalHeight(row,row.getParent()==bar?inner:width):0;
            boolean collapse=need>0 && need>remaining;
            if (!collapse) remaining-=need;
            int target=collapse?0:LinearLayout.LayoutParams.WRAP_CONTENT;
            if (row.getLayoutParams().height==target) continue;
            row.getLayoutParams().height=target;
            row.setImportantForAccessibility(collapse?IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
                :IMPORTANT_FOR_ACCESSIBILITY_AUTO);
            if (row==header || row==canvasTabs) ((LinearLayout)row).setDescendantFocusability(collapse?FOCUS_BLOCK_DESCENDANTS:FOCUS_BEFORE_DESCENDANTS);
        }
    }

    private static int naturalHeight(View view,int width) {
        view.measure(MeasureSpec.makeMeasureSpec(width,MeasureSpec.EXACTLY),
            MeasureSpec.makeMeasureSpec(0,MeasureSpec.UNSPECIFIED));
        return view.getMeasuredHeight();
    }

    private void updateJump() {
        latest.setVisibility(node!=null && feed.list.canScrollVertically(1)?VISIBLE:GONE);
    }

    private void hideKeyboard() {
        InputMethodManager ime=activity.getSystemService(InputMethodManager.class);
        if (ime!=null) ime.hideSoftInputFromWindow(getWindowToken(),0);
        clearFocus();
    }

    private void mask(String text) {
        feed.clearHistory();
        images.dismiss();
        retained=false;
        if (node!=null && task==null) feed.clear();
        if (textFile!=null && textFile.active() && !textFile.awaitingPicker()) {
            textFile.cancel();
            status("连接状态已变化，请重新选择文本文件。");
        }
        hideKeyboard();
        if (dialog!=null) dialog.dismiss();
        dismissPicker();
        coverText.setText(text);
        content.setVisibility(GONE);
        cover.setVisibility(VISIBLE);
    }

    private String exitLabel() {
        return cloud==null?"退出":"电脑列表";
    }

    private void leave() {
        if (closed) return;
        close();
        exit.run();
    }

    public boolean back() {
        if (picker!=null) { dismissPicker(); return true; }
        if (closed || cover.getVisibility()==VISIBLE) return false;
        if (node==null) {
            if (!activeOverview.selected) return false;
            activeOverview.select(false);
            paintNavigation();
            return true;
        }
        if (writing || configuring || managing || downloading) { status("操作处理中，请稍候。"); return true; }
        open(null);
        return true;
    }

    public void pause() {
        if (paused || closed) return;
        feed.clearHistory();
        images.dismiss();
        // Keep the mounted hierarchy (including the ListView anchor), never a
        // screen bitmap. Only previously verified, visible content qualifies.
        retained=page!=null && content.getVisibility()==VISIBLE && cover.getVisibility()!=VISIBLE
            && (node==null || (task!=null && (!task.unavailable || handoff(node) || historical(node)) && !str(node,"orcaSessionId").isEmpty()))
            && (cloud==null || cloud.canRetain(workspaceKey,str(page,"id")))
            && pendingFile.isEmpty() && (textFile==null || !textFile.active());
        if (managing) {
            managing=false;
            status("任务变更结果未确认，请恢复后核对。");
        }
        if (configuring) status("执行设置结果未确认，请恢复后核对。");
        configuring=catalogPending=openCatalog=false;
        confirmedThread="";
        draftSource=draftTarget="";
        clearExecution();
        if (writing) {
            // A lost reply requires explicit confirmation before resubmission.
            if (pendingForms.containsKey(owner())) answered.remove(formKey);
            uncertain.add(owner());
            status(UNCERTAIN);
            editor.setEnabled(true);
        }
        if (downloading) status("领取中断，请核对保存结果。");
        generation++;
        handler.removeCallbacks(poll);
        opening=null;
        snapshotUntil=0;
        paused=true;
        if (cloud!=null) cloud.pauseWorkspace();
        reading=writing=downloading=false;
        if (retained) {
            content.setVisibility(INVISIBLE);
            hideKeyboard();
            if (dialog!=null) dialog.dismiss();
            toolbar.dismiss();
        } else mask("正在核对连接…");
    }

    public void resume() {
        if (closed || !paused) return;
        paused=false;
        verifying=page!=null;
        if (cloud!=null) {
            if (verifying && (workspaceKey!=cloud.workspaceKey() || cloud.username().isEmpty()
                    || !cloud.hasSelection())) { leave(); return; }
            cloud.resumeWorkspace(verifying);
            if (verifying) checkExpiry();
            if (closed) return;
        }
        if (retained && (cloud==null || cloud.canRetain(workspaceKey,str(page,"id")))) {
            // MainActivity also masks the whole root while backgrounded. No
            // relayout or transcript replacement is needed on foregrounding.
            content.setVisibility(VISIBLE);
            if (node!=null) {
                checkingWrite=true;
                enable(stop,false);
                if (approval.getVisibility()==VISIBLE) approval.setVisibility(INVISIBLE);
                setLabel(send,"同步中");
                updateSend();
            }
        } else if (retained) mask("正在核对连接…");
        retained=false;
        refresh(true);
    }

    private void checkExpiry() {
        handler.removeCallbacks(checkGrant);
        if (closed || cloud==null) return;
        long remaining=cloud.grantRemaining();
        if (remaining>0 && workspaceKey==cloud.workspaceKey()) {
            handler.postDelayed(checkGrant,remaining);
        } else if (paused) close();
        else leave();
    }

    public void close() {
        if (closed) return;
        if (textFile!=null) textFile.cancel();
        pause();
        closed=true;
        images.close();
        feed.pictures.close();
        handler.removeCallbacks(checkGrant);
        overview.clear();
        pendingForms.clear();
        drafts.clear();
        uncertain.clear();
        writes.prune("");
        answered.clear();
        clearFile();
        node=chat=page=null;
        badgeNodes=null;
        canvasIndex=null;
        activeOverview.submit(null,null,null);
        canvasTabs.clear();
        feed.clear();
        editor.setText("");
        approval.removeAllViews();
        removeAllViews();
    }

    private static String scope(String pageId) {
        return pageId.length()+":"+pageId+":";
    }

    private String owner() {
        return owner(page,node);
    }

    private static String owner(JSONObject page,JSONObject node) {
        return scope(str(page,"id"))+scope(str(node,"id"))+scope(str(node,"runtime"))
            +scope(handoff(node)?"handoff:"+executionWorker(node):"host:"+str(node,"host"))
            +scope(str(node,"agent"))+scope(str(node,"planId"))+scope(str(node,"orcaSessionId"));
    }

    private boolean canNavigateCanvases() {
        if (closed || paused || verifying || cover.getVisibility()==VISIBLE ||
                (canvasIndex==null && !activeOverview.singleAvailable()) ||
                (cloud!=null && (cloud.workspaceKey()!=workspaceKey || !cloud.hasSelection() || cloud.grantRemaining()==0)) ||
                (canvasIndex!=null && !cloud.canRetain(workspaceKey,str(page,"id"))) ||
                (picker==null && content.getVisibility()!=VISIBLE)) return false;
        if (writing || checkingWrite || configuring || managing || downloading || !pendingFile.isEmpty()
                || images.busy() || (textFile!=null && textFile.active())) {
            Toast.makeText(activity,"操作处理中，请稍后切换画布。",Toast.LENGTH_SHORT).show();
            return false;
        }
        return true;
    }

    private void showPicker() {
        if (canvasIndex==null || picker!=null || !canNavigateCanvases()) return;
        hideKeyboard();
        toolbar.dismiss();
        picker=new CanvasPicker(w,this::dismissPicker,this::switchCanvas);
        picker.update(canvasIndex,str(page,"id"));
        content.setVisibility(GONE);
        addView(picker,-1,-1);
        picker.requestFocus();
    }

    private void dismissPicker() {
        if (picker==null) return;
        hideKeyboard();
        removeView(picker);
        picker=null;
        content.setVisibility(VISIBLE);
    }

    private void showActive() {
        if (!canNavigateCanvases() || picker!=null) return;
        if (node==null && activeOverview.selected) return;
        activeOverview.select(true);
        if (node!=null) open(null);
        else {
            status("");
            paintNavigation();
        }
    }

    private void paintNavigation() {
        paint();
        if (reading) return;
        long remaining=snapshotUntil-android.os.SystemClock.elapsedRealtime();
        if (remaining<=0) refresh();
        else schedule(remaining);
    }

    private void switchCanvas(String id) { switchCanvas(id,null); }

    private void switchCanvas(String id,ActiveTasks.Task target) {
        boolean local=canvasIndex==null;
        if (!canNavigateCanvases()) return;
        if (local ? !id.equals(str(page,"id")) : find(canvasIndex,id)==null) return;
        if (target==null && id.equals(str(page,"id"))) {
            dismissPicker();
            if (activeOverview.selected) {
                activeOverview.select(false);
                if (node!=null) open(null);
                else paintNavigation();
            }
            return;
        }
        int token=++generation;
        handler.removeCallbacks(poll);
        opening=null;
        catalogPending=openCatalog=false;
        clearExecution();
        toolbar.dismiss();
        reading=true;
        mask(local?"正在核对任务…":"正在切换画布…");
        LanClient.Callback<JSONObject> reply=(snap,error)->{
            if (token!=generation) return;
            if (error!=null || snap==null) {
                reading=false;
                Toast.makeText(activity,error!=null?error:"未能核对画布，正在重试。",Toast.LENGTH_LONG).show();
                refresh();
                return;
            }
            if (target==null) activeOverview.select(false);
            // Revalidate same-page taps without resetting that canvas's map and list.
            applySnapshot(snap,target!=null && id.equals(str(page,"id"))?"":id);
            if (target!=null && !closed && !paused && node==null && activeOverview.selected) {
                JSONObject actual=activeOverview.resolve(target,page);
                if (actual!=null) open(actual);
                else status("任务或会话已变化，请刷新总览后重新选择。");
            }
        };
        if (local) api("mindflow.getSnapshot",new JSONObject(),reply);
        else cloud.switchCanvas(id,cloudReply(reply));
    }

    private void open(JSONObject next) {
        if (paused || closed || writing || downloading || picker!=null) return;
        if (next!=null && (verifying || node!=null || content.getVisibility()!=VISIBLE)) return;
        if (next!=null) {
            // A tap can be delivered from a row retained across overview polls.
            JSONObject current=find(array(page,"nodes"),str(next,"id"));
            if (current==null || !owner(page,current).equals(owner(page,next))) {
                status("任务或会话已变化，请重新选择。");
                refresh();
                return;
            }
            next=current;
        }
        boolean bound=next!=null && !str(next,"orcaSessionId").isEmpty()
            && str(next,"planId").isEmpty();
        boolean polling=next!=null && reading && node==null;
        boolean superseded=polling && bound && (cloud!=null?cloud.supersedeOverview():lan.supersedeOverview());
        boolean join=polling && !superseded;
        if (!join) generation++;
        configuring=catalogPending=openCatalog=false;
        confirmedThread="";
        draftSource=draftTarget="";
        clearExecution();
        if (dialog!=null) dialog.dismiss();
        opening=null;
        reading=join;
        hideKeyboard();
        node=next;
        task=null;
        editor.setEnabled(true);
        suggestionKey="";
        checkingWrite=false;
        chat=null;
        follow=true;
        formKey="";
        approval.removeAllViews();
        feed.clear();
        restoreDraft();
        status("");
        if (node==null) {
            paint();
            // Returning does not extend freshness. Keep the original deadline.
            long remaining=snapshotUntil-android.os.SystemClock.elapsedRealtime();
            if (!verifying && remaining>0 && pendingFile.isEmpty()) {
                schedule(remaining);
                return;
            }
        } else {
            JSONObject preview=null;
            if (bound && pendingFile.isEmpty() && !uncertain.contains(owner()))
                preview=cloud!=null?cloud.preview(page,node):lan.preview(page,node);
            if (bound) paint(true,preview);
            else mask("正在读取对话…");
            // A bound readChat verifies page, task and session on both transports.
            if (join) return; // Existing snapshot will resolve the selected task.
            if (bound && (superseded || android.os.SystemClock.elapsedRealtime()<snapshotUntil)) {
                handler.removeCallbacks(poll);
                reading=true;
                readHistory(node,true);
                return;
            }
        }
        // An expired overview still needs a fresh snapshot. For a pinned
        // selection overlap the two reads using the same gate as resume.
        refresh(bound);
    }

    private void status(String text) {
        notice.setText(text);
        notice.setVisibility(text.isEmpty()?GONE:VISIBLE);
    }

    private void schedule() { schedule(POLL_MS); }

    private void schedule(long remaining) {
        handler.removeCallbacks(poll);
        if (closed || paused) return;
        boolean live=node==null?activeOverview.fastPoll(page):task!=null && (task.running || task.count>0);
        handler.postDelayed(poll,live && content.getVisibility()==VISIBLE?Math.min(1800,remaining):remaining);
    }

    // CloudClient clears credentials before delivering a 401. Check the account
    // before treating an error as a transient outage or an uncertain write.
    private <T> LanClient.Callback<T> cloudReply(LanClient.Callback<T> callback) {
        int expected=generation;
        return (value,error)->{
            if (closed || paused) return;
            if (cloud.username().isEmpty() || !cloud.hasSelection() || workspaceKey!=cloud.workspaceKey()) {
                if (error!=null) Toast.makeText(activity,"连接已失效，请重新选择电脑或登录。",Toast.LENGTH_LONG).show();
                leave();
                return;
            }
            // A superseded read can still invalidate the grant and cancel a write.
            if (generation==expected) callback.complete(value,error);
        };
    }

    private void api(String name,JSONObject input,LanClient.Callback<JSONObject> callback) {
        if (cloud==null) lan.api(name,input,callback);
        else {
            int token=generation;
            cloud.api(name,input,()->{
                // A user action may have superseded this background read.
                if (closed || paused || token!=generation) return false;
                opening=null; // A recovered device must supply its own history.
                mask("连接中断，正在核对原电脑和画布…");
                return true;
            },cloudReply(callback));
        }
    }

    private void fetchFile(JSONObject input,LanClient.Callback<byte[]> callback) {
        if (cloud==null) lan.download(input,callback);
        else cloud.download(input,cloudReply(callback));
    }

    private void disconnected() {
        opening=null;
        reading=false;
        String hint=cloud==null?"请检查电脑和局域网。":"请检查网络和原电脑的登录状态。";
        mask((uncertain.contains(owner())?UNCERTAIN+"\n":"")+"连接中断，正在重试。"+hint);
        schedule();
    }

    private void refresh() { refresh(false); }

    private void refresh(boolean overlapHistory) {
        if (closed || paused || reading || managing || writing || downloading) return;
        handler.removeCallbacks(poll);
        reading=true;
        int token=generation;
        api("mindflow.getSnapshot",new JSONObject(),(snap,error)->{
            if (token!=generation) return;
            if (error!=null || snap==null) { disconnected(); return; }
            applySnapshot(snap,"");
        });
        // Files, writes and unpinned legacy sessions stay serial.
        if (overlapHistory && cloud!=null && cloud.pinnedWorkspace() && node!=null
                && pendingFile.isEmpty() && !uncertain.contains(owner())
                && !str(node,"orcaSessionId").isEmpty() && str(node,"planId").isEmpty()) {
            WorkspaceRead read=new WorkspaceRead(this::finishHistory);
            opening=read;
            api("mindflow.readChat",target(page,node),(history,error)->{
                if (opening!=read) return;
                if (verifying && snapshotUntil==0 && content.getVisibility()==VISIBLE) {
                    if (error!=null || history==null ||
                            !str(node,"orcaSessionId").equals(str(history,"orcaSessionId"))) {
                        mask("正在核对原会话…");
                    } else if (transcriptReplaced(history)) {
                        // Preserve the anchor, but don't display either version
                        // of conflicting history before its binding is verified.
                        feed.list.setVisibility(INVISIBLE);
                        latest.setVisibility(GONE);
                    }
                }
                read.history(history,error);
            });
        }
    }

    private boolean transcriptReplaced(JSONObject history) {
        // Appending messages, extending a streamed answer or dropping the
        // start of the mobile window is normal. Rewriting an ordinal is not.
        Map<Long,JSONObject> previous=new HashMap<>();
        JSONArray entries=array(chat,"entries");
        for (int i=0;i<entries.length();i++) {
            JSONObject row=entries.optJSONObject(i);
            if (row!=null && row.optLong("ordinal",-1)>=0 && !"progress".equals(str(row,"kind")))
                previous.put(row.optLong("ordinal"),row);
        }
        JSONArray incoming=array(history,"entries");
        for (int i=0;i<incoming.length();i++) {
            JSONObject row=incoming.optJSONObject(i);
            if (row==null || "progress".equals(str(row,"kind"))) continue;
            JSONObject old=previous.get(row.optLong("ordinal",-1));
            if (old!=null && (!str(old,"role").equals(str(row,"role")) ||
                    !str(row,"text").startsWith(str(old,"text")))) return true;
        }
        return false;
    }

    private void applySnapshot(JSONObject snap,String requested) {
        JSONArray pages=array(snap,"pages");
        JSONObject current=pages.optJSONObject(0);
        String id=str(current,"id"), previous=str(page,"id");
        boolean all=cloud!=null && Boolean.TRUE.equals(snap.opt("allPages"));
        JSONArray index=all?snap.optJSONArray("canvasIndex"):null;
        boolean switched=!requested.isEmpty();
        String expected=switched?requested:previous;
        // A deleted selection must never silently redirect an open conversation.
        if (pages.length()!=1 || id.isEmpty() || (page!=null && all!=(canvasIndex!=null)) ||
                (all && (index==null || !id.equals(str(snap,"activePageId")) || find(index,id)==null)) ||
                (!expected.isEmpty() && !expected.equals(id))) {
            leave();
            return;
        }
        if (canvasIndex!=null) pruneRemoved(index);
        canvasIndex=index;
        JSONArray canvasGroups=all?snap.optJSONArray("canvasGroups"):null;
        JSONArray tabs=CanvasDirectory.tabs(canvasIndex,canvasGroups);
        canvasTabs.submit(tabs,id);
        activeOverview.submit(tabs,snap.optJSONObject("activeOverview"),current);
        snapshotConnection=str(snap,"connectionId");
        executionSupported=Boolean.TRUE.equals(snap.opt("canConfigureExecution"));
        page=current;
        if (switched) {
            generation++;
            dismissPicker();
            clearFile();
            node=chat=null;
            task=null;
            draftSource=draftTarget=confirmedThread="";
            formKey="";
            restoreDraft();
            approval.removeAllViews();
            commands.removeAllViews();
            suggestionKey="";
            overview.clear();
            feed.clear();
            status("");
        }
        snapshotUntil=android.os.SystemClock.elapsedRealtime()+POLL_MS;
        if (node==null) { completeRead(null,null); return; }
        JSONObject next=find(array(page,"nodes"),str(node,"id"));
        String sid=str(node,"orcaSessionId");
        // Only an acknowledged handoff may keep this card open across a SID change.
        if (!confirmedThread.isEmpty()) {
            boolean bound=confirmedThread.equals(str(next,"orcaSessionId")) && EngineSwitch.thread(node,next,sid);
            confirmedThread="";
            if (bound) {
                engines.forget(page,node);
                clearExecution();
                pendingForms.remove(owner());
                clearFile();
                feed.clear();
                chat=null;
                task=null;
                node=next;
                restoreDraft();
                status("");
                paint(true,null);
                readHistory(next,false);
                return;
            }
        }
        // Cancellation can race the first send. Recover only on the exact
        // original owner, keeping the failed choice locked against fallback.
        if (handoff(node) && node.has("executionAgent") && next!=null && !handoff(next)
                && sid.equals(str(next,"orcaSessionId")) && !unconfirmed(next)) {
            EngineSwitch.Choice choice=engines.choice(page,node);
            if (choice!=null && choice.confirmed && choice.matches(node) && choice.source.equals(owner(page,next))
                    && !drafts.containsKey(choice.source) && images.moveDraft(owner(),choice.source)) {
                if (drafts.containsKey(owner())) drafts.put(choice.source,drafts.remove(owner()));
                if (uncertain.remove(owner())) uncertain.add(choice.source);
            }
        }
        // Move local drafts only to our exact, freshly projected target. An
        // absent or bad write receipt still locks sending until reconfigured.
        if (!draftSource.isEmpty() && next!=null) {
            EngineSwitch.Choice choice=engines.choice(page,node);
            if (choice!=null && choice.matches(next) && choice.source.equals(owner()) && draftSource.equals(owner())
                    && sid.equals(str(next,"orcaSessionId")) && !draftSource.equals(owner(page,next))
                    && !drafts.containsKey(owner(page,next)) && images.moveDraft(draftSource,owner(page,next))) {
                draftTarget=owner(page,next);
                if (drafts.containsKey(draftSource)) drafts.put(draftTarget,drafts.remove(draftSource));
                if (uncertain.remove(draftSource)) uncertain.add(draftTarget);
            } else if (choice==null && handoff(next) && !unconfirmed(next) && draftSource.equals(owner())
                    && draftTarget.equals(owner(page,next)) && !drafts.containsKey(draftTarget)
                    && drafts.containsKey(draftSource) && !images.any()) {
                drafts.put(draftTarget,drafts.remove(draftSource));
            }
            draftSource=draftTarget="";
        }
        if (next!=null && !sid.isEmpty() && sid.equals(str(next,"orcaSessionId"))
                && (handoff(node) || handoff(next)) && !owner().equals(owner(page,next))
                && str(next,"planId").isEmpty() && str(node,"planId").isEmpty()) {
            clearExecution();
            if (dialog!=null) dialog.dismiss();
            node=next;
            restoreDraft();
        }
        // A host label is not an authorization grant. A change is enough to
        // invalidate the visible composer, even if both hosts report the same SID.
        if (next!=null && !handoff(node) && !handoff(next)
                && !str(node,"host").equals(str(next,"host")) && sid.equals(str(next,"orcaSessionId"))) {
            clearFile();
            if (textFile!=null) textFile.cancel();
            if (!verifyWorkspace()) return;
            open(null);
            status("执行设备信息已变化，请重新选择任务。");
            return;
        }
        if (next==null || (!sid.isEmpty() && !sid.equals(str(next,"orcaSessionId"))) ||
                !str(node,"runtime").equals(str(next,"runtime")) ||
                !str(node,"agent").equals(str(next,"agent")) ||
                !str(node,"planId").equals(str(next,"planId"))) {
            // Keep only a local, never-verified early draft under its original
            // key. A foreground revalidation must purge the previous session.
            if (verifying || task!=null || next==null) { drafts.remove(owner()); images.discard(); }
            pendingForms.remove(owner());
            if (textFile!=null) textFile.cancel();
            clearFile();
            if (!verifyWorkspace()) return;
            open(null);
            status("任务或会话已变化，请重新选择。");
            return;
        }
        feed.verifyHistory(next);
        String session=str(next,"orcaSessionId");
        if (session.isEmpty() || !str(next,"planId").isEmpty()) { opening=null; completeRead(next,null); return; }
        // Apply new restrictions before waiting for history. Never reveal a masked
        // workspace or carry a question over to a new session.
        if (!session.equals(sid)) mask("正在核对新会话…");
        else if (!verifying && task!=null && content.getVisibility()==VISIBLE) {
            node=next;
            paintControls();
        }
        if (opening!=null) opening.verified(next);
        else readHistory(next,false);
    }

    private void readHistory(JSONObject next,boolean fromList) {
        int token=generation;
        String session=str(next,"orcaSessionId");
        api("mindflow.readChat",target(page,next),(history,problem)->{
            if (token!=generation) return;
            if (fromList && (problem!=null || history==null || !session.equals(str(history,"orcaSessionId")))) {
                mask("正在重新核对会话…");
                reading=false;
                refresh();
                return;
            }
            finishHistory(next,history,problem);
        });
    }

    private void finishHistory(JSONObject next,JSONObject history,String problem) {
        opening=null;
        String session=str(next,"orcaSessionId");
        if ((problem!=null || history==null) && (historical(next) || !guidance(next,str(next,"liveState")).isEmpty())) {
            try {
                completeRead(next,new JSONObject().put("unavailable",true).put("state",str(next,"liveState")));
            } catch (JSONException e) { disconnected(); }
            return;
        }
        if (problem!=null || history==null || !session.equals(str(history,"orcaSessionId"))) {
            disconnected();
            return;
        }
        completeRead(next,history);
    }

    private void pruneRemoved(JSONArray index) {
        Set<String> kept=new HashSet<>();
        for (int i=0;i<index.length();i++) kept.add(str(index.optJSONObject(i),"id"));
        for (int i=0;i<canvasIndex.length();i++) {
            String old=str(canvasIndex.optJSONObject(i),"id");
            if (kept.contains(old)) continue;
            String prefix=scope(old);
            images.prune(prefix);
            drafts.keySet().removeIf(key->key.startsWith(prefix));
            pendingForms.keySet().removeIf(key->key.startsWith(prefix));
            uncertain.removeIf(key->key.startsWith(prefix));
            writes.prune(prefix);
            answered.removeIf(key->key.startsWith(prefix));
        }
    }

    private void restoreDraft() {
        images.bind(node==null?"":owner(),false);
        toolbar.bindImages(false,null);
        changing=true;
        editor.setText(drafts.get(owner()));
        editor.setSelection(editor.length());
        changing=false;
    }

    private boolean verifyWorkspace() {
        if (cloud!=null) {
            if (!cloud.verifyView(workspaceKey,str(page,"id"))) { leave(); return false; }
            checkExpiry();
            if (closed) return false;
        }
        verifying=false;
        return true;
    }

    private void completeRead(JSONObject next,JSONObject history) {
        if (!verifyWorkspace()) return;
        String previous=owner();
        node=next;
        if (!previous.equals(owner())) {
            // An unbound task may have been started by another device.
            // Its new session must not inherit a locally composed message.
            restoreDraft();
            if (uncertain.contains(previous)) uncertain.add(owner());
        }
        reading=false;
        checkingWrite=configuring;
        chat=history;
        paint();
        schedule();
        if (canConfigure() && !executionKey().equals(catalogKey)) loadExecution(false);
        if (!writing && !configuring && (!handoff(node) || !catalogPending)) editor.setEnabled(true);
        if (!handoff(node) || !catalogPending) images.verified(canPickImages());
        if (destination!=null) download();
        if (textFile!=null && textFile.waitingForGrant()) importTextFile();
    }

    private boolean active() {
        return task!=null && busy(task.state);
    }

    private String questionKey(JSONObject question) {
        return owner()+"\n"+str(question,"id")+"\n"+question.optLong("ordinal",-1);
    }

    private void paint() { paint(false,null); }

    // Preview text goes only to the feed. Leave chat and task unset until
    // finishHistory verifies the session, including during a snapshot poll.
    private void paint(boolean syncing,JSONObject preview) {
        cover.setVisibility(GONE);
        content.setVisibility(picker==null?VISIBLE:GONE);
        boolean tasks=node==null;
        content.setBackgroundColor(tasks?w.bg:w.surface);
        headerRule.setVisibility(tasks?GONE:VISIBLE);
        boolean dashboard=tasks && activeOverview.selected;
        activeOverview.display(dashboard);
        boolean selectable=tasks && canvasIndex!=null && !dashboard;
        titles.setOnClickListener(selectable?v->showPicker():null);
        titles.setClickable(selectable);
        titles.setFocusable(selectable);
        subtitle.setTextColor(selectable?w.accent:w.muted);
        if (picker!=null) picker.update(canvasIndex,str(page,"id"));
        String navigation=tasks && !dashboard?exitLabel():"返回";
        if (!navigation.contentEquals(back.getText())) {
            back.setText(navigation);
            ActionIcon.apply(back,!tasks || dashboard?ActionIcon.Symbol.BACK:
                cloud==null?ActionIcon.Symbol.EXIT:ActionIcon.Symbol.DEVICES);
        }
        setLabel(title,dashboard?"活跃总览":str(tasks?page:node,"title"));
        feed.list.setVisibility(tasks?GONE:VISIBLE);
        if (tasks) {
            badgeNodes=null;
            if (dashboard) overview.setVisibility(GONE);
            else overview.submit(page);
        }
        else {
            overview.setVisibility(GONE);
            feed.bindHistory(owner(),page,node,syncing?null:chat,generation);
            if (!syncing || preview!=null) feed.show(page,node,syncing?preview:chat,follow);
        }
        follow=false;
        updateJump();
        if (tasks || syncing) {
            taskActions.setVisibility(GONE);
            badge.setVisibility(GONE);
            subtitle.setTooltipText(null);
            setLabel(subtitle,dashboard?activeOverview.subtitle():syncing?(preview==null?"正在同步对话…":"近期消息 · 正在同步…"):
                (selectable?"切换画布 ▾":"当前画布")+"  ·  "+array(page,"nodes").length()+" 个任务");
            for (View v : new View[]{stop,suggestions,approval,guidance,details}) v.setVisibility(GONE);
            boolean draft=syncing && str(node,"planId").isEmpty();
            continueCodex.setVisibility(GONE);
            send.setVisibility(VISIBLE);
            bar.setVisibility(draft?VISIBLE:GONE);
            if (draft) {
                editor.setHint("可先写草稿，核验后发送");
                send.setText("同步中");
                enable(send,false);
                toolbar.bind(owner(),node,java.util.Collections.emptyList(),false,"",false,false);
            }
            return;
        }
        paintControls();
    }

    private static void setLabel(TextView view,String value) {
        if (!TextUtils.equals(view.getText(),value)) view.setText(value);
    }

    // Use the same descendant rules as the map, including extra parents and cycles.
    // Snapshot and history can repaint the same task. Retain only the result.
    private boolean waitingForChildren() {
        if (!"done".equals(task.state) || !"done".equals(str(node,"liveState"))) return false;
        JSONArray nodes=array(page,"nodes");
        String id=str(node,"id");
        if (!id.equals(badgeNodeId) || !sameRows(badgeNodes,nodes)) {
            MindMapLayout.Card card=new MindMapLayout(page).cards.get(id);
            activeBelow=card!=null && card.activeBelow;
            badgeNodeId=id;
        }
        badgeNodes=nodes;
        return activeBelow;
    }

    private boolean canManage() {
        return node!=null && task!=null && !paused && !closed && !verifying && !checkingWrite
            && !managing && !writing && !configuring && !downloading && !images.busy()
            && pendingFile.isEmpty() && (textFile==null || !textFile.active())
            && content.getVisibility()==VISIBLE && (cloud==null || cloud.canRetain(workspaceKey,str(page,"id")));
    }

    private void showTaskMenu() {
        if (!canManage() || dialog!=null && dialog.isShowing()) return;
        hideKeyboard();
        toolbar.dismiss();
        taskMenu.show(owner(),page,node);
    }

    private void manageTask(String expected,WorkspaceTaskMenu.Action action,JSONObject input,
                            java.util.function.Consumer<String> finish) {
        if (!canManage() || !expected.equals(owner()) || !action.allowed(node)
                || !TaskManagement.available(node,input)) {
            finish.accept("任务或权限已变化，请重新核对。");
            return;
        }
        // Invalidate older polls before allowing the receipt to select another task.
        int token=++generation;
        handler.removeCallbacks(poll);
        opening=null;
        reading=catalogPending=openCatalog=false;
        managing=checkingWrite=true;
        snapshotUntil=0;
        api("mindflow.manageTask",input,(result,error)->{
            if (token!=generation || paused || closed) return;
            managing=checkingWrite=false;
            JSONObject next=error==null && expected.equals(owner())
                ?WorkspaceTaskMenu.receipt(result,input,snapshotConnection):null;
            if (next==null || !canManage()) {
                finish.accept(writeReason(error)+"未确认变更，请核对后重试。");
                refresh();
                return;
            }
            finish.accept(null);
            // A write receipt has one page, even for an all-pages grant. Keep
            // the pinned directory and revalidate via the normal snapshot read.
            if (action==WorkspaceTaskMenu.Action.RENAME) {
                setLabel(title,str(next,"title"));
                refresh();
            } else {
                page=array(result.optJSONObject("snapshot"),"pages").optJSONObject(0);
                node=null;
                open(next);
            }
        });
    }

    private void paintControls() {
        taskActions.setVisibility(WorkspaceTaskMenu.visible(node)?VISIBLE:GONE);
        task=new WorkspaceTaskState(node,chat);
        String state=task.state;
        badge.setVisibility(VISIBLE);
        boolean children=waitingForChildren();
        w.stateBadge(badge,children?"waiting":state,task.running && !task.unavailable && RunningState.executing(node));
        // Both statuses share the amber style. Restore the real question label
        // even when stateBadge reuses its cached style.
        setLabel(badge,children?"等待子任务":label(state));
        boolean settings=canConfigure();
        boolean transfer=handoff(node), ready=canStartThread();
        if (transfer || unconfirmed(node)) {
            w.stateBadge(badge,"waiting",false);
            setLabel(badge,unconfirmed(node) || task.blocked?"待核对":"待接手");
        }
        setLabel(subtitle,settings && (historical(node) || task.unavailable || transfer)
            ?"选择执行机 ▾":engine(node)+(settings?" · 执行设置 ▾":""));
        subtitle.setTooltipText(settings?"执行设置":engine(node));
        titles.setOnClickListener(settings?v->showExecution():null);
        titles.setClickable(settings);
        titles.setFocusable(settings);
        boolean compose=transfer?ready:task.compose() && !historical(node) && !unconfirmed(node);
        boolean resume=!task.plan && !unconfirmed(node) && !ready && (historical(node) || task.unavailable || transfer);
        String info=executionHost(node), time=WorkspaceWidgets.activityTime(node);
        if (!info.isEmpty()) info=(historical(node)?"历史来源 · ":"执行机 · ")+info;
        if (!time.isEmpty()) info+=(info.isEmpty()?"":" · ")+"最近活动 "+time;
        // The queue tray is a child of the composer, so it disappears with it.
        String queue=task.plan || task.pending?ComposerQueue.labelWithImages(node):"";
        if (!queue.isEmpty()) info+=(info.isEmpty()?"":"\n")+queue+task.preview(node);
        details.setTextColor(!queue.isEmpty() && WorkspaceWidgets.queueIssue(node)?w.warning:w.muted);
        setLabel(details,info);
        details.setVisibility(info.isEmpty()?GONE:VISIBLE);
        boolean stoppable=!transfer && !unconfirmed(node) && !historical(node) && !task.unavailable && active() && (task.plan || !str(node,"orcaSessionId").isEmpty());
        // The toolbar forwards clicks to a shown source. Keep only one touch
        // and accessibility target, restoring the header when the bar is absent.
        LinearLayout.LayoutParams stopParams=(LinearLayout.LayoutParams)stop.getLayoutParams();
        int size=compose?0:LinearLayout.LayoutParams.WRAP_CONTENT;
        if (stopParams.width!=size) {
            stopParams.width=stopParams.height=size;
            stop.setLayoutParams(stopParams);
            stop.setImportantForAccessibility(compose?IMPORTANT_FOR_ACCESSIBILITY_NO:IMPORTANT_FOR_ACCESSIBILITY_AUTO);
            stop.setFocusable(!compose);
        }
        stop.setVisibility(stoppable?VISIBLE:GONE);
        enable(stop,!writing && !downloading && !checkingWrite);
        JSONObject q=chat==null?null:chat.optJSONObject("pendingQuestion");
        String key=q==null?"":questionKey(q);
        boolean pending=task.pending;
        boolean answer=!transfer && !unconfirmed(node) && !historical(node) && task.canAnswer(node,q) && !answered.contains(key) && !checkingWrite;
        if (!key.equals(formKey)) {
            approval.removeAllViews();
            formKey=key;
        }
        // Retain the actual form so multi-select order and free text survive a trip
        // back to the map. Reuse only for the same session and unchanged question.
        if (!pending) pendingForms.remove(owner());
        if (answer) {
            String signature=key+"\n"+direct(node)+"\n"+array(q,"questions");
            LinearLayout form=pendingForms.get(owner());
            if (form==null || !signature.equals(form.getTag())) {
                form=w.form(q,direct(node),text->{
                    if (!key.equals(formKey) || approval.getVisibility()!=VISIBLE || answered.contains(key)) return;
                    Runnable submit=()->{
                        View current=pendingForms.get(owner());
                        if (key.equals(formKey) && current!=null && signature.equals(current.getTag()))
                            write("runNode",text,str(q,"id"));
                    };
                    if (uncertain.contains(owner())) confirm("已核对答复？","上次操作未确认。如已送达，请取消。","确认答复",submit);
                    else submit.run();
                });
                form.setTag(signature);
                pendingForms.put(owner(),form);
            }
            if (approval.getChildAt(0)!=form) {
                hideKeyboard();
                approval.removeAllViews();
                approval.addView(form);
            }
        }
        approval.setVisibility(answer?VISIBLE:GONE);
        boolean draft=!task.plan && !answer;
        if (!draft && editor.hasFocus()) hideKeyboard();
        bar.setVisibility(draft?VISIBLE:GONE);
        send.setVisibility(compose?VISIBLE:GONE);
        continueCodex.setVisibility(resume?VISIBLE:GONE);
        setLabel(continueCodex,transfer?"核对接手设置":"用 Codex 继续");
        enable(continueCodex,settings);
        String hintText=!compose?"可先写草稿":!task.queue && !commands(node,chat).isEmpty()?"输入消息或 / 指令":"输入消息";
        if (!TextUtils.equals(editor.getHint(),hintText)) editor.setHint(hintText);
        String action=checkingWrite?"核对中…":task.queue?"排队发送":"发送";
        if (!TextUtils.equals(send.getText(),action)) send.setText(action);
        String hint=answer?"":task.warning(node);
        if (answered.contains(key)) hint="请在电脑核对此问题的答复状态。";
        if (pending && !answer && hint.isEmpty()) hint="请在电脑上核对提问和答复状态。";
        if (task.paused && Boolean.TRUE.equals(node.opt("canResumeQueue")) && QueueControls.read(node)!=null)
            hint="队列已暂停，点开待发队列核对并恢复。";
        if (compose && hint.isEmpty()) {
            if (task.failed || task.paused) hint="请在电脑核对并恢复队列。";
            else hint=task.issue("");
        }
        if (unconfirmed(node)) hint="接手结果未确认，请核对执行机，勿重复发送。";
        else if (engines.blocked(page,node)) hint="引擎设置未确认，请重新选择并应用，草稿已保留。";
        else if (ready) hint="发送普通消息后，"+targetLabel()+" 将新建 "+EngineCatalog.title(node)+" 线程，原对话保留。";
        else if (resume) hint=continuationHint(settings);
        if (uncertain.contains(owner()) && !notice.getText().toString().contains(UNCERTAIN))
            hint=hint.isEmpty()?UNCERTAIN:hint+"\n"+UNCERTAIN;
        setLabel(guidance,hint);
        guidance.setVisibility(hint.isEmpty()?GONE:VISIBLE);
        updateSend();
    }

    private final WorkspaceWrites writes=new WorkspaceWrites();

    private boolean emptyForWithdrawal() {
        return editor.length()==0 && !drafts.containsKey(owner()) && !images.any() && !images.busy()
            && (textFile==null || !textFile.active()) && pendingFile.isEmpty();
    }

    private void changeQueue(QueueControls.Change change) {
        if (paused || closed || node==null || task==null || !bar.isShown()) return;
        if (writing || checkingWrite || configuring || downloading || verifying || images.busy()
                || !pendingFile.isEmpty() || (textFile!=null && textFile.active())) {
            status("操作处理中，请稍后核对队列。");
            return;
        }
        JSONObject input=change.request(page,node);
        if (input==null || task.blocked || task.pending || task.unavailable || task.failed || task.plan
                || ("sendNow".equals(input.opt("op")) && task.running!=change.steersTurn())
                || (cloud!=null && !cloud.canRetain(workspaceKey,str(page,"id")))) {
            status("会话或队列状态已变化，请刷新后核对。");
            refresh();
            return;
        }
        boolean withdraw=change.withdraws();
        if (withdraw && (!emptyForWithdrawal() || !editor.isEnabled())) {
            status("输入框或附件已变化，未撤回消息。");
            return;
        }
        if (!writes.claimQueue(owner(),input,node)) {
            status("已请求发送或撤回，请核对队列，勿重复操作。");
            refresh();
            return;
        }
        String original=owner();
        int token=++generation;
        handler.removeCallbacks(poll);
        opening=null;
        catalogPending=reading=false;
        snapshotUntil=0;
        writing=true;
        hideKeyboard();
        enable(stop,false);
        updateSend();
        if (withdraw) editor.setEnabled(false);
        status(withdraw?"正在撤回消息…":"正在更新队列…");
        api("mindflow.queue",input,(result,error)->{
            if (generation!=token || closed || paused || !original.equals(owner())) return;
            writing=false;
            checkingWrite=true;
            JSONObject snap=result==null?null:result.optJSONObject("snapshot");
            JSONObject updated=error==null?dispatchTarget(snap,input,original):null;
            boolean confirmed=QueueControls.acknowledged(input,updated);
            if (withdraw) {
                String text=confirmed
                    ?QueueControls.withdrawnText(result,input,updated):null;
                if (text==null) status(writeReason(error)+"撤回结果未确认，请核对原会话和队列，勿重复操作。");
                else if (!emptyForWithdrawal()) status("消息已撤回，输入框或附件已变化，未覆盖草稿。");
                else {
                    editor.setText(text);
                    editor.setSelection(editor.length());
                    status("已撤回到输入框，修改后请手动发送。");
                }
            } else if (!confirmed) {
                status(writeReason(error)+"队列操作未确认，请核对队列和对话，勿重复操作。");
            } else {
                status("");
                Toast.makeText(activity,"队列已更新",Toast.LENGTH_SHORT).show();
            }
            refresh();
        });
    }

    private String continuationHint(boolean settings) {
        if (configuring) return "正在保存执行设置，草稿不会自动发送。";
        if (checkingWrite || verifying) return "正在核对任务状态，请勿重复提交。";
        if (task.blocked || task.pending || task.running || busy(str(node,"liveState"))
                || "paused".equals(str(node,"liveState"))) {
            String reason=task.warning(node);
            return reason.isEmpty()?"请等待当前任务结束或处理待确认事项。":reason;
        }
        if (task.count>0 || task.paused || task.failed) return "请先处理原会话的待发队列。";
        if (cloud==null) return "局域网连接不支持接手，请通过云端工作区选择执行机。";
        if (!executionAllowed()) return "当前任务未获执行机配置权限，暂不能接手。";
        if (!settings) return "暂不能更换执行机，请完成当前操作并刷新核对连接。";
        if (catalogPending) return "正在核对可用的执行机…";
        if (catalogKey.equals(executionKey())) {
            if (executionCatalog==null) return "执行机列表读取失败，点击下方按钮重试。";
            if (onlineWorkers(executionCatalog).length()==0) {
                String why=unavailableWorkers(executionCatalog);
                return "暂无可用的执行机"+(why.isEmpty()?"，请检查设备连接和授权。":" · "+why.split("\n",2)[0]);
            }
            if (handoff(node)) return "所选执行机未就绪，请重新选择执行机。";
        }
        return (historical(node)?"保留原对话":"原执行机离线")+"，选择执行机后可在 Codex 新线程继续。";
    }

    private boolean executionAllowed() {
        return node!=null && (node.has("canConfigureExecution")
            ?Boolean.TRUE.equals(node.opt("canConfigureExecution")):executionSupported);
    }

    private JSONObject targetWorker() {
        if (executionCatalog==null || !catalogKey.equals(executionKey())) return null;
        String worker=executionWorker(node);
        if (worker.isEmpty() || !worker.equals(str(effective(executionCatalog),"workerId"))) return null;
        return option(array(executionCatalog,"workers"),worker);
    }

    private String targetLabel() {
        String label=str(targetWorker(),"label");
        return label.isEmpty()?str(node,"executionHost"):label;
    }

    private boolean canStartThread() {
        return handoff(node) && !engines.blocked(page,node) && executionAllowed() && !unconfirmed(node) && !str(node,"orcaSessionId").isEmpty()
            && readyWorker(targetWorker()) && task!=null && !task.plan && !task.pending && !task.blocked
            && !task.running && !task.paused && !task.failed && task.count==0
            && !busy(str(node,"liveState")) && !"paused".equals(str(node,"liveState"))
            && cloud!=null && cloud.canRetain(workspaceKey,str(page,"id"));
    }

    boolean canConfigure() {
        return cloud!=null && node!=null && !unconfirmed(node) && task!=null && !task.blocked && !busy(str(node,"liveState"))
            && executionAllowed() && !"paused".equals(str(node,"liveState"))
            && !paused && !closed && !verifying
            && !writing && !checkingWrite && !downloading && !task.plan && !task.pending
            && !task.running && task.count==0 && !task.paused && !task.failed && pendingFile.isEmpty()
            && (textFile==null || !textFile.active()) && content.getVisibility()==VISIBLE
            && cloud.canRetain(workspaceKey,str(page,"id"));
    }

    private String executionKey() {
        return scope(owner())+scope(executionWorker(node))+handoff(node)+unconfirmed(node)+executionAllowed()
            +scope(str(node,"executionAgent"))+scope(str(node,"executionModel"))+scope(str(node,"executionEffort"))
            +scope(executionHost(node))+scope(str(node,"model"))
            +scope(str(node,"effort"))+node.optBoolean("backgroundBrowser")
            +scope(str(node,"accessMode"))+scope(taskLimit(node));
    }

    private void clearExecution() {
        executionCatalog=executionControls=null;
        executionEnabled=false;
        catalogKey="";
        toolbar.bindExecution(null,false,null);
    }

    private final WorkspaceComposer.Execution actions=new WorkspaceComposer.Execution() {
        @Override public void attach() { pickTextFile(); }
        @Override public void apply(String field,String id,boolean children) {
            if (!canConfigure() || executionCatalog==null || !catalogKey.equals(executionKey())) return;
            JSONObject selected=find(array(executionControls.optJSONObject(field),"options"),id);
            if (selected==null) return;
            JSONObject catalog=executionCatalog, setting=effective(catalog);
            String host="host".equals(field)?id:str(setting,"workerId");
            JSONObject worker=option(array(catalog,"workers"),host);
            if (!readyWorker(worker)) return;
            String model="model".equals(field)?id:str(setting,"model");
            JSONObject row=option(array(worker,"models"),model);
            String effort="effort".equals(field)?id:str(setting,"effort");
            boolean browser="browser".equals(field)?"on".equals(id):setting.optBoolean("backgroundBrowser");
            if (model.contains("::") && row!=null) {
                effort=str(row,"defaultEffort");
                browser=false;
            }
            if ("host".equals(field) || row==null || !effort.isEmpty() && !EngineCatalog.hasLevel(row,effort)) {
                // Don't silently change a second setting when switching devices.
                showForm(catalog,catalogKey,host,model,children);
                return;
            }
            configure(catalogKey,EngineCatalog.selection(page,node,catalog,host,model,effort,browser,children));
        }
    };

    void showExecution() { loadExecution(true); }

    // Optional directory reads never occupy the transcript's reading flag or poll timer.
    private void loadExecution(boolean manual) { loadExecution(manual,false); }

    private void loadExecution(boolean manual,boolean permission) {
        if (!canConfigure() || dialog!=null && dialog.isShowing()) return;
        if (manual) accessOnly=permission;
        if (catalogPending) { openCatalog|=manual; return; }
        openCatalog=manual;
        String expected=executionKey();
        catalogPending=true;
        catalogKey=expected;
        if (manual) {
            hideKeyboard();
            toolbar.dismiss();
            Toast.makeText(activity,"正在读取执行机…",Toast.LENGTH_SHORT).show();
        }
        EngineCatalog.load(this::api,page,node,snapshotConnection,(catalog,error)->{
            catalogPending=false;
            if (!writing && !checkingWrite) editor.setEnabled(true);
            if (!canConfigure() || !expected.equals(executionKey()) || dialog!=null && dialog.isShowing()) return;
            if (error!=null || catalog==null) {
                executionCatalog=executionControls=null;
                toolbar.bindExecution(null,false,null);
                if (handoff(node) || historical(node) || task.unavailable) { paintControls(); images.verified(false); }
                if (openCatalog || handoff(node) && !engines.blocked(page,node)) status("未能核对执行机，请刷新任务后重试。");
                if (openCatalog && accessOnly) accessDetails(null);
                return;
            }
            executionEnabled=true;
            executionCatalog=catalog;
            executionControls=WorkspaceProtocol.executionControls(catalog);
            toolbar.bindExecution(executionControls,true,actions);
            if (handoff(node) || historical(node) || task.unavailable) { paintControls(); images.verified(canPickImages()); }
            JSONObject setting=effective(catalog);
            if (openCatalog && accessOnly) accessDetails(catalog);
            else if (openCatalog) showForm(catalog,expected,str(setting,"workerId"),str(setting,"model"),false);
        });
    }

    private void configure(String expected,JSONObject input) {
        if (!canConfigure() || catalogPending || images.busy() || !executionInput(input,true) || !expected.equals(executionKey()) || !expected.equals(catalogKey)
                || (input.has("accessLimit") && taskLimit(executionCatalog).isEmpty())) {
            status("任务或执行机已变化，请重新选择。");
            return;
        }
        EngineSwitch.Choice choice=input.has("agent")?engines.begin(page,node,input,owner()):null;
        clearExecution();
        configuring=checkingWrite=true;
        // Freeze the visible text only across an explicit change of draft owner.
        // Editing resumes once the selected worker is checked, even on failure.
        if (choice!=null || historical(node) || task.unavailable || handoff(node)) editor.setEnabled(false);
        paintControls();
        status("正在配置执行机…");
        api("mindflow.configureExecution",input,(result,error)->{
            configuring=false;
            // A pre-configuration read must never unlock a post-configuration draft.
            generation++;
            reading=false;
            opening=null;
            snapshotUntil=0;
            JSONObject view=result!=null && result.has("snapshot")?result.optJSONObject("snapshot"):result;
            JSONObject current=array(view,"pages").optJSONObject(0);
            JSONObject next=find(array(current,"nodes"),str(input,"nodeId"));
            boolean ok=error==null && sentTo(view,str(input,"pageId")) && next!=null
                && (!view.has("connectionId") || snapshotConnection.equals(view.opt("connectionId")))
                && expected.equals(executionKey()) && cloud.canRetain(workspaceKey,str(page,"id"))
                && str(input,"expectedSessionId").equals(str(next,"orcaSessionId")) && !unconfirmed(next)
                && (handoff(next)?str(input,"workerId").equals(executionWorker(next)):direct(next) && !historical(next));
            if (choice!=null) {
                ok=ok && choice.agent.equals(view.opt("agent")) && Integer.valueOf(1).equals(view.opt("affectedCount"))
                    && choice.matches(next);
                choice.confirmed=ok;
                draftSource=choice.source;
                draftTarget=""; // Resolve from the next authenticated snapshot, never a rejected receipt.
            }
            if (ok) {
                if (choice==null) engines.forget(page,node);
                status("");
                if (choice==null && handoff(next) && !handoff(node) && (historical(node) || task.unavailable)) {
                    draftSource=owner();
                    draftTarget=owner(page,next);
                }
                int affected=view.optInt("affectedCount",0);
                Toast.makeText(activity,"已保存执行设置"+(affected>0?" · "+affected+" 个任务":""),Toast.LENGTH_SHORT).show();
            } else status("设置结果未确认，请核对执行机，勿重复提交。");
            refresh();
        });
    }

    private void showForm(JSONObject catalog,String expected,String host,String model,boolean children) {
        ExecutionForm form=new ExecutionForm(w,page,node,catalog,host,model,children);
        dialog=form.show(input->configure(expected,input));
        AlertDialog opened=dialog;
        opened.setOnDismissListener(d->{ if (dialog==opened) dialog=null; });
    }

    private void showAccessInfo() {
        if (paused || closed || verifying || task==null || node==null || !bar.isShown()) return;
        if (canConfigure()) loadExecution(true,true);
        else accessDetails(null);
    }

    private void accessDetails(JSONObject catalog) {
        if (taskLimit(catalog).isEmpty() || catalog.has("explicitEngine")) {
            dialog=new AlertDialog.Builder(activity).setTitle("直连权限范围")
                .setMessage(WorkspaceProtocol.accessInfo(node)).setPositiveButton("知道了",null).show();
            return;
        }
        JSONObject setting=effective(catalog);
        String host=str(setting,"workerId"),model=str(setting,"model"),expected=catalogKey;
        JSONObject worker=option(array(catalog,"workers"),host);
        // A shield tap must never implicitly change device, model or thread.
        if (!readyWorker(worker) || model.isEmpty() || (handoff(node)?!host.equals(executionWorker(node)):
                !direct(node) || historical(node) || !"codex".equals(str(node,"agent")))) {
            String limit="default".equals(taskLimit(catalog))?"仅使用默认权限":"遵循执行机本机授权";
            dialog=new AlertDialog.Builder(activity).setTitle("任务权限 · "+limit)
                .setMessage("请先在执行设置中确认可用的执行机。手机不能更改设备授权。")
                .setNegativeButton("取消",null).setPositiveButton("执行设置",(source,which)->{
                    if (source==dialog && catalog==executionCatalog && canConfigure() && expected.equals(executionKey()))
                        showForm(catalog,expected,host,model,false);
                }).show();
            return;
        }
        ComposerExecution.TaskAccess access=new ComposerExecution.TaskAccess(w,catalog);
        access.worker(worker);
        w.pad(access,20,12);
        ScrollView scroll=new ScrollView(activity);
        scroll.addView(access);
        dialog=new AlertDialog.Builder(activity).setTitle("当前任务 · 直连权限").setView(scroll)
            .setNegativeButton("取消",null).setPositiveButton("应用",(source,which)->{
                if (source!=dialog || catalog!=executionCatalog) return;
                JSONObject input=execution(page,node,host,model,str(setting,"effort"),setting.optBoolean("backgroundBrowser"),false);
                access.apply(input,catalog);
                if (input.has("accessLimit")) configure(expected,input);
            }).show();
    }

    private void edited() {
        if (changing || closed || node==null) return;
        toolbar.dismiss();
        if (textFile!=null && textFile.active()) {
            textFile.cancel();
            status("草稿已修改，未导入文件。");
        }
        String text=editor.getText().toString();
        if (text.isEmpty()) drafts.remove(owner());
        else drafts.put(owner(),text);
        updateSend();
    }

    private boolean maySendImages() {
        if (paused || closed || verifying || checkingWrite || writing || downloading || task==null || node==null
                || unconfirmed(node) || !bar.isShown() || !editor.isEnabled() || !pendingFile.isEmpty()
                || (textFile!=null && textFile.active())
                || !Boolean.TRUE.equals(node.opt("canSendImages"))) return false;
        if (cloud!=null && (!cloud.hasSelection() || workspaceKey!=cloud.workspaceKey() || cloud.grantRemaining()<=0))
            return false;
        return handoff(node)?canStartThread():direct(node) && !historical(node) && task.compose() && task.issue("").isEmpty();
    }

    private boolean canPickImages() {
        String text=editor.getText().toString().trim();
        return maySendImages() && !text.startsWith("/") && !text.startsWith("【后台浏览器");
    }

    void pickImages() {
        if (!canPickImages() || !images.room()) return;
        toolbar.dismiss();
        hideKeyboard();
        images.pick();
    }

    private void updateSend() {
        if (task==null) return;
        String text=editor.getText().toString();
        boolean transfer=handoff(node);
        images.bind(owner(),!paused && !verifying && !writing && !checkingWrite && !downloading);
        boolean available=!engines.blocked(page,node) && !images.busy() && !writing && !downloading && !checkingWrite && bar.getVisibility()==VISIBLE
            && (transfer?canStartThread():!historical(node) && !unconfirmed(node) && task.issue("").isEmpty());
        java.util.List<String> names=commands(node,chat);
        String prompt=text.trim();
        boolean queueConflict=transfer?!commandIssue(node,chat,prompt).isEmpty():task.queue && !task.issue(prompt).isEmpty();
        boolean canQuote=available && !queueConflict && !(direct(node) && prompt.startsWith("/"))
            && !prompt.startsWith("【后台浏览器") && canImportText();
        toolbar.bind(owner(),node,names,available && !task.queue && !images.any(),text,queueConflict,canQuote);
        String turn=TurnSteer.token(node,task);
        toolbar.bindSteer(turn,turn!=null && canSteer(turn,prompt)?()->sendMessage(turn):null);
        boolean photos=canPickImages();
        images.warning(images.any() && available && !photos
            ?prompt.startsWith("/") || prompt.startsWith("【后台浏览器")?"图片只支持普通消息":"图片权限已变化，请移除图片或刷新核对":"");
        toolbar.bindImages(photos || images.any() || images.busy(),photos && images.room()?this::pickImages:null);
        if (executionControls!=null && !catalogKey.equals(executionKey())) clearExecution();
        if (executionControls!=null && executionEnabled!=canConfigure()) {
            executionEnabled=canConfigure();
            toolbar.bindExecution(executionControls,executionEnabled,actions);
        }
        enable(send,available && (images.any()?photos:!prompt.isEmpty()) && !queueConflict);
        if (!available || images.any() || transfer || task.queue || !direct(node) || !text.matches("/[a-z]*(?: [a-z]*)?")) {
            suggestions.setVisibility(GONE);
            suggestionKey="";
            return;
        }
        // Keep the actual buttons under the user's finger during identical polls.
        String signature=owner()+"\n"+str(node,"agent")+"\n"+text+"\n"+names;
        if (signature.equals(suggestionKey)) return;
        suggestionKey=signature;
        commands.removeAllViews();
        for (String name : names) {
            if (name.equals("goal") && "codex".equals(str(node,"agent")) && text.startsWith("/goal ")) {
                for (String arg : new String[]{"pause","resume","clear"}) command(text,"/goal "+arg);
            } else command(text,"/"+name);
        }
        suggestions.setVisibility(commands.getChildCount()>0?VISIBLE:GONE);
    }

    private void command(String prefix,String cmd) {
        if (!cmd.startsWith(prefix) || cmd.equals(prefix)) return;
        String key=suggestionKey;
        commands.addView(w.button(cmd,false,()->{
            if (key.equals(suggestionKey) && suggestions.isShown()) toolbar.insertCommand(cmd);
        }));
    }

    private boolean canSteer(String turn,String prompt) {
        return turn.equals(TurnSteer.token(node,task)) && TurnSteer.plain(prompt)
            && !paused && !closed && !verifying && !checkingWrite && !writing && !configuring && !managing
            && !downloading && pendingFile.isEmpty() && (textFile==null || !textFile.active())
            && !images.any() && !images.busy() && bar.getVisibility()==VISIBLE
            && (cloud==null || cloud.canRetain(workspaceKey,str(page,"id")));
    }

    private void sendMessage() { sendMessage(null); }

    private void sendMessage(String turn) {
        if (paused || closed || verifying || checkingWrite) return;
        String prompt=editor.getText().toString().trim();
        if (images.busy() || (prompt.isEmpty() && !images.any()) || task==null || bar.getVisibility()!=VISIBLE) return;
        if (images.any() && !canPickImages()) { status("当前消息不能携带图片，请核对权限和消息内容。"); return; }
        int revision=images.revision();
        boolean transfer=handoff(node);
        if (engines.blocked(page,node) || (transfer?!canStartThread():historical(node) || unconfirmed(node))) return;
        if (turn!=null && !canSteer(turn,prompt)) { status("当前轮已变化，请核对后再插队。"); return; }
        String issue=transfer || turn!=null?"":task.issue(prompt);
        if (issue.isEmpty()) issue=commandIssue(node,chat,prompt);
        if (!issue.isEmpty()) { status(issue); return; }
        boolean queue=task.queue;
        String binding=executionKey();
        Runnable sendNow=()->{
            if (task==null || revision!=images.revision() || queue!=task.queue || !binding.equals(executionKey()) || !prompt.equals(editor.getText().toString().trim())) {
                status("消息或任务状态已变化，请重新确认发送。");
                return;
            }
            write("runNode",images.prompt(prompt),"",turn);
        };
        boolean verify=transfer && node.has("executionAgent");
        if (transfer) confirm("由 "+targetLabel()+" 接手？",
            (uncertain.contains(owner())?UNCERTAIN+"\n":"")+"将在目标设备创建 "+EngineCatalog.title(node)+" 新线程并发送这条消息，原卡片保留历史。","接手并发送",verify?()->verifyEngine(binding,sendNow):sendNow);
        else if (uncertain.contains(owner())) confirm("已核对当前会话？","上次操作结果未确认。如已收到或在排队，请取消。","确认发送",sendNow);
        else sendNow.run();
    }

    // A second client can cancel a pending handoff without changing the
    // original session ID. Re-read the exact target after user confirmation.
    private void verifyEngine(String binding,Runnable sendNow) {
        if (closed || paused || writing || checkingWrite || verifying || node==null
                || !binding.equals(executionKey()) || !canStartThread()) return;
        generation++;
        handler.removeCallbacks(poll);
        opening=null;
        catalogPending=false;
        reading=checkingWrite=true;
        updateSend();
        status("正在核对接手目标…");
        api("mindflow.getSnapshot",new JSONObject(),(snapshot,error)->{
            reading=checkingWrite=false;
            if (error==null && EngineSwitch.stillPending(snapshot,page,node,snapshotConnection,images.any())
                    && binding.equals(executionKey()) && canStartThread()) {
                status("");
                sendNow.run();
            } else status("接手目标未确认，消息未发送，请重新核对。");
            if (!writing) refresh();
        });
    }

    private void confirmStop() {
        if (paused || closed || verifying || checkingWrite || !active()) return;
        confirm("停止当前运行？",str(node,"title"),"停止",()->{
            if (stop.getVisibility()==VISIBLE && active()) write("stopNode","","");
        });
    }

    private void confirm(String heading,String detail,String action,Runnable yes) {
        String expected=owner();
        int epoch=generation;
        dialog=new AlertDialog.Builder(activity).setTitle(heading).setMessage(detail)
            .setNegativeButton("取消",null).setPositiveButton(action,(d,i)->{
                if (dialog==d && generation==epoch && node!=null && expected.equals(owner()) && !paused && !closed) {
                    dialog=null;
                    yes.run();
                }
            }).show();
    }

    // runNode returns one page, without the all-pages directory or normally a
    // connectionId. Cloud replies are scoped by workspaceKey, LAN by its epoch.
    private JSONObject dispatchTarget(JSONObject result,JSONObject input,String original) {
        if (!original.equals(owner())) return null;
        // Legacy single-page shares have no connectionId. CloudClient already
        // checks the selected workspace and page. Never grant queue/steer by fallback.
        if (cloud!=null && (!snapshotConnection.isEmpty() || input.has("op") || input.has("steerToken"))
                && !cloud.canRetain(workspaceKey,str(input,"pageId"))) return null;
        return WorkspaceWrites.receipt(result,input,node,snapshotConnection);
    }

    private void write(String op,String prompt,String questionId) {
        write(op,prompt,questionId,null);
    }

    private void write(String op,String prompt,String questionId,String turn) {
        if (paused || closed || writing || downloading || managing || configuring || node==null
                || content.getVisibility()!=VISIBLE) return;
        boolean stopping=op.equals("stopNode"), answer=!questionId.isEmpty();
        boolean transfer=handoff(node);
        if ((!stopping && engines.blocked(page,node)) || unconfirmed(node) || (transfer?(stopping || answer || prompt.trim().isEmpty() || !canStartThread()):historical(node))
                || task==null || verifying || checkingWrite) { status("正在核对任务状态…"); return; }
        if (answer && (!task.canAnswer(node,chat==null?null:chat.optJSONObject("pendingQuestion"))
                || approval.getVisibility()!=VISIBLE)) { status("提问已变化，请刷新核对。"); return; }
        if (turn!=null && !canSteer(turn,prompt)) { status("当前轮已变化，草稿已保留，请重新核对。"); return; }
        if (!stopping && !answer && ((!transfer && turn==null && !task.issue(prompt).isEmpty()) || bar.getVisibility()!=VISIBLE
                || !commandIssue(node,chat,prompt).isEmpty())) { status("状态已变化，请核对后再发送。"); return; }
        if (prompt.length()>12000) { status("消息不能超过 12000 字。"); return; }
        JSONObject input=stopping?target(page,node):message(page,node,prompt,questionId);
        if (transfer && !EngineSwitch.attachExpected(input,node)) {
            status("接手目标不完整，消息未发送，请重新核对。");
            return;
        }
        if (turn!=null) TurnSteer.attach(input,turn);
        boolean photos=!stopping && !answer && images.any();
        if (!stopping && !answer && (images.busy() || (photos && (!canPickImages() || !images.append(input))))) {
            status("未能附加全部图片，消息未发送。");
            return;
        }
        String original=owner();
        // A different successful send can clear the visible warning, but
        // cannot acknowledge an older draft or answer with a lost receipt.
        if (!stopping && !uncertain.contains(original) && writes.unresolved(original,input,answer?formKey:"")) {
            uncertain.add(original);
            status(UNCERTAIN);
            if (!answer) sendMessage(turn);
            return;
        }
        // Claim before dispatch. A lifecycle interruption can discard the callback.
        if (answer && !answered.add(formKey)) return;
        String question=formKey;
        String claim=stopping?null:writes.claim(original,input,answer?question:"");
        String submitted=editor.getText().toString();
        int token=++generation;
        catalogPending=false;
        handler.removeCallbacks(poll);
        reading=false;
        snapshotUntil=0;
        writing=true;
        enable(stop,false);
        updateSend();
        hideKeyboard();
        editor.setEnabled(false);
        approval.setVisibility(GONE);
        status(stopping?"正在请求停止…":turn!=null?"正在插队到当前轮…":task.queue?"正在加入队列…":"正在提交…");
        api("mindflow."+op,input,(result,error)->{
            if (token!=generation) return;
            writing=false;
            boolean queued=!stopping && !answer && error==null && result!=null
                && Boolean.TRUE.equals(result.opt("dispatchQueued"));
            JSONObject next=stopping || transfer || error!=null?null:dispatchTarget(result,input,original);
            checkingWrite=true;
            send.setText("核对中…");
            editor.setEnabled(true);
            if (transfer && error==null && sentTo(result,str(input,"pageId")) && !queued
                    && (!result.has("connectionId") || snapshotConnection.equals(result.opt("connectionId")))) {
                JSONObject updated=find(array(array(result,"pages").optJSONObject(0),"nodes"),str(input,"nodeId"));
                if (EngineSwitch.thread(node,updated,str(input,"expectedSessionId"))) confirmedThread=str(updated,"orcaSessionId");
            }
            boolean accepted=transfer?!confirmedThread.isEmpty():next!=null
                && (!photos || result.opt("dispatchQueued") instanceof Boolean)
                && (turn==null || Boolean.FALSE.equals(result.opt("dispatchQueued")))
                && (!answer || !Boolean.TRUE.equals(result.opt("dispatchQueued")));
            if (error!=null || result==null || (!stopping && !accepted)) {
                if (answer) answered.remove(question);
                uncertain.add(original);
                String reason=writeReason(error);
                status(reason+(stopping?"":answer?"已保留答复。":turn!=null?"插队草稿已保留。":"已保留草稿。")+UNCERTAIN);
            } else {
                if (!stopping) {
                    writes.confirmed(original,claim);
                    uncertain.remove(original);
                }
                if (answer) pendingForms.remove(original);
                if (!stopping && !answer) {
                    if (submitted.equals(editor.getText().toString())) {
                        drafts.remove(original);
                        if (photos) images.discard();
                        editor.setText("");
                    }
                    follow=true;
                }
                // The refreshed queue row owns queued status, including its removal.
                status(stopping?"已请求停止，请核对任务状态。":Boolean.TRUE.equals(result.opt("dispatchQueued"))?"":
                    answer?("confirmed".equals(str(result,"answerDelivery"))?"答复已确认。":"已请求答复，请核对结果。"):
                    "已提交，请核对对话记录。");
                if (queued && next!=null && next.opt("queueCount") instanceof Integer && next.optInt("queueCount")>0
                        && new WorkspaceTaskState(next,chat).queue) {
                    page=array(result,"pages").optJSONObject(0);
                    node=next;
                    checkingWrite=false;
                    paintControls();
                    // Coalesce successive enqueues into one normal history poll.
                    schedule();
                    return;
                }
            }
            refresh();
        });
    }

    private void chooseFile(JSONObject file) {
        if (closed || paused || writing || downloading || checkingWrite || !pendingFile.isEmpty()
                || node==null || task==null || !feed.list.isShown()) return;
        String id=str(file,"id");
        if (id.isEmpty() || find(array(chat,"files"),id)==null) return;
        String name=str(file,"name").replaceAll("[/\\\\\\p{Cntrl}\\u202a-\\u202e\\u2066-\\u2069]","_");
        if (name.isEmpty() || name.startsWith(".")) name="MindFlow-"+name;
        pendingFile=id;
        pendingOwner=owner();
        try {
            Intent create=new Intent(Intent.ACTION_CREATE_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
                .setType("application/octet-stream").putExtra(Intent.EXTRA_TITLE,name);
            activity.startActivityForResult(create,SAVE_FILE);
        } catch (RuntimeException e) {
            clearFile();
            status("无法打开系统文件选择器。");
        }
    }

    private boolean canImportText() {
        return !closed && !paused && !images.busy() && node!=null && !handoff(node) && !historical(node) && !unconfirmed(node) && task!=null && task.compose() && bar.isShown()
            && !writing && !checkingWrite && !downloading && pendingFile.isEmpty() && editor.isEnabled()
            && (cloud==null || (cloud.hasSelection() && !cloud.username().isEmpty()));
    }

    void pickTextFile() {
        if (!canImportText() || (textFile!=null && textFile.active())) return;
        textFile=new WorkspaceTextFile(page,node,editor.getText().toString(),this::status);
        textFile.pick(activity);
    }

    private boolean validImport(WorkspaceTextFile file) {
        if (file==textFile && textFileGeneration==generation && canImportText()
                && file.matches(page,node,editor.getText())) return true;
        file.cancel();
        if (!closed && !paused) status("任务或草稿已变化，未导入文件。");
        return false;
    }

    private void importTextFile() {
        WorkspaceTextFile file=textFile;
        if (!validImport(file)) return;
        file.read(activity.getApplicationContext().getContentResolver(),text->{
            if (!validImport(file)) return;
            textFile=null;
            editor.setText(text);
            editor.setSelection(editor.length());
            status("文件内容已加入草稿，请核对后手动发送。");
        });
    }

    public void onActivityResult(int requestCode,int resultCode,Intent data) {
        if (requestCode==WorkspaceImages.REQUEST) {
            if (!closed && images.busy()) {
                images.receive(resultCode,data);
                if (!paused && images.busy()) refresh();
            }
            return;
        }
        if (requestCode==WorkspaceTextFile.REQUEST) {
            if (!closed && textFile!=null && textFile.receive(resultCode,data)) {
                // Activity results usually precede resume. Only completeRead may
                // release this URI after the workspace has verified its grant.
                textFileGeneration=generation;
                if (!paused) refresh();
            }
            return;
        }
        if (closed || requestCode!=SAVE_FILE || pendingFile.isEmpty()) return;
        Uri uri=data==null?null:data.getData();
        if (resultCode!=Activity.RESULT_OK || uri==null || !"content".equals(uri.getScheme())) {
            clearFile();
            return;
        }
        // The picker pauses the activity. Revalidate the live grant, task and
        // delivery before asking for bytes, even when the client reconnected.
        destination=uri;
        refresh();
    }

    private void clearFile() {
        destination=null;
        pendingOwner=pendingFile="";
    }

    private void download() {
        String id=pendingFile, expected=pendingOwner;
        Uri uri=destination;
        clearFile();
        if (node==null || !expected.equals(owner()) || find(array(chat,"files"),id)==null) {
            status("交付已变化，请重新选择文件。");
            return;
        }
        JSONObject input=target(page,node);
        try { input.put("fileId",id); } catch (JSONException e) { return; }
        downloading=true;
        int token=generation;
        enable(stop,false);
        updateSend();
        status("正在领取…");
        fetchFile(input,(bytes,error)->{
            if (generation!=token) return;
            if (error!=null || bytes==null || bytes.length>16*1024*1024) { saved(false); return; }
            new Thread(()->{
                boolean ok=false;
                try {
                    if (generation!=token) return;
                    try (OutputStream stream=activity.getContentResolver().openOutputStream(uri,"wt")) {
                        if (stream==null || generation!=token) return;
                        stream.write(bytes);
                    }
                    ok=true;
                } catch (Exception ignored) {
                    // Provider messages can contain document paths.
                } finally {
                    Arrays.fill(bytes,(byte)0);
                    boolean success=ok;
                    handler.post(()->{ if (generation==token) saved(success); });
                }
            },"MindFlow-save").start();
        });
    }

    private void saved(boolean success) {
        downloading=false;
        status(success?"交付已保存。":"领取失败，请刷新后重试或到执行电脑领取。");
        paint();
        schedule();
    }
}
