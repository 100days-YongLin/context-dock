package app.mindflow.mobile;

import android.app.Activity;
import android.app.AlertDialog;
import android.app.Instrumentation;
import android.content.Intent;
import android.content.res.Configuration;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.graphics.Rect;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.view.MotionEvent;
import android.view.PixelCopy;
import android.widget.FrameLayout;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import android.os.Bundle;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.widget.TextView;
import org.json.JSONArray;
import org.json.JSONObject;
import java.io.FileOutputStream;
import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.time.Instant;
import java.util.ArrayList;

/** Offline instrumentation. The fixture has no network permission and never starts LAN discovery. */
public final class FeedTest extends Instrumentation {
    public static final class Host extends Activity {}
    private static void check(boolean ok,String reason) { if (!ok) throw new AssertionError(reason); }

    private static JSONObject node(String id,String title,String state) throws Exception {
        return new JSONObject().put("id",id).put("title",title).put("liveState",state)
            .put("host","设计工作站").put("runtime","direct").put("agent","codex")
            .put("lastActivityAt",Instant.now().toString()).put("orcaSessionId","s"+id);
    }

    private static JSONObject entry(int i,String kind,String text) throws Exception {
        return new JSONObject().put("ordinal",i).put("kind",kind).put("role",i==1?"user":"assistant").put("text",text);
    }

    private static JSONObject file(String id,String name) throws Exception {
        return new JSONObject().put("id",id).put("name",name).put("size",512);
    }

    private static String labels(View view) {
        if (view instanceof TextView) return ((TextView)view).getText().toString();
        StringBuilder text=new StringBuilder();
        if (view instanceof ViewGroup) {
            ViewGroup group=(ViewGroup)view;
            for (int i=0;i<group.getChildCount();i++) text.append(labels(group.getChildAt(i))).append('|');
        }
        return text.toString();
    }

    private static ViewGroup row(WorkspaceFeed feed,int i) {
        return (ViewGroup)feed.getView(i,null,feed.list);
    }

    private static void set(WorkspaceView view,String name,Object value) throws Exception {
        Field f=WorkspaceView.class.getDeclaredField(name);
        f.setAccessible(true);
        f.set(view,value);
    }

    private interface Action { void run() throws Exception; }

    private void ui(Action action) throws Exception {
        AtomicReference<Throwable> error=new AtomicReference<>();
        runOnMainSync(()->{
            try { action.run(); } catch (Throwable t) { error.set(t); }
        });
        if (error.get()!=null) throw new AssertionError(error.get());
    }

    private static TextView find(View v,String text) {
        if (v instanceof TextView && text.contentEquals(((TextView)v).getText())) return (TextView)v;
        if (v instanceof ViewGroup) {
            ViewGroup group=(ViewGroup)v;
            for (int i=0;i<group.getChildCount();i++) {
                TextView child=find(group.getChildAt(i),text);
                if (child!=null) return child;
            }
        }
        return null;
    }

    private static void collectStops(View view,ArrayList<TextView> stops) {
        if (!view.isShown()) return;
        if (view instanceof TextView button && ("停止".contentEquals(button.getText())
                || "停止当前运行".contentEquals(String.valueOf(button.getContentDescription())))) {
            Rect visible=new Rect();
            if (button.getGlobalVisibleRect(visible) && !visible.isEmpty()) stops.add(button);
            else check(!button.isFocusable() && !button.isImportantForAccessibility(),"duplicate stop target");
        }
        if (view instanceof ViewGroup group)
            for (int i=0;i<group.getChildCount();i++) collectStops(group.getChildAt(i),stops);
    }

    private static TextView bottomStop(View parent) {
        ArrayList<TextView> stops=new ArrayList<>();
        collectStops(parent,stops);
        check(stops.size()==1,"visible stops: "+stops.size());
        TextView button=stops.get(0);
        check(button.isClickable() && button.isEnabled() && "停止当前运行".contentEquals(
            String.valueOf(button.getContentDescription())),"inactive stop icon");
        View ancestor=button;
        while (ancestor!=parent && !(ancestor instanceof WorkspaceComposer)) ancestor=(View)ancestor.getParent();
        check(ancestor instanceof WorkspaceComposer,"stop outside composer");
        return button;
    }

