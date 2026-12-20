package app.mindflow.mobile;

import android.app.*;
import android.content.Intent;
import android.os.*;
import android.view.*;
import android.widget.*;
import java.lang.reflect.Field;
import java.net.*;
import java.util.function.Predicate;
import static app.mindflow.mobile.HistoryRelay.*;

public final class HistoryTest extends Instrumentation {
    private Activity activity;
    private WorkspaceView workspace;
    private Bundle args;

    @Override public void onCreate(Bundle arguments) { super.onCreate(arguments); args=arguments; start(); }
    @Override public void onStart() {
        Bundle result=new Bundle();
        try {
            require("app.mindflow.historyfixture".equals(getTargetContext().getPackageName()),"fixture APK only");
            mode=args.getString("mode","offline");
            URL.setURLStreamHandlerFactory(p->!"https".equals(p)?null:new URLStreamHandler(){
                protected URLConnection openConnection(URL url) { return new HistoryRelay(url); }
            });
            getUiAutomation();
            activity=startActivitySync(new Intent(getTargetContext(),MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
            verify();
            require(failure==null,"unexpected request");
            result.putString("result","passed "+mode+" configs="+writes+" runs="+runs);
            finish(-1,result);
        } catch (Throwable t) {
            try { shot("failure"); } catch (Throwable ignored) {}
            result.putString("failure",android.util.Log.getStackTraceString(failure==null?t:failure));
            finish(0,result);
        } finally { release.countDown(); }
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

    private AlertDialog dialog() {
        await(v->v==workspace && field(workspace,"dialog") instanceof AlertDialog d && d.isShowing());
        return (AlertDialog)field(workspace,"dialog");
    }

    private void shot(String name) throws Exception {
        waitForIdleSync();
        SystemClock.sleep(250);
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
        if (mode.startsWith("same-")) {
            Predicate<View> enter=v->"进入 调研电脑".contentEquals(String.valueOf(v.getContentDescription()));
            View first=await(enter);
            View second=await(v->v!=first && enter.test(v));
            shot("devices");
            runOnMainSync((old()?first:second)::performClick);
        }
        runOnMainSync(text("列表")::performClick);
        View card=text("调研任务");
        runOnMainSync(()->{
            for (View v=card;v!=null;v=v.getParent() instanceof View parent?parent:null) {
                if (v.isClickable()) { v.performClick(); return; }
                if (v.getParent() instanceof ListView list) {
                    list.performItemClick(v,list.getPositionForView(v),0); return;
                }
            }
        });
        text("原卡历史");
        workspace=(WorkspaceView)field(activity,"workspace");
        EditText input=(EditText)field(workspace,"editor");
        Button send=(Button)field(workspace,"send");
        boolean baseline="1".equals(args.getString("baseline"));
        if (authorized()) await(v->v==workspace && catalogs.get()==1);
        shot("open");
        require(writes.get()==0 && runs.get()==0,"implicit write");
        if (direct()) {
            await(v->v==input && v.isEnabled());
            runOnMainSync(()->{ input.setText("继续调研"); });
            await(v->v==send && v.isEnabled());
            runOnMainSync(send::performClick);
            text("直连回执");
            text("原卡历史");
            require(runs.get()==1 && writes.get()==0,"direct send");
            shot("result");
            return;
        }
        require(!send.isShown(),"unconfigured send");
        if (baseline) {
            require(!input.isShown(),"baseline editor unexpectedly visible");
            if (old()) text("历史对话 · 仅供查看");
        } else {
            await(v->v==input && v.isEnabled());
            runOnMainSync(()->input.setText("继续调研"));
            shot("draft");
        }
        if (old()) {
            if (!baseline) require(!text("用 Codex 继续").isEnabled(),"ungranted continuation");
            runOnMainSync(()->((View)field(workspace,"titles")).performClick());
            waitForIdleSync();
            require(!workspace.canConfigure() && catalogs.get()==0 && writes.get()==0 && runs.get()==0,"unauthorized");
            return;
        }
        release.countDown();
        if (mode.equals("unready")) {
            await(v->v==workspace && !((boolean)field(workspace,"catalogPending")));
            if (!baseline) {
                await(v->v instanceof TextView t && t.getText().toString().contains("暂无可用"));
                require("继续调研".contentEquals(input.getText()),"lost unavailable draft");
            }
            shot("unavailable");
            require(!send.isShown() && writes.get()==0 && runs.get()==0,"unready send");
            return;
        }
        View next=baseline?(View)field(workspace,"titles"):text("用 Codex 继续");
        await(v->v==next && v.isEnabled());
        runOnMainSync(next::performClick);
        AlertDialog settings=dialog();
        shot("settings");
        runOnMainSync(()->settings.getButton(-1).performClick());
        await(v->v==send && input.isEnabled());
        runOnMainSync(()->{
            require(writes.get()==1 && runs.get()==0,"config ran task");
            if (baseline) input.setText("继续调研");
            require("继续调研".contentEquals(input.getText()),"lost draft");
            require(send.isEnabled(),"disabled handoff");
            send.performClick();
        });
        AlertDialog confirm=dialog();
        shot("confirm");
        require(runs.get()==0,"implicit first send");
        runOnMainSync(()->confirm.getButton(-1).performClick());
        text("新线程正文");
        text("原卡历史");
        require(runs.get()==1 && workspace==field(activity,"workspace"),"wrong card or duplicate");
        shot("result");
    }
}
