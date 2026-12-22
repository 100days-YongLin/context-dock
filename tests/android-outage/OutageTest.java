package app.mindflow.mobile;

import android.app.*;
import android.content.Intent;
import android.os.*;
import android.view.*;
import android.widget.*;
import java.lang.reflect.Field;
import java.net.*;
import java.util.function.Predicate;
import java.util.function.BooleanSupplier;
import static app.mindflow.mobile.DeliveryRelay.*;
import static app.mindflow.mobile.OutageRelay.*;

public final class OutageTest extends Instrumentation {
    private Activity activity;
    private WorkspaceView workspace;
    private Bundle args;

    @Override public void onCreate(Bundle arguments) { super.onCreate(arguments); args=arguments; start(); }
    @Override public void onStart() {
        Bundle result=new Bundle();
        try {
            require("app.mindflow.outagefixture".equals(getTargetContext().getPackageName()),"fixture APK only");
            mode=args.getString("mode");
            URL.setURLStreamHandlerFactory(p->!"https".equals(p)?null:new URLStreamHandler(){
                protected URLConnection openConnection(URL url) { return new OutageRelay(url); }
            });
            getUiAutomation();
            samples();
            activity=startActivitySync(new Intent(getTargetContext(),MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
            verify();
            require(failure==null,"unexpected request");
            result.putString("result","passed "+mode+" faults="+faults+" sends="+writes+" claims="+claims+
                " refreshes="+refreshes+" protectionMs="+elapsed);
            finish(-1,result);
        } catch (Throwable t) {
            try { shot(mode+"-failure"); } catch (Throwable ignored) {}
            result.putString("failure",android.util.Log.getStackTraceString(failure==null?t:failure));
            finish(0,result);
        }
    }

    private static Object field(Object o,String name) {
        try {
            Field f=o.getClass().getDeclaredField(name);
            f.setAccessible(true);
            return f.get(o);
        } catch (Exception e) { throw new AssertionError(e); }
    }

    private static View find(View root,Predicate<View> match) {
        if (!root.isShown()) return null;
        if (match.test(root)) return root;
        if (root instanceof ViewGroup group) for (int i=0;i<group.getChildCount();i++) {
            View v=find(group.getChildAt(i),match);
            if (v!=null) return v;
        }
        return null;
    }

    private View await(Predicate<View> predicate) {
        View[] value={null};
        for (int i=0;i<160 && failure==null;i++) {
            runOnMainSync(()->value[0]=find(activity.getWindow().getDecorView(),predicate));
            if (value[0]!=null) return value[0];
            SystemClock.sleep(50);
        }
        throw new AssertionError("expected fixture control missing");
    }

    private View text(String value) {
        return await(v->v instanceof TextView t && value.contentEquals(t.getText()));
    }

    private void shot(String name) throws Exception {
        waitForIdleSync();
        SystemClock.sleep(450);
        android.graphics.Bitmap b=getUiAutomation().takeScreenshot();
        try (var out=getTargetContext().openFileOutput(name+".png",0)) {
            require(b.compress(android.graphics.Bitmap.CompressFormat.PNG,100,out),"capture");
        } finally { b.recycle(); }
    }

    private void verify() throws Exception {
        EditText user=(EditText)await(v->v instanceof EditText t && "账号".contentEquals(t.getHint()));
        EditText pass=(EditText)await(v->v instanceof EditText t && "密码".contentEquals(t.getHint()));
        runOnMainSync(()->{ user.setText("fixture"); pass.setText("isolated"); });
        runOnMainSync(text("登录")::performClick);
        runOnMainSync(text("列表")::performClick);
        View card=text("滨江线周末出行");
        runOnMainSync(()->{
            for (View v=card;v!=null;v=v.getParent() instanceof View parent?parent:null) {
                if (v.isClickable()) { v.performClick(); return; }
                if (v.getParent() instanceof ListView list) {
                    list.performItemClick(v,list.getPositionForView(v),0); return;
                }
            }
        });
        text("换乘指南和出行清单已整理好。");
        workspace=(WorkspaceView)field(activity,"workspace");
        editor=(EditText)field(workspace,"editor");
        send=(View)field(workspace,"send");
        cover=(View)field(workspace,"cover");
        runOnMainSync(()->{editor.setText(DRAFT);editor.setSelection(3);});
        if(mode.equals("send")) { uncertain(); return; }
        if(!mode.equals("chat")) {
            tap(await(v->v instanceof TextView t && t.getText().toString().contains("交付文件")));
            clickFile(0);
            dialogView("PDF",v->has(v,"第 1 页，共 2 页"));
            tap(action("下一页"));
            pageTwo=dialogView("page two",v->has(v,"第 2 页，共 2 页") && v instanceof ImageView);
        }
        shot("before");
        if(mode.equals("revoke") || mode.equals("long")) { protect(); return; }
        until("initial send",()->send.isEnabled());
        View root=activity.getWindow().getDecorView();
        ViewTreeObserver.OnPreDrawListener watch=()->{
            if(cover.isShown() || !editor.isShown() || editor.getSelectionStart()!=3
                    || pageTwo!=null && !pageTwo.isAttachedToWindow()) interrupted=true;
            return true;
        };
        runOnMainSync(()->root.getViewTreeObserver().addOnPreDrawListener(watch));
        for(int status:new int[]{502,503}) {
            interruptRead(status,status==502?"mindflow.getSnapshot":"mindflow.readChat");
            shot("http-"+status);
            retained();
            require(!send.isEnabled(),"send still enabled");
            recover();
            until("send restored",send::isEnabled);
            shot("recovered-"+status);
            retained();
        }
        runOnMainSync(()->root.getViewTreeObserver().removeOnPreDrawListener(watch));
        require(!interrupted,"transient cover, changed cursor or dismissed preview");
        if(pageTwo!=null) {
            closePreview(false);
            require(claims.get()==1,"preview redownloaded");
        }
        require(writes.get()==0,"implicit write");
    }

    private volatile boolean interrupted;
    private long elapsed;
    private EditText editor;
    private View send,cover,pageTwo;
    private void checked(Runnable action) {
        Throwable[] problem={null};
        runOnMainSync(()->{try { action.run(); } catch(Throwable e){problem[0]=e;}});
        if(problem[0]!=null) throw new AssertionError(problem[0]);
    }
    private void retained(){
        checked(()->{
            require(!cover.isShown() && editor.isShown() && DRAFT.contentEquals(editor.getText()),"masked or draft changed");
            require(find(activity.getWindow().getDecorView(),v->has(v,"换乘指南和出行清单已整理好"))!=null,"chat lost");
            if(pageTwo!=null) require(pageTwo.isShown() && pageTwo.isAttachedToWindow() &&
                has(pageTwo,"第 2 页，共 2 页"),"PDF interrupted");
        });
    }
    private void interruptRead(int status,String op) {
        int prior=faults.get();
        failOp=op;
        code=status;
        // The next normal foreground poll must exercise the production retry scheduler.
        until("HTTP "+status,()->faults.get()>prior);
        until("request completed",()->!(boolean)field(workspace,"reading") || (boolean)field(workspace,"closed"));
    }
    private void recover(){
        int prior=histories.get();
        code=0;
        until("automatic recovery",()->histories.get()>prior && !(boolean)field(workspace,"reading") && !cover.isShown());
    }
    private void protect() throws Exception {
        boolean denied=mode.equals("revoke");
        interruptRead(denied?403:503,"mindflow.getSnapshot");
        long start=SystemClock.elapsedRealtime();
        if(!denied) {
            SystemClock.sleep(5000);
            retained();
            shot("short");
        }
        while(SystemClock.elapsedRealtime()-start<(denied?3500:15000) && pageTwo.isAttachedToWindow()) SystemClock.sleep(80);
        elapsed=SystemClock.elapsedRealtime()-start;
        shot("protected");
        checked(()->require(!pageTwo.isAttachedToWindow() && !editor.isShown() &&
            find(activity.getWindow().getDecorView(),v->has(v,"换乘指南和出行清单已整理好"))==null,"sensitive content visible"));
        if(!denied) {
            require(elapsed>=11000 && elapsed<13500,"deadline "+elapsed);
            recover();
            shot("restored");
            require(!pageTwo.isAttachedToWindow() && activity.hasWindowFocus(),"reopened stale PDF");
        }
        require(writes.get()==0 && claims.get()==1,"unexpected work");
    }
    private void uncertain() throws Exception {
        until("send enabled",()->send.isShown() && send.isEnabled());
        allowWrite=true;
        int prior=histories.get();
        tap(send);
        until("write failed",()->writes.get()==1 && !(boolean)field(workspace,"writing"));
        until("reconciliation",()->histories.get()>prior && !(boolean)field(workspace,"reading"));
        shot("uncertain");
        interruptRead(502,"mindflow.getSnapshot");
        recover();
        SystemClock.sleep(4000);
        shot("after");
        retained();
        await(v->has(v,"操作结果未确认"));
        require(writes.get()==1,"resent after recovery");
    }
    private void tap(View target) {
        int[] point=new int[2];
        runOnMainSync(()->target.requestRectangleOnScreen(new android.graphics.Rect(0,0,target.getWidth(),target.getHeight()),true));
        SystemClock.sleep(280);
        runOnMainSync(()->{
            android.graphics.Rect r=new android.graphics.Rect();
            require(target.getGlobalVisibleRect(r),"hidden target");
            point[0]=r.centerX();
            point[1]=r.centerY();
        });
        long start=SystemClock.uptimeMillis();
        for(int action:new int[]{MotionEvent.ACTION_DOWN,MotionEvent.ACTION_UP}) {
            MotionEvent e=MotionEvent.obtain(start,SystemClock.uptimeMillis(),action,point[0],point[1],0);
            e.setSource(InputDevice.SOURCE_TOUCHSCREEN);
            sendPointerSync(e);
            e.recycle();
        }
        waitForIdleSync();
    }
    private void until(String reason,BooleanSupplier ok) {
        for(int i=0;i<160 && failure==null;i++) {
            boolean[] ready={false};
            runOnMainSync(()->ready[0]=ok.getAsBoolean());
            if(ready[0]) return;
            SystemClock.sleep(60);
        }
        throw new AssertionError(reason);
    }
    private View row(int i) {
        return await(v->v instanceof TextView t && t.getText().toString().contains(names[i]));
    }
    private void clickFile(int i) {
        expected=i;
        tap(row(i));
    }
    private View inDialog(Predicate<View> matcher) {
        for(View root:android.view.inspector.WindowInspector.getGlobalWindowViews()) {
            if(root==activity.getWindow().getDecorView() || !root.isShown()) continue;
            View v=find(root,matcher);
            if(v!=null) return v;
        }
        return null;
    }
    private View dialogView(String label,Predicate<View> match) {
        View[] v={null};
        until("missing "+label,()->(v[0]=inDialog(match))!=null);
        return v[0];
    }
    private static boolean has(View v,String label) {
        return v instanceof TextView t && t.getText().toString().contains(label)
            || v.getContentDescription()!=null && v.getContentDescription().toString().contains(label);
    }
    private View action(String text) {
        return dialogView(text,v->v.isClickable() && v.isEnabled() && has(v,text));
    }
    private void closePreview(boolean back) {
        if(back) sendKeyDownUpSync(KeyEvent.KEYCODE_BACK);
        else tap(action("返回"));
        until("return to conversation",()->activity.hasWindowFocus() && inDialog(v->has(v,"另存"))==null);
        text("换乘指南和出行清单已整理好。");
    }
}