    // Sample the start drawable alone, excluding adjacent labels and the stop outline.
    private static void checkIcon(Bitmap bmp,View parent,TextView button,int color,String label) {
        android.graphics.drawable.Drawable icon=button.getCompoundDrawablesRelative()[0];
        check(icon!=null && !icon.getBounds().isEmpty(),label+" missing drawable");
        Rect rect=new Rect();
        check(button.getGlobalVisibleRect(rect) && rect.width()==button.getWidth()
            && rect.height()==button.getHeight(),label+" clipped");
        int[] xy=new int[2],origin=new int[2];
        button.getLocationInWindow(xy);
        parent.getLocationInWindow(origin);
        int width=icon.getBounds().width(),height=icon.getBounds().height();
        int left=xy[0]-origin[0]+button.getPaddingLeft();
        int top=xy[1]-origin[1]+(button.getHeight()-height)/2;
        int ink=0;
        for (int y=top;y<top+height;y++) for (int x=left;x<left+width;x++) {
            int p=bmp.getPixel(x,y);
            if (Math.abs(Color.red(p)-Color.red(color))+Math.abs(Color.green(p)-Color.green(color))
                +Math.abs(Color.blue(p)-Color.blue(color))<32) ink++;
        }
        check(ink>width*height/16,label+" icon blank: "+ink);
    }

    // A nonempty TextView can still paint no glyphs in a weighted tab.
    private static void checkInk(Bitmap bmp,View parent,String label) {
        if ("停止".equals(label)) {
            checkIcon(bmp,parent,bottomStop(parent),new WorkspaceWidgets((Activity)parent.getContext()).warning,label);
            return;
        }
        TextView tab=find(parent,label);
        check(tab!=null && tab.isShown(),label+" missing");
        if ("引用文件".equals(label)) {
            check(String.valueOf(tab.getContentDescription()).startsWith("引用文件"),"missing file description");
            checkIcon(bmp,parent,tab,tab.getCurrentTextColor(),label);
        }
        int[] xy=new int[2],origin=new int[2];
        tab.getLocationInWindow(xy);
        parent.getLocationInWindow(origin);
        int ink=0,expected=tab.getCurrentTextColor();
        for (int y=tab.getHeight()/4;y<3*tab.getHeight()/4;y++) {
            for (int x=tab.getWidth()/4;x<3*tab.getWidth()/4;x++) {
                int pixel=bmp.getPixel(xy[0]-origin[0]+x,xy[1]-origin[1]+y);
                if (Math.abs(Color.red(pixel)-Color.red(expected))+Math.abs(Color.green(pixel)-Color.green(expected))
                    +Math.abs(Color.blue(pixel)-Color.blue(expected))<32) ink++;
            }
        }
        check(ink>10,label+" blank");
    }

    private void shot(Host host,View view,String name,String... buttons) throws Exception {
        shot(host.getWindow(),view,name,buttons);
    }

    private void shot(Window window,View view,String name,String... buttons) throws Exception {
        CountDownLatch frame=new CountDownLatch(1), copied=new CountDownLatch(1);
        ui(()->view.postOnAnimation(()->view.postOnAnimation(()->view.postOnAnimation(frame::countDown))));
        check(frame.await(5,TimeUnit.SECONDS),"frame timeout");
        int[] xy=new int[2],status={-1};
        ui(()->view.getLocationInWindow(xy));
        Bitmap bmp=Bitmap.createBitmap(view.getWidth(),view.getHeight(),Bitmap.Config.ARGB_8888);
        Rect bounds=new Rect(xy[0],xy[1],xy[0]+view.getWidth(),xy[1]+view.getHeight());
        PixelCopy.request(window,bounds,bmp,r->{ status[0]=r; copied.countDown(); },new Handler(Looper.getMainLooper()));
        check(copied.await(5,TimeUnit.SECONDS) && status[0]==PixelCopy.SUCCESS,"PixelCopy "+status[0]);
        try (FileOutputStream out=getTargetContext().openFileOutput(name+".png",0)) {
            bmp.compress(Bitmap.CompressFormat.PNG,100,out);
            ui(()->{ for (String label:buttons) checkInk(bmp,view,label); });
        } finally { bmp.recycle(); }
    }

