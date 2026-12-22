package app.mindflow.mobile;

import android.app.*;
import android.content.Intent;
import android.graphics.Bitmap;
import android.os.*;
import android.view.*;
import android.widget.*;
import java.io.*;
import java.net.*;
import java.util.*;
import java.util.function.Predicate;

public final class ResumeTest extends Instrumentation {
    private Activity activity;
    private String mode;

    @Override public void onCreate(Bundle b) {
        super.onCreate(b);
        mode=b.getString("mode");
        start();
    }
    static void check(boolean ok,String reason) {
        if (!ok) throw new AssertionError(reason);
    }
    private View find(View view,Predicate<View> matches) {
        if (!view.isShown()) return null;
        if (matches.test(view)) return view;
        if (view instanceof ViewGroup g) for (int i=0;i<g.getChildCount();i++) {
            View child=find(g.getChildAt(i),matches);
            if (child!=null) return child;
        }
        return null;
    }
    private View await(String label,Predicate<View> matches) {
        View[] result={null};
        long end=SystemClock.elapsedRealtime()+10000;
        do {
            runOnMainSync(()->result[0]=find(activity.getWindow().getDecorView(),matches));
            if (result[0]!=null) return result[0];
            SystemClock.sleep(50);
        } while (SystemClock.elapsedRealtime()<end);
        throw new AssertionError("missing "+label+" "+Fixture.unexpected);
    }
    private View text(String s) {return await(s,v->v instanceof TextView t && s.contentEquals(t.getText()));}
    private void click(String s) {
        View button=text(s);
        runOnMainSync(button::performClick);
        waitForIdleSync();
    }
    private void shot(String name) throws Exception {
        waitForIdleSync();
        SystemClock.sleep(100);
        if (!name.equals("failure")) {
            var active=getUiAutomation().getRootInActiveWindow();
            for (int i=0;i<20 && (active==null || !getTargetContext().getPackageName().equals(active.getPackageName()));i++) {
                SystemClock.sleep(40);
                active=getUiAutomation().getRootInActiveWindow();
            }
            check(active!=null && getTargetContext().getPackageName().equals(active.getPackageName()),
                "test window obscured");
        }
        Bitmap bitmap=getUiAutomation().takeScreenshot();
        try (OutputStream out=getTargetContext().openFileOutput(name+".png",0)) {
            check(bitmap.compress(Bitmap.CompressFormat.PNG,100,out),"screenshot");
        } finally {bitmap.recycle();}
    }
    private void login() throws Exception {
        EditText user=(EditText)await("account",v->v instanceof EditText t && "账号".contentEquals(t.getHint()));
        EditText pass=(EditText)await("password",v->v instanceof EditText t && "密码".contentEquals(t.getHint()));
        runOnMainSync(()->{user.setText("fixture");pass.setText("spring-demo");});
        click("登录");
        click("列表");
        select("任务甲");
        await("initial",contains("甲旧正文"));
    }
    private void select(String name) {
        View row=text(name);
        runOnMainSync(()->{
            for(View v=row;v!=null;v=v.getParent() instanceof View parent?parent:null) {
                if (v.isClickable()) {v.performClick();return;}
                if (v.getParent() instanceof ListView list) {
                    int i=list.getPositionForView(v);
                    list.performItemClick(v,i,list.getItemIdAtPosition(i));
                    return;
                }
            }
        });
    }
    private Predicate<View> contains(String s) {
        return v->v instanceof TextView t && t.getText().toString().contains(s);
    }
    private boolean shown(String s) {
        boolean[] found={false};
        runOnMainSync(()->found[0]=find(activity.getWindow().getDecorView(),contains(s))!=null);
        return found[0];
    }
    private volatile int pauses,resumes;
    private volatile long resumed,preview,updated;
    private volatile boolean watching,leak,locked;
    private String metrics="";
    @Override public void callActivityOnPause(Activity a) {
        super.callActivityOnPause(a);
        maskingFailed |= !masked(a);
        pauses++;
    }
    @Override public void callActivityOnResume(Activity a) {
        if (pauses>0) maskingFailed |= !masked(a);
        resumed=SystemClock.elapsedRealtime();
        super.callActivityOnResume(a);
        resumes++;
    }
    private void shell(String command) throws Exception {
        try(InputStream in=new ParcelFileDescriptor.AutoCloseInputStream(getUiAutomation().executeShellCommand(command))) {
            while(in.read()!=-1) {}
        }
    }
    private void cycle(boolean home) throws Exception {
        int p=pauses,r=resumes;
        PowerManager power=activity.getSystemService(PowerManager.class);
        shell(home?"input keyevent 3":"input keyevent 223");
        for(int i=0;i<100 && (pauses==p || !home && power.isInteractive());i++) SystemClock.sleep(50);
        check(pauses>p && (home || !power.isInteractive()),"no pause");
        for (int i=0;i<10;i++) {
            SystemClock.sleep(100);
            runOnMainSync(()->maskingFailed |= !masked(activity));
        }
        check(!maskingFailed,"background root exposed");
        Fixture.fresh=true;
        Fixture.denied=mode.equals("revoked")?401:mode.equals("unshare")?403:0;
        Fixture.rebound=mode.equals("rebind");
        Fixture.delay=mode.equals("wake")?2000:800;
        watching=true;
        if (home) activity.getSystemService(ActivityManager.class).getAppTasks().get(0).moveToFront();
        else {
            shell("input keyevent 224");
            shell("wm dismiss-keyguard");
        }
        for(int i=0;i<100 && resumes==r;i++) SystemClock.sleep(50);
        check(resumes>r && power.isInteractive(),"no resume");
    }
    private void draft(String value) {
        EditText field=(EditText)await("editor",v->v instanceof EditText && v.isEnabled());
        runOnMainSync(()->field.setText(value));
    }
    private volatile boolean maskingFailed,covered;
    private ListView feed;
    private EditText editor;
    private int first,offset;
    private boolean masked(Activity a) {
        ViewGroup content=a.findViewById(android.R.id.content);
        return content.getChildCount()==1 && content.getChildAt(0).getVisibility()!=View.VISIBLE;
    }
    private void position() throws Exception {
        feed=(ListView)await("long transcript",v->v instanceof ListView l && l.getCount()>=45);
        editor=(EditText)text("甲草稿");
        runOnMainSync(()->{
            feed.setSelectionFromTop(16,-31);
            editor.setSelection(1);
        });
        shot("before");
        runOnMainSync(()->{
            first=feed.getFirstVisiblePosition();
            offset=feed.getChildAt(0).getTop();
        });
        check(first>0 && feed.getLastVisiblePosition()<44,"middle anchor");
    }
    private void verifyPosition() {
        boolean[] ok={false};
        runOnMainSync(()->ok[0]=feed.isShown() && editor.isShown() && editor.getSelectionStart()==1
            && editor.getSelectionEnd()==1 && first==feed.getFirstVisiblePosition()
            && offset==feed.getChildAt(0).getTop() && "甲草稿".contentEquals(editor.getText()));
        check(ok[0],"scroll or cursor changed");
    }
    private void outage() throws Exception {
        boolean write=mode.equals("uncertain");
        Fixture.anchor=!write;
        login();
        draft(write?"排队样例":"甲草稿");
        if (write) {
            Fixture.writeError=503;
            click("排队发送");
            await("unknown outcome",contains("未确认"));
            int after=Fixture.snapshots.get();
            for (int i=0;i<100 && Fixture.snapshots.get()<=after;i++) SystemClock.sleep(60);
            check(Fixture.snapshots.get()>after && Fixture.writes.get()==1 && shown("排队样例"),"replayed write or lost draft");
            shot("uncertain");
            return;
        }
        position();
        if (mode.equals("history503")) Fixture.historyError=503;
        else Fixture.denied=mode.equals("timeout")?-1:502;
        click("刷新");
        if (getTargetContext().getPackageManager().getPackageInfo(getTargetContext().getPackageName(),0).getLongVersionCode()==31) {
            await("old blocking cover",contains("连接中断"));
            check(!feed.isShown(),"old feed still visible");
            shot("blocking");
            metrics=" baselineCovered=true";
            return;
        }
        await("retained read",contains("网络波动"));
        verifyPosition();
        View send=text("排队发送");
        check(!send.isEnabled(),"send enabled during outage");
        runOnMainSync(send::performClick);
        check(Fixture.writes.get()==0,"stale send callback");
        shot("retry");
        if (mode.equals("retryDenied")) {
            Fixture.denied=403;
            text("调研电脑");
            check(!shown("甲旧正文") && !shown("甲草稿") && Fixture.writes.get()==0,"retained after revocation");
            return;
        }
        if (mode.equals("prolonged")) {
            SystemClock.sleep(13000);
            check(!shown("甲旧正文") && shown("重新连接"),"unbounded retention");
        }
        long restored=SystemClock.elapsedRealtime();
        Fixture.denied=Fixture.historyError=0;
        await("automatic recovery",v->v instanceof TextView t && "排队发送".contentEquals(t.getText()) && t.isEnabled());
        if (!mode.equals("prolonged")) verifyPosition();
        check(!shown("网络波动") && !shown("禁止展示") && Fixture.writes.get()==0,"unexpected recovery");
        metrics=" recoveryMs="+(SystemClock.elapsedRealtime()-restored)+" writes="+Fixture.writes;
        shot("recovered");
    }

