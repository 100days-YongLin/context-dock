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
import static app.mindflow.mobile.WithdrawRelay.*;

public final class WithdrawTest extends Instrumentation {
    private Activity activity;
    private WorkspaceView workspace;
    private Bundle args;

    @Override public void onCreate(Bundle arguments) { super.onCreate(arguments); args=arguments; start(); }
    @Override public void onStart() {
        Bundle result=new Bundle();
        try {
            require("app.mindflow.withdrawfixture".equals(getTargetContext().getPackageName()),"fixture APK only");
            mode=args.getString("mode","success");
            URL.setURLStreamHandlerFactory(p->!"https".equals(p)?null:new URLStreamHandler(){
                protected URLConnection openConnection(URL url) { return new WithdrawRelay(url); }
            });
            getUiAutomation();
            activity=startActivitySync(new Intent(getTargetContext(),MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
            verify();
            require(failure==null,"unexpected request");
            result.putString("result","passed "+mode+" writes="+writes);
            finish(-1,result);
        } catch (Throwable t) {
            try { shot("failure"); } catch (Throwable ignored) {}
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
        await(v->v==input && v.isEnabled());
        exercise(input,((WorkspaceComposer)field(workspace,"toolbar")).queueTray());
    }

    private void until(String name,BooleanSupplier check) {
        for (int i=0;i<160 && failure==null;i++) {
            boolean[] done={false};
            runOnMainSync(()->done[0]=check.getAsBoolean());
            if (done[0]) return;
            SystemClock.sleep(50);
        }
        throw new AssertionError(name);
    }

    private static View inside(AlertDialog d,String label) {
        return find(d.getWindow().getDecorView(),v->v instanceof TextView t && label.contentEquals(t.getText()));
    }

    private void click(View view) {
        runOnMainSync(()->{
            require(view!=null && view.isShown() && view.isEnabled() && view.isClickable(),"action unavailable");
            view.performClick();
        });
    }

    private AlertDialog sheet(Object source,String name) {
        until(name,()->field(source,name) instanceof AlertDialog d && d.isShowing());
        return (AlertDialog)field(source,name);
    }

    private AlertDialog open(View tray) {
        click(tray);
        return sheet(tray,"dialog");
    }

    @SuppressWarnings("unchecked")
    private void exercise(EditText editor,View tray) throws Exception {
        await(v->v==tray);
        if ("success".equals(mode)) {
            runOnMainSync(()->editor.setText(" "));
            AlertDialog blocked=open(tray);
            click(inside(blocked,"撤回修改"));
            waitForIdleSync();
            require(field(tray,"confirmation")==null && editor.length()==1,"overwrite whitespace");
            click(blocked.getButton(-1));
            Object images=field(workspace,"images");
            var drafts=(java.util.Map<String,java.util.List<WorkspaceImage>>)field(images,"drafts");
            String owner=(String)field(images,"owner");
            // Only attachment presence is read by the guard. Never render this sentinel.
            runOnMainSync(()->{editor.setText(""); drafts.put(owner,java.util.Collections.singletonList(null));});
            AlertDialog attached=open(tray);
            click(inside(attached,"撤回修改"));
            waitForIdleSync();
            require(field(tray,"confirmation")==null && writes.get()==0,"attachment not protected");
            runOnMainSync(()->drafts.remove(owner));
            click(attached.getButton(-1));
        }
        AlertDialog list=open(tray);
        if ("success".equals(mode)) shot("queue");
        click(inside(list,"撤回修改"));
        AlertDialog confirm=sheet(tray,"confirmation");
        if ("success".equals(mode)) shot("confirm");
        require(writes.get()==0,"write before confirmation");
        runOnMainSync(()->{confirm.getButton(-1).performClick(); confirm.getButton(-1).performClick();});
        until("write",()->writes.get()==1 && !editor.isEnabled());
        if ("collision".equals(mode)) runOnMainSync(()->editor.setText("保留新草稿"));
        release.countDown();
        until("receipt",()->editor.isEnabled() && !(boolean)field(workspace,"checkingWrite")
            && !(boolean)field(workspace,"writing"));
        String expected="success".equals(mode)?FULL:"collision".equals(mode)?"保留新草稿":"";
        require(expected.contentEquals(editor.getText()),"incorrect text");
        TextView notice=(TextView)field(workspace,"notice");
        require(notice.isShown() && notice.length()>0,"missing status");
        if ("lost".equals(mode)) {
            click(inside(open(tray),"撤回修改"));
            click(sheet(tray,"confirmation").getButton(-1));
            until("duplicate guard",()->notice.getText().toString().contains("勿重复操作"));
        }
        if ("success".equals(mode)) shot("final");
        waitForIdleSync();
        require(writes.get()==1 && expected.contentEquals(editor.getText()),"automatic send or duplicate");
    }
}