    private void tap(View view) throws Exception {
        int[] point=new int[2];
        ui(()->{
            check(view.isShown() && view.isEnabled(),"tap target unavailable");
            view.getLocationOnScreen(point);
            point[0]+=view.getWidth()/2;
            point[1]+=view.getHeight()/2;
        });
        long down=SystemClock.uptimeMillis();
        for (int action:new int[]{MotionEvent.ACTION_DOWN,MotionEvent.ACTION_UP}) {
            MotionEvent event=MotionEvent.obtain(down,SystemClock.uptimeMillis(),action,point[0],point[1],0);
            try { sendPointerSync(event); } finally { event.recycle(); }
        }
        waitForIdleSync();
    }

    private void cancelStop(String theme) throws Exception {
        AtomicReference<TextView> button=new AtomicReference<>();
        ui(()->button.set(bottomStop(workspace)));
        tap(button.get());
        AlertDialog dialog=(AlertDialog)field(workspace,"dialog");
        ui(()->{
            check(dialog!=null && dialog.isShowing(),"missing stop confirmation");
            View decor=dialog.getWindow().getDecorView();
            check(find(decor,"停止当前运行？")!=null && find(decor,task.getString("title"))!=null,
                "wrong stop target");
            check("停止".contentEquals(dialog.getButton(AlertDialog.BUTTON_POSITIVE).getText()),"stop action");
            check("取消".contentEquals(dialog.getButton(AlertDialog.BUTTON_NEGATIVE).getText()),"cancel action");
        });
        shot(dialog.getWindow(),dialog.getWindow().getDecorView(),"stop-confirm-"+theme);
        tap(dialog.getButton(AlertDialog.BUTTON_NEGATIVE));
        ui(()->check(!dialog.isShowing() && !(boolean)field(workspace,"writing")
            && bottomStop(workspace)==button.get() && find(workspace,"排队发送").isShown(),"stop cancellation"));
    }

    private WorkspaceView workspace;
    private LanClient client;
    private JSONObject page,task,history;