    private void verify() throws Exception {
        if (java.util.Arrays.asList("snapshot502","history503","timeout","prolonged","retryDenied","uncertain").contains(mode)) {
            outage();
            return;
        }
        Fixture.anchor=mode.equals("anchor");
        Fixture.gated=Fixture.anchor || mode.equals("early");
        login();
        boolean queue=mode.equals("queue"),late=mode.equals("late");
        boolean modern=getTargetContext().getPackageManager().getPackageInfo(getTargetContext().getPackageName(),0).getLongVersionCode()>=14;
        draft(queue?"排队样例":"甲草稿");
        if (Fixture.anchor) position();
        runOnMainSync(()->{
            View root=activity.getWindow().getDecorView();
            root.getViewTreeObserver().addOnPreDrawListener(()->{
                if (watching) {
                    if (find(root,contains("正在核对连接"))!=null) covered=true;
                    if (Fixture.gated && Fixture.release.getCount()>0 && find(root,contains("甲新正文"))!=null) leak=true;
                    long now=SystemClock.elapsedRealtime();
                    if (preview==0 && find(root,contains("甲旧正文"))!=null) preview=now;
                    if (updated==0 && find(root,contains("甲新正文"))!=null) updated=now;
                    if (find(root,contains("禁止展示"))!=null || find(root,contains("迟到旧消息"))!=null) leak=true;
                }
                return true;
            });
        });
        if (late || queue) {
            Fixture.holdRead.set(late);
            click(queue?"排队发送":"刷新");
            check(Fixture.entered.await(5,java.util.concurrent.TimeUnit.SECONDS),"missing held call");
        }
        int snapshots=Fixture.snapshots.get(),reads=Fixture.reads.get();
        cycle(late);
        check(!maskingFailed,"root exposed before resume");
        if (Fixture.gated) {
            check(Fixture.entered.await(4,java.util.concurrent.TimeUnit.SECONDS)
                && Fixture.historyReady.await(4,java.util.concurrent.TimeUnit.SECONDS),"parallel history");
            SystemClock.sleep(400);
            shot("checking");
            check(shown("甲旧正文") && !shown("甲新正文") && shown("甲草稿"),"history before snapshot");
            if (Fixture.anchor) verifyPosition();
            // Exercise the callback as well as the disabled UI while snapshot is held.
            View send=await("sync",v->v instanceof Button && contains("同步中").test(v));
            check(!send.isEnabled(),"enabled before snapshot");
            runOnMainSync(send::performClick);
            SystemClock.sleep(250);
            check(Fixture.writes.get()==0,"early dispatch");
            Fixture.release.countDown();
        }
        if (mode.equals("wake")) {
            SystemClock.sleep(240);
            shot("checking");
            check(shown("甲旧正文")==modern,"unexpected preview state");
            if (modern) {
                text("甲草稿");
                runOnMainSync(()->{
                    View root=activity.getWindow().getDecorView();
                    View send=find(root,v->v instanceof Button && (contains("同步中").test(v) || contains("核对中").test(v)));
                    View stop=find(root,v->"停止当前运行".contentEquals(String.valueOf(v.getContentDescription())));
                    locked=send!=null && !send.isEnabled() && (stop==null || !stop.isEnabled());
                });
                check(locked,"actions before verification");
            }
        }
        if (Fixture.anchor) {
            await("verified",v->v.isEnabled() && contains("排队发送").test(v));
            SystemClock.sleep(250);
            verifyPosition();
        } else if (Fixture.denied!=0) {
            text(Fixture.denied==401?"登录":"调研电脑");
            SystemClock.sleep(600);
            check(!shown("甲旧正文") && !shown("甲草稿"),"revoked content");
        } else if (Fixture.rebound) {
            await("session change",contains("任务或会话已变化"));
            check(!shown("甲草稿") && !shown("甲旧正文"),"content after rebind");
            select("任务甲");
            await("new session",contains("替换正文"));
            check(!shown("甲草稿") && !shown("甲旧正文"),"rebound content");
        } else {
            await("fresh",contains("甲新正文"));
            if (!queue) text("甲草稿");
            if (mode.equals("wake")) {
                await("send restored",v->v.isEnabled() && contains("排队发送").test(v));
                check(updated>0 && (!modern || preview>0 && preview<updated),"missing draw");
            }
            if (late) {
                click("返回");
                select("任务乙");
                await("B",contains("乙正文"));
                check(!shown("甲草稿"),"draft leaked");
                draft("乙草稿");
            }
            if (late || queue) {
                Fixture.release.countDown();
                check(Fixture.delivered.await(5,java.util.concurrent.TimeUnit.SECONDS),"late reply missing");
                SystemClock.sleep(2800);
            }
            if (late) {
                text("乙草稿");
                check(shown("乙正文") && !shown("甲新正文"),"stale A");
                shot("task-b");
                click("返回");
                check(!shown("甲草稿") && !shown("甲旧正文"),"content after rebind");
            select("任务甲");
                text("甲草稿");
                check(!shown("乙草稿"),"stale B");
            }
            if (queue) await("queue",v->!(v instanceof EditText) && contains("排队样例").test(v));
        }
        shot("after");
        if (modern && (Fixture.gated || mode.equals("wake") || late || queue))
            check(!covered,"full screen connection check");
        check(!leak,"unverified response drawn");
        check(Fixture.writes.get()==(queue?1:0),"unexpected write count");
        metrics=" backgroundHidden=true covered="+covered+" anchor="+first+","+offset+" previewMs="+(preview==0?"none":preview-resumed)+" freshMs="+(updated==0?"none":updated-resumed)
            +" snapshots="+(Fixture.snapshots.get()-snapshots)+" reads="+(Fixture.reads.get()-reads)+" writes="+Fixture.writes;
    }
    @Override public void onStart() {
        Bundle result=new Bundle();
        try {
            check("app.mindflow.resumetest".equals(getTargetContext().getPackageName()),"test APK only");
            URL.setURLStreamHandlerFactory(p->!"https".equals(p)?null:new URLStreamHandler(){
                protected URLConnection openConnection(URL url) {return new Fixture(url);}
            });
            getUiAutomation(); // Observe window changes from the initial launch.
            activity=startActivitySync(new Intent(getTargetContext(),MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
            verify();
            check(Fixture.unexpected.isEmpty(),Fixture.unexpected);
            result.putString("result","passed "+mode+metrics);
            finish(-1,result);
        } catch(Throwable failure) {
            try {shot("failure");} catch(Throwable ignored) {}
            result.putString("failure",android.util.Log.getStackTraceString(failure));
            finish(0,result);
        }
    }
}
