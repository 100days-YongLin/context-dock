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

public final class LiveTest extends Instrumentation {
    private Activity activity;
    private boolean old, stale, hint, visual, verifyProgress;

    @Override public void onCreate(Bundle b) {
        super.onCreate(b);
        verifyProgress="visual-progress".equals(b.getString("phase"));
        visual=verifyProgress || "visual".equals(b.getString("phase"));
        old="old".equals(b.getString("phase"));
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
        SystemClock.sleep(450);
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
        text("备用电脑");
        check(Fixture.snapshots==0,"auto entry");
        shot("01-devices");
        click("进入");
        text("公交调研");
        if (visual) shot("01-canvas");
        click("列表");
        View row=text("站点核对");
        if (visual) shot("01-tasks");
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
    private void visible(String s) {
        View v=await(s,contains(s));
        waitForIdleSync();
        boolean[] ok={false};
        runOnMainSync(()->{
            android.graphics.Rect rect=new android.graphics.Rect();
            ok[0]=v.getGlobalVisibleRect(rect) && rect.height()>=v.getHeight()-1 && rect.width()>=v.getWidth()-1;
        });
        check(ok[0],"clipped "+s);
    }
    private void refresh(String stage) {
        Fixture.stage=stage;
        click("刷新");
        for(int i=0;i<100 && !stage.equals(Fixture.read);i++) SystemClock.sleep(50);
        check(stage.equals(Fixture.read),"not refreshed "+stage+" "+Fixture.unexpected);
        SystemClock.sleep(300);
    }
    private void type(String message) {
        EditText field=(EditText)await("editor",v->v instanceof EditText && v.isEnabled());
        runOnMainSync(()->field.setText(message));
        waitForIdleSync();
    }
    private void toggleProgress(String action) {
        View row=await(action,v->v.isClickable() && v.getContentDescription()!=null
            && v.getContentDescription().toString().startsWith("读取文件")
            && v.getContentDescription().toString().endsWith(action));
        runOnMainSync(row::performClick);
        waitForIdleSync();
    }
    private void retry() throws Exception {
        click("发送");
        android.view.accessibility.AccessibilityNodeInfo action=null;
        for (int i=0;i<50 && action==null;i++) {
            var root=getUiAutomation().getRootInActiveWindow();
            if (root!=null) for (var item:root.findAccessibilityNodeInfosByText("确认发送"))
                if (item.isClickable() && "确认发送".contentEquals(item.getText())) action=item;
            if (action==null) SystemClock.sleep(100);
        }
        check(action!=null,"retry confirmation missing");
        shot("10-confirm");
        check(Fixture.failures==1 && Fixture.retries==0,"sent before confirmation");
        Fixture.confirmed=true;
        check(action.performAction(android.view.accessibility.AccessibilityNodeInfo.ACTION_CLICK),"confirm retry");
        await("cleared after retry",v->Fixture.retries==1 && v instanceof EditText t && t.length()==0);
        shot("11-retry");
        check(Fixture.retries==1 && Fixture.failures==1 && Fixture.queued==1,"duplicate write");
    }
    private void verify() throws Exception {
        login();
        visible("正在比对站点");
        shot("02-working");
        if (!old) check(!shown("普通消息将排队"),"queue capability shown as warning");
        refresh("progress");
        shot("03-progress");
        if (verifyProgress) {
            toggleProgress("展开");
            visible("第 1 步");
            shot("03-expanded");
            toggleProgress("收起");
            await("collapsed",v->v.isClickable() && String.valueOf(v.getContentDescription()).endsWith("已收起，展开"));
            check(!shown("第 1 步"),"progress remained expanded");
        }
        if (old) {
            check(!shown("排队发送"),"baseline changed");
            refresh("queued");
        } else {
            visible("读取文件");
            type("请补充夜间班次");
            click("排队发送");
            await("queued",v->Fixture.queued==1 && "queued".equals(Fixture.read));
            SystemClock.sleep(400);
        }
        shot("04-queued");
        if (!old) {
            visible("请补充夜间班次");
            visible("排队发送");
            check(!shown("消息正在排队") && !shown("普通消息将排队"),"duplicate queue warning");
            check(!shown("已加入待发队列"),"queue receipt duplicates the live preview");
        }
        refresh("waiting");
        shot("05-waiting");
        visible("选择核对范围");
        if (visual) visible("请补充夜间班次");
        visible("提交答复");
        check(!shown("排队发送"),"pending queue enabled");
        refresh("done");
        shot("06-done");
        visible("已核对全部站点");
        stale=shown("已加入待发队列");
        if (!old) check(!stale,"queue receipt survived completion");
        hint=shown("文件在其他设备");
        check(hint==old && !shown("领取  ") && !shown("交付文件"),"file notice");
        check(!shown("提交答复"),"stale question");
        visible("请补充夜间班次");
        type("保留这条草稿");
        EditText draft=(EditText)text("保留这条草稿");
        runOnMainSync(()->{
            draft.requestFocus();
            activity.getSystemService(android.view.inputmethod.InputMethodManager.class).showSoftInput(draft,0);
        });
        SystemClock.sleep(500);
        shot("06-keyboard");
        visible("保留这条草稿");
        visible("已核对全部站点");
        click("发送");
        await("failed",v->Fixture.failures==1);
        SystemClock.sleep(350);
        shot("07-failure");
        if (!old) visible("操作结果未确认");
        visible("保留这条草稿");
        Fixture.offline=true;
        click("刷新");
        await("retry",contains("重试"));
        shot("08-offline");
        Fixture.read="";
        Fixture.offline=false;
        await("reconnect",v->"done".equals(Fixture.read) && contains("已核对全部站点").test(v));
        shot("09-restored");
        visible("保留这条草稿");
        if (!old) visible("操作结果未确认");
        check(Fixture.drops>0 && Fixture.failures==1 && Fixture.queued==(old?0:1),"replay");
        if (visual) retry();
    }
    @Override public void onStart() {
        Bundle result=new Bundle();
        try {
            check("app.mindflow.livetest".equals(getTargetContext().getPackageName()),"test APK only");
            URL.setURLStreamHandlerFactory(p->!"https".equals(p)?null:new URLStreamHandler(){
                protected URLConnection openConnection(URL url) {return new Fixture(url);}
            });
            try (InputStream in=getTargetContext().getAssets().open("scenes.json")) {Fixture.scenes=new org.json.JSONObject(new String(in.readAllBytes(),"UTF-8"));}
            activity=startActivitySync(new Intent(getTargetContext(),MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
            verify();
            check(Fixture.unexpected.isEmpty(),Fixture.unexpected);
            result.putString("result","passed staleQueueNotice="+stale+" legacyHint="+hint+" logins="+Fixture.logins+" queued="+Fixture.queued+" failures="+Fixture.failures+" retries="+Fixture.retries+" drops="+Fixture.drops+" read="+Fixture.read);
            finish(-1,result);
        } catch(Throwable failure) {
            try {shot("failure");} catch(Throwable ignored) {}
            result.putString("failure",android.util.Log.getStackTraceString(failure));
            finish(0,result);
        }
    }
}