    private void prepare(Host host,boolean dark) throws Exception {
        Configuration config=new Configuration(host.getResources().getConfiguration());
        config.uiMode=(config.uiMode & ~Configuration.UI_MODE_NIGHT_MASK) |
            (dark?Configuration.UI_MODE_NIGHT_YES:Configuration.UI_MODE_NIGHT_NO);
        host.getResources().updateConfiguration(config,host.getResources().getDisplayMetrics());
        WorkspaceWidgets w=new WorkspaceWidgets(host);
        JSONObject root=node("a","春季展览筹备","done");
        task=node("b","整理观众访谈","working").put("parentId","a").put("queueCount",2)
            .put("canQueue",true).put("queuePreview",new JSONArray().put("再补一组数据").put("生成图表"));
        JSONObject paused=node("c","检查展区动线","failed").put("parentId","a")
            .put("queueFailed",true).put("queueCount",1).put("queuePaused",true);
        JSONObject pending=node("d","确定开幕时间","waiting").put("parentId","a").put("hasPendingQuestion",true);
        page=new JSONObject().put("id","p").put("title","春季展览").put("nodes",new JSONArray().put(root).put(task).put(paused).put(pending));
        JSONArray entries=new JSONArray().put(entry(1,"message","总结访谈，列出需要优先处理的反馈。"))
            .put(entry(2,"progress","读取文件 · 已完成")).put(entry(3,"progress","搜索 · 已完成"))
            .put(entry(4,"message","## 观众反馈\n\n**动线指引**是最常见的问题。\n\n- 入口增设展区地图\n- 在楼梯旁标注无障碍路线"));
        JSONObject chat=new JSONObject().put("state","working").put("entries",entries).put("fileHint","误报");
        ArrayList<JSONObject> saved=new ArrayList<>();
        WorkspaceFeed feed=new WorkspaceFeed(w,x->{},saved::add);
        feed.show(page,task,chat,false);
        check(feed.getCount()==3 && !labels(row(feed,2)).contains("领取"),"no grant");
        check(!labels(row(feed,1)).contains("读取文件"),"compact progress");
        row(feed,1).getChildAt(0).performClick();
        check(labels(row(feed,1)).contains("读取文件"),"progress expands");
        JSONObject invalid=new JSONObject(chat.toString()).put("files",new JSONArray().put(file("","x"))
            .put(file("q","x")).put(file("q","x")).put(file("z","dir/x")));
        feed.show(page,task,invalid,false);
        check(feed.getCount()==3,"invalid grants");
        JSONObject one=file("1","访谈摘要.pdf");
        JSONObject single=new JSONObject(chat.toString()).put("files",new JSONArray().put(one));
        feed.show(page,task,single,false);
        check(row(feed,3).getChildCount()==1 && labels(row(feed,3)).contains("访谈摘要.pdf"),"single compact row");
        row(feed,3).getChildAt(0).performClick();
        check(saved.isEmpty() && row(feed,3).getChildCount()==2,"no implicit download");
        JSONObject withFiles=new JSONObject(chat.toString()).put("files",new JSONArray().put(one)
            .put(file("2","统计表.csv").put("source","hub")));
        feed.show(page,task,withFiles,false);
        check(feed.getCount()==4 && !labels(row(feed,3)).contains("领取"),"one disclosure");
        row(feed,3).getChildAt(0).performClick();
        ViewGroup files=row(feed,3);
        check(files.getChildCount()==3,"two files");
        files.getChildAt(1).performClick();
        check(saved.size()==1 && saved.get(0)==one,"grant identity");
        feed.show(page,task,chat,false);
        files.getChildAt(1).performClick();
        check(saved.size()==1,"stale grant");
        if (dark) task.put("guidance","消息正在排队，请等待送达，勿重复发送。");
        history=dark?chat:withFiles;
        client=new LanClient(host,null);
        workspace=new WorkspaceView(host,client,()->{});
        workspace.pause();
        set(workspace,"page",page);
        paint();
        host.setContentView(workspace,new FrameLayout.LayoutParams(w.dp(320),w.dp(630)));
    }

    private void paint() throws Exception {
        Method paint=WorkspaceView.class.getDeclaredMethod("paint");
        paint.setAccessible(true);
        paint.invoke(workspace);
    }

    private static Object field(Object view,String name) throws Exception {
        Field field=view.getClass().getDeclaredField(name);
        field.setAccessible(true);
        return field.get(view);
    }

    // Join a simulated overview poll so open() cannot start transport work.
    private void openWhileReading(JSONObject selected) throws Exception {
        set(workspace,"reading",true);
        Method open=WorkspaceView.class.getDeclaredMethod("open",JSONObject.class);
        open.setAccessible(true);
        open.invoke(workspace,selected);
    }

