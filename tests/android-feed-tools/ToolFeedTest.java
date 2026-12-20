package app.mindflow.mobile;

import android.app.Activity;
import android.app.AlertDialog;
import android.app.Instrumentation;
import android.content.Intent;
import android.graphics.Rect;
import android.os.Bundle;
import android.os.SystemClock;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewGroup;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.TextView;

import org.json.JSONArray;
import org.json.JSONObject;

import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

/** Offline instrumentation: the real stop dialog is cancelled without dispatching a write. */
public final class ToolFeedTest extends Instrumentation {
    public static final class Host extends Activity {}
    private WorkspaceView workspace;
    private WorkspaceFeed feed;
    private Button source;
    private LanClient client;
    private JSONObject history,task,page;

    private static void check(boolean ok,String reason) {
        if (!ok) throw new AssertionError(reason);
    }

    private static Field field(String name) throws Exception {
        Field field=WorkspaceView.class.getDeclaredField(name);
        field.setAccessible(true);
        return field;
    }

    private interface Action { void run() throws Exception; }

    private void ui(Action action) throws Exception {
        AtomicReference<Throwable> error=new AtomicReference<>();
        runOnMainSync(()->{
            try { action.run(); } catch (Throwable t) { error.set(t); }
        });
        if (error.get()!=null) throw new AssertionError(error.get());
        waitForIdleSync();
        if (workspace!=null && workspace.isAttachedToWindow()) {
            CountDownLatch rendered=new CountDownLatch(1);
            workspace.postOnAnimation(()->workspace.postOnAnimation(rendered::countDown));
            check(rendered.await(5,TimeUnit.SECONDS),"render timeout");
        }
    }

    private static View find(View root,String label) {
        if (label.contentEquals(String.valueOf(root.getContentDescription()))
            || root instanceof TextView t && label.contentEquals(t.getText())) return root;
        if (root instanceof ViewGroup group) for (int i=0;i<group.getChildCount();i++) {
            View child=find(group.getChildAt(i),label);
            if (child!=null) return child;
        }
        return null;
    }

    private View find(String label) { return find(feed.list,label); }

    private void tap(String label) throws Exception {
        Rect rect=new Rect();
        ui(()->{
            View control=find(label);
            check(control!=null && control.isClickable() && control.isEnabled()
                && control.getGlobalVisibleRect(rect),"unavailable control: "+label);
            int[] xy=new int[2];
            control.getLocationOnScreen(xy);
            rect.offsetTo(xy[0],xy[1]);
        });
        long down=SystemClock.uptimeMillis();
        for (int action:new int[]{MotionEvent.ACTION_DOWN,MotionEvent.ACTION_UP}) {
            MotionEvent event=MotionEvent.obtain(down,SystemClock.uptimeMillis(),action,rect.centerX(),rect.centerY(),0);
            try { sendPointerSync(event); } finally { event.recycle(); }
        }
        waitForIdleSync();
    }

    private static JSONObject step(int id,String text) throws Exception {
        return new JSONObject().put("ordinal",id).put("kind","progress").put("role","assistant").put("text",text);
    }

    private void prepare(Host host) throws Exception {
        client=new LanClient(host,null);
        workspace=new WorkspaceView(host,client,()->{});
        source=(Button)field("stop").get(workspace);
        feed=(WorkspaceFeed)field("feed").get(workspace);
        feed.bindStop(source);
        task=new JSONObject().put("id","n").put("title","示例任务").put("agent","codex")
            .put("runtime","direct").put("liveState","working").put("orcaSessionId","demo");
        page=new JSONObject().put("id","p").put("nodes",new JSONArray().put(task));
        JSONArray entries=new JSONArray().put(step(1,"命令 · 执行中"))
            .put(step(2,"下一轮").put("kind","message").put("role","user"))
            .put(step(3,"读取文件 · 已完成").put("toolName","read_file"))
            .put(step(4,"命令 · 执行中").put("toolName","shell"))
            .put(step(5,"命令 · 已完成").put("toolName","shell"));
        history=new JSONObject().put("entries",entries).put("state","working").put("orcaSessionId","demo");
        field("paused").set(workspace,false);
        field("page").set(workspace,page);
        field("node").set(workspace,task);
        field("chat").set(workspace,history);
        Method paint=WorkspaceView.class.getDeclaredMethod("paint");
        paint.setAccessible(true);
        paint.invoke(workspace);
        WorkspaceWidgets w=new WorkspaceWidgets(host);
        host.setContentView(workspace,new FrameLayout.LayoutParams(w.dp(320),w.dp(630)));
    }

    private void verify() throws Exception {
        String summary="正在执行 3 步，read_file、shell";
        String stop="停止本轮处理，需确认";
        ui(()->{
            check(feed.getCount()==3,"adjacent batches crossed a message");
            check(find("命令 · 记录")!=null,"old turn reported as running");
            check(find("正在处理…")!=null,"invalid indicator");
        });
        tap(summary+"，已收起，展开");
        ui(()->check(find("第 2 步\nshell · 命令 · 执行中")!=null,"missing step details"));
        tap(summary+"，已展开，收起");
        tap(stop);
        ui(()->{
            AlertDialog dialog=(AlertDialog)field("dialog").get(workspace);
            check(dialog!=null && dialog.isShowing(),"missing native confirmation");
            View decor=dialog.getWindow().getDecorView();
            check(find(decor,"停止当前运行？")!=null && find(decor,"示例任务")!=null,"wrong stop target");
            dialog.getButton(AlertDialog.BUTTON_NEGATIVE).performClick();
        });
        AtomicReference<View> old=new AtomicReference<>();
        ui(()->{
            check(!field("writing").getBoolean(workspace),"cancel sent a request");
            old.set(find(stop));
            source.setEnabled(false);
        });
        ui(()->{
            check(!old.get().isEnabled(),"disabled stop source");
            source.setEnabled(true);
            task.put("liveState","done");
            feed.show(page,task,history,false);
        });
        ui(()->{
            check(find(stop)==null && find("正在处理…")==null,"stale live state");
            old.get().performClick();
            check(!((AlertDialog)field("dialog").get(workspace)).isShowing(),"stale stop clicked");
            task.put("liveState","working");
            feed.show(page,task,new JSONObject().put("entries",history.getJSONArray("entries")),false);
        });
        ui(()->{
            check(find(stop)==null,"preview offered stop");
            feed.show(page,task,history,false);
        });
        ui(()->check(find(stop)!=null,"state-only refresh did not restore stop"));
    }

    @Override public void onCreate(Bundle args) { super.onCreate(args); start(); }

    @Override public void onStart() {
        Bundle result=new Bundle();
        try {
            Host host=(Host)startActivitySync(new Intent(getTargetContext(),Host.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
            try { ui(()->prepare(host)); verify(); }
            finally {
                ui(()->{
                    if (workspace!=null) workspace.close();
                    if (client!=null) client.close();
                    host.finish();
                });
            }
        } catch (Throwable t) { result.putString("failure",android.util.Log.getStackTraceString(t)); }
        finish(result.isEmpty()?Activity.RESULT_OK:Activity.RESULT_CANCELED,result);
    }
}