    private void earlyDraft(Host host,String theme) throws Exception {
        ui(()->{
            set(workspace,"paused",false);
            set(workspace,"snapshotUntil",android.os.SystemClock.elapsedRealtime()+60000);
            openWhileReading(task);
            android.widget.EditText input=(android.widget.EditText)field(workspace,"editor");
            check(input.isShown() && input.requestFocus(),"draft hidden without summary");
            input.setText("请整理本轮反馈");
            check(field(workspace,"task")==null && field(workspace,"chat")==null,"unverified history");
            check(!find(workspace,"同步中").isEnabled() && !find(workspace,"引用文件").isEnabled(),
                "early action enabled");
            find(workspace,"同步中").performClick();
            workspace.pickTextFile();
            check(!(boolean)field(workspace,"writing") && field(workspace,"textFile")==null,"early dispatch");
            check(workspace.back(),"back during read");
            openWhileReading(task);
            check("请整理本轮反馈".contentEquals(input.getText()),"lost early draft");
            JSONObject replacement=new JSONObject(task.toString()).put("orcaSessionId","new-session");
            JSONObject changed=new JSONObject(page.toString()).put("nodes",new JSONArray().put(replacement));
            Method snapshot=WorkspaceView.class.getDeclaredMethod("applySnapshot",JSONObject.class,String.class);
            snapshot.setAccessible(true);
            snapshot.invoke(workspace,new JSONObject().put("pages",new JSONArray().put(changed)),"");
            check(field(workspace,"node")==null,"replacement kept old chat");
            openWhileReading(replacement);
            check(input.length()==0,"old draft followed replacement");
            check(workspace.back(),"return after replacement");
            set(workspace,"page",page);
            openWhileReading(task);
            check("请整理本轮反馈".contentEquals(input.getText()),"old binding draft lost");
            input.requestFocus();
            input.setSelection(2);
        });
        shot(host,workspace,"sync-"+theme,"返回","更多");
        ui(()->{
            Method read=WorkspaceView.class.getDeclaredMethod("completeRead",JSONObject.class,JSONObject.class);
            read.setAccessible(true);
            read.invoke(workspace,task,history);
            ((Handler)field(workspace,"handler")).removeCallbacks((Runnable)field(workspace,"poll"));
            android.widget.EditText input=(android.widget.EditText)field(workspace,"editor");
            check(input.hasFocus() && input.getSelectionStart()==2 && "请整理本轮反馈".contentEquals(input.getText()),
                "verified history disturbed draft");
            check(find(workspace,"排队发送").isEnabled() && find(workspace,"引用文件").isEnabled(),"verified queue");
            input.setText("");
        });
    }

    private View singleStep(String event,boolean expanded) {
        TextView title=find(workspace,event);
        check(title!=null && title.isShown(),"missing single progress summary");
        View toggle=(View)title.getParent();
        String action=expanded?"已展开，收起":"已收起，展开";
        check(toggle.isClickable() && String.valueOf(toggle.getContentDescription()).endsWith(action),
            "single progress state: "+action);
        TextView detail=find(workspace,"第 1 步\n"+event);
        check(expanded ? detail!=null && detail.isShown() && detail.getGlobalVisibleRect(new Rect())
            : detail==null,"single progress detail: "+action);
        return toggle;
    }

    private void singleProgress(Host host,String theme) throws Exception {
        String event="读取文件 · 已完成";
        AtomicReference<View> toggle=new AtomicReference<>();
        ui(()->{
            JSONArray entries=new JSONArray().put(entry(1,"message","检查访谈记录"))
                .put(entry(2,"progress",event));
            set(workspace,"chat",new JSONObject().put("state","working").put("entries",entries));
            paint();
        });
        shot(host,workspace,"single-"+theme);
        ui(()->toggle.set(singleStep(event,false)));
        tap(toggle.get());
        shot(host,workspace,"single-expanded-"+theme);
        ui(()->toggle.set(singleStep(event,true)));
        tap(toggle.get());
        ui(()->{
            singleStep(event,false);
            set(workspace,"chat",history);
            paint();
        });
    }

    private void checkTail(Host host) throws Exception {
        ui(()->{
            JSONArray entries=new JSONArray();
            for (int i=0;i<80;i++) entries.put(entry(i,"message","历史消息 "+i));
            entries.put(entry(80,"message",new String(new char[850]).replace('\0','文')));
            set(workspace,"chat",new JSONObject().put("entries",entries));
            set(workspace,"follow",true);
            paint();
        });
        shot(host,workspace,"long-tail");
        AtomicReference<View> last=new AtomicReference<>();
        ui(()->{
            WorkspaceFeed feed=(WorkspaceFeed)field(workspace,"feed");
            last.set(feed.list.getChildAt(feed.list.getChildCount()-1));
            check(feed.list.getLastVisiblePosition()==80 && last.get().getBottom()<=feed.list.getHeight(),
                "oversized tail "+feed.list.getLastVisiblePosition()+" bottom "+last.get().getBottom()+" height "+feed.list.getHeight());
            set(workspace,"chat",new JSONObject(field(workspace,"chat").toString()));
            paint();
        });
        waitForIdleSync();
        ui(()->{
            WorkspaceFeed feed=(WorkspaceFeed)field(workspace,"feed");
            check(last.get()==feed.list.getChildAt(feed.list.getChildCount()-1),"identical history rebuilt");
        });
    }

    private void composer(Host host,String theme) throws Exception {
        ui(()->{
            android.widget.EditText input=(android.widget.EditText)field(workspace,"editor");
            input.setText("/status");
            check(!find(workspace,"引用文件").isEnabled(),"file in command");
            check(!find(workspace,"排队发送").isEnabled(),"queued command");
            check(!find(workspace,"/ 指令").isShown(),"queue exposes commands");
            input.setText("");
            check(find(workspace,"引用文件").isEnabled(),"queue file draft");
            JSONObject idle=new JSONObject(task.toString()).put("liveState","done")
                .put("queueCount",0).put("guidance","").put("model","codex-test");
            set(workspace,"node",idle);
            set(workspace,"chat",new JSONObject(history.toString()).put("state","done")
                .put("commandsKnown",true).put("commands",new JSONArray().put("goal").put("status")));
            paint();
        });
        shot(host,workspace,"composer-"+theme,"/ 指令","引用文件","更多");
        ui(()->{
            ArrayList<TextView> stops=new ArrayList<>();
            collectStops(workspace,stops);
            check(stops.isEmpty(),"stop visible after completion");
            android.widget.EditText input=(android.widget.EditText)field(workspace,"editor");
            Object toolbar=field(workspace,"toolbar");
            find(workspace,"/ 指令").performClick();
            android.widget.PopupMenu menu=(android.widget.PopupMenu)field(toolbar,"menu");
            check(menu.getMenu().size()==2,"command whitelist");
            menu.getMenu().performIdentifierAction(menu.getMenu().getItem(0).getItemId(),0);
            check("/goal ".contentEquals(input.getText()),"command insertion");
            check(!find(workspace,"引用文件").isEnabled(),"file in goal");
            input.append("整理访谈");
            find(workspace,"转普通").performClick();
            check("整理访谈".contentEquals(input.getText()),"draft lost");
            find(workspace,"设目标").performClick();
            input.setSelection(7);
            paint();
            check(input.hasFocus() && input.getSelectionStart()==7 && "/goal 整理访谈".contentEquals(input.getText()),"poll disturbed draft");
            find(workspace,"更多").performClick();
            menu=(android.widget.PopupMenu)field(toolbar,"menu");
            check(menu.getMenu().size()==5 && "直连权限说明".contentEquals(menu.getMenu().getItem(4).getTitle()),
                "direct access info missing");
            menu.dismiss();
        });
        shot(host,workspace,"goal-"+theme,"转普通","发送");
        ui(()->{
            set(workspace,"node",task);
            set(workspace,"chat",history);
            paint();
            check(!find(workspace,"排队发送").isEnabled(),"goal sent as queue");
            android.widget.EditText input=(android.widget.EditText)field(workspace,"editor");
            input.setText("");
            find(workspace,"更多").performClick();
            Object toolbar=field(workspace,"toolbar");
            set(workspace,"node",new JSONObject(task.toString()).put("runtime","orca")
                .put("liveState","done").put("queueCount",0).put("guidance",""));
            set(workspace,"chat",new JSONObject(history.toString()).put("state","done"));
            paint();
            check(field(toolbar,"menu")==null,"stale menu");
            check(!find(workspace,"/ 指令").isShown(),"Orca slash");
            check(find(workspace,"引用文件").isEnabled(),"Orca file draft");
            find(workspace,"更多").performClick();
            android.widget.PopupMenu menu=(android.widget.PopupMenu)field(toolbar,"menu");
            check(menu.getMenu().size()==3 && "直连权限说明".contentEquals(menu.getMenu().getItem(2).getTitle()),
                "Orca parent access info missing");
            menu.dismiss();
        });
        shot(host,workspace,"orca-"+theme,"引用文件","更多");
    }

    private void render(Host host,boolean dark) throws Exception {
        String theme=dark?"dark":"light";
        try {
            ui(()->prepare(host,dark));
            shot(host,workspace,"map-"+theme,"脑图","列表","检查更新");
            ui(()->find(workspace,"列表").performClick());
            shot(host,workspace,"tasks-"+theme,"脑图","列表");
            ui(()->{
                check(labels(workspace).contains("队列失败") && labels(workspace).contains("待确认"),"task flags");
                check(labels(workspace).contains("等待子任务"),"parent must agree with map");
                for (String title:new String[]{"春季展览筹备","整理观众访谈","检查展区动线","确定开幕时间",
                        "待发 2   再补一组数据","队列失败 · 1","待确认"}) {
                    TextView item=find(workspace,title);
                    Rect visible=new Rect();
                    check(item!=null && item.isShown() && item.getGlobalVisibleRect(visible)
                        && visible.height()==item.getHeight() && visible.width()==item.getWidth(),
                        "compact list missing or clipped: "+title);
                }
                JSONObject done=new JSONObject(page.toString());
                JSONArray nodes=done.getJSONArray("nodes");
                nodes.getJSONObject(1).put("liveState","done");
                nodes.getJSONObject(3).put("liveState","done").put("hasPendingQuestion",false);
                set(workspace,"page",done);
                paint();
            });
            waitForIdleSync();
            ui(()->{
                check(!labels(workspace).contains("等待子任务"),"stale parent after refresh");
                set(workspace,"page",page);
                paint();
                find(workspace,"脑图").performClick();
            });
            shot(host,workspace,"return-"+theme,"脑图","列表");
            earlyDraft(host,theme);
            shot(host,workspace,"chat-"+theme,"停止","刷新","引用文件");
            cancelStop(theme);
            ui(()->{
                check(!labels(workspace).contains("误报"),"unverified hint");
                check(find(workspace,"排队发送").isShown(),"missing queue action");
                Field field=WorkspaceView.class.getDeclaredField("guidance");
                field.setAccessible(true);
                check(!((View)field.get(workspace)).isShown(),"duplicate ordinary queue notice");
            });
            if (!dark) {
                AtomicReference<View> delivery=new AtomicReference<>();
                ui(()->{
                    TextView title=find(workspace,"交付文件 · 2");
                    check(title!=null,"delivery footer missing after history resize");
                    View toggle=(View)title.getParent();
                    Rect visible=new Rect();
                    check(toggle.isClickable() && toggle.getGlobalVisibleRect(visible)
                        && visible.height()==toggle.getHeight(),"delivery toggle clipped");
                    delivery.set(toggle);
                });
                tap(delivery.get());
                shot(host,workspace,"chat-expanded");
                ui(()->check(labels(workspace).contains("统计表.csv"),"expanded file section"));
            }
            singleProgress(host,theme);
            composer(host,theme);
            checkTail(host);
            ui(()->{
                set(workspace,"node",new JSONObject(task.toString()).put("queueFailed",true)
                    .put("queuePaused",true).put("canQueue",false).put("guidance",""));
                paint();
                check(find(workspace,"请在电脑核对并恢复队列。").isShown(),"missing queue failure warning");
                check(!find(workspace,"引用文件").isEnabled(),"failed queue file");
            });
        } finally {
            ui(()->{
                if (workspace!=null) workspace.close();
                if (client!=null) client.close();
                workspace=null;
                client=null;
            });
        }
    }

    @Override public void onCreate(Bundle args) { super.onCreate(args); start(); }
    @Override public void onStart() {
        Bundle result=new Bundle();
        try {
            Host host=(Host)startActivitySync(new Intent(getTargetContext(),Host.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
            try { render(host,false); render(host,true); }
            finally { runOnMainSync(host::finish); }
        } catch (Throwable t) { result.putString("failure",android.util.Log.getStackTraceString(t)); }
        finish(result.isEmpty()?Activity.RESULT_OK:Activity.RESULT_CANCELED,result);
    }
}
