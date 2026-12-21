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
import static app.mindflow.mobile.ControlsRelay.*;

public final class ControlsTest extends Instrumentation {
    private Activity activity;
    private WorkspaceView workspace;
    private Bundle args;

    @Override public void onCreate(Bundle arguments) { super.onCreate(arguments); args=arguments; start(); }
    @Override public void onStart() {
        Bundle result=new Bundle();
        try {
            require("app.mindflow.controlsfixture".equals(getTargetContext().getPackageName()),"fixture APK only");
            mode=args.getString("mode","legacy");
            limit=targetLimit().equals("default")?"inherit":"default";
            URL.setURLStreamHandlerFactory(p->!"https".equals(p)?null:new URLStreamHandler(){
                protected URLConnection openConnection(URL url) { return new ControlsRelay(url); }
            });
            getUiAutomation();
            activity=startActivitySync(new Intent(getTargetContext(),MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
            verify();
            require(failure==null,"unexpected request");
            result.putString("result","passed "+mode+" writes="+writes+" refreshes="+refreshes+" catalogs="+catalogs);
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
        if (SteerCases.active()) { steer(input); return; }
        await(v->v==input && v.isEnabled());
        runOnMainSync(()->input.setText("保留这份草稿"));
        if (settings()) access();
        else queue();
        if (uncertain()) {
            until("snapshot after write failure",()->refreshes.get()>0);
            if (!settings()) {
                until("missing unconfirmed notice",()->{
                    TextView notice=(TextView)field(workspace,"notice");
                    return notice.isShown() && notice.getText().toString().contains("未确认");
                });
            }
            SystemClock.sleep(2500);
        }
        waitForIdleSync();
        require(writes.get()==(refreshQueue()?2:readonly()?0:1),"wrong number of writes");
        runOnMainSync(()->require(input.isShown() && "保留这份草稿".contentEquals(input.getText()),"draft changed"));
        shot("final");
    }

    private boolean steerButton(View v) {
        return v instanceof Button && String.valueOf(v.getContentDescription()).startsWith("插队");
    }

    private void noSteer() {
        runOnMainSync(()->require(find(workspace,this::steerButton)==null,"unexpected turn control"));
    }

    private android.graphics.Rect bounds(View v) {
        android.graphics.Rect r=new android.graphics.Rect();
        require(v.getGlobalVisibleRect(r) && r.width()==v.getWidth() && r.height()==v.getHeight()
            && r.width()>0 && r.height()>0,"clipped action");
        return r;
    }

    private void steer(EditText input) throws Exception {
        if (SteerCases.pending()) {
            text("样例答案");
            noSteer();
            shot("waiting");
            require(writes.get()==0,"question dispatched");
            return;
        }
        await(v->v==input && v.isEnabled());
        runOnMainSync(()->input.setText(SteerCases.DRAFT));
        View send=await(v->"排队发送".equals(v.getContentDescription()) && v.isEnabled());
        if (SteerCases.row() || SteerCases.denied() || mode.equals("steer-legacy")) noSteer();
        if (SteerCases.row()) {
            View tray=((WorkspaceComposer)field(workspace,"toolbar")).queueTray();
            click(tray);
            AlertDialog list=sheet(tray,"dialog");
            shot("queue");
            require(inside(list,"立即发送")==null,"ordinary sendNow while busy");
            if (!mode.equals("steer-row")) {
                require(inside(list,"插队")==null && writes.get()==0,"missing row grant");
                return;
            }
            click(inside(list,"插队"));
            AlertDialog confirm=sheet(tray,"confirmation");
            require(writes.get()==0,"implicit dispatch");
            click(confirm.getButton(-1));
            until("queue revision",()->((org.json.JSONObject)field(workspace,"node")).optInt("queueRevision")==28);
        } else if (SteerCases.denied()) {
            shot("denied");
            require(writes.get()==0,"invalid grant dispatched");
            return;
        } else {
            View action=mode.equals("steer-legacy")?null:await(v->steerButton(v) && v.isEnabled());
            if (mode.equals("steer-narrow")) {
                View stop=await(v->"停止当前运行".equals(v.getContentDescription()));
                runOnMainSync(()->{
                    input.requestFocus();
                    activity.getSystemService(android.view.inputmethod.InputMethodManager.class).showSoftInput(input,0);
                });
                until("keyboard",()->input.getRootWindowInsets().isVisible(WindowInsets.Type.ime()));
                shot("keyboard");
                runOnMainSync(()->{
                    var a=bounds(action);
                    var b=bounds(send);
                    var c=bounds(stop);
                    bounds(input);
                    require(!android.graphics.Rect.intersects(a,b) && !android.graphics.Rect.intersects(a,c)
                        && !android.graphics.Rect.intersects(b,c),"actions overlap");
                });
            }
            if (mode.equals("steer-direct")) {
                runOnMainSync(()->input.setText("/plan"));
                until("command allowed",()->!action.isEnabled() || !action.isShown());
                runOnMainSync(()->input.setText(SteerCases.DRAFT));
                until("plain text",action::isEnabled);
            }
            shot("before");
            View target=SteerCases.ordinary()?send:action;
            runOnMainSync(()->{ target.performClick(); target.performClick(); });
            until("receipt",()->(applied || conflict) && !(boolean)field(workspace,"writing"));
            if (SteerCases.error()) {
                until("post-error refresh",()->refreshes.get()>0);
                SystemClock.sleep(2600);
                until("missing uncertainty warning",()->{
                    TextView notice=(TextView)field(workspace,"notice");
                    return notice.isShown() && notice.getText().toString().contains("未确认");
                });
            } else until("sent draft retained",()->input.length()==0);
        }
        int count=SteerCases.row()?1:SteerCases.ordinary()?3:2;
        until("queue size",()->((org.json.JSONObject)field(workspace,"node")).optInt("queueCount")==count);
        until("composer restored",()->input.isShown() && input.isEnabled());
        shot("final");
        require(writes.get()==1,"duplicate write");
        runOnMainSync(()->require((SteerCases.row() || SteerCases.error()?SteerCases.DRAFT:"").contentEquals(input.getText()),"wrong draft"));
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

    private void queue() throws Exception {
        WorkspaceComposer toolbar=(WorkspaceComposer)field(workspace,"toolbar");
        View tray=toolbar.queueTray();
        await(v->v==tray);
        click(tray);
        AlertDialog list=sheet(tray,"dialog");
        shot("queue");
        require(writes.get()==0,"opening list wrote data");
        if (refreshQueue()) {
            QueueProjectionChecks.verify();
            refreshWhileConfirming(tray,list);
            return;
        }
        if (readonly()) {
            for (String name:new String[]{"合并待发","恢复队列","立即发送","移除","上移","下移"}) {
                View action=inside(list,name);
                require(action==null || !action.isEnabled(),"unexpected "+name);
            }
            require(find(list.getWindow().getDecorView(),v->v instanceof TextView t &&
                t.getText().toString().contains("甲号样例"))!=null,"lost queue preview");
            click(list.getButton(-1));
            return;
        }
        String label=switch(mode) {
            case "merge" -> "合并待发";
            case "resume" -> "恢复队列";
            case "up" -> "上移";
            case "down" -> "下移";
            case "sendNow" -> "立即发送";
            default -> "移除";
        };
        click(inside(list,label));
        if (!move() && !mode.equals("merge")) {
            AlertDialog confirm=sheet(tray,"confirmation");
            shot("confirm");
            require(writes.get()==0,"no explicit confirmation");
            if (mode.equals("remove")) {
                click(confirm.getButton(-2));
                until("cancel confirmation",()->field(tray,"confirmation")==null);
                require(writes.get()==0,"cancel wrote data");
                click(inside(list,label));
                confirm=sheet(tray,"confirmation");
            }
            click(confirm.getButton(-1));
        }
        until("queue response",()->(applied || conflict) && !((boolean)field(workspace,"checkingWrite")));
        until("updated revision",()->((org.json.JSONObject)field(workspace,"node")).optInt("queueRevision")==28);
        click(tray);
        AlertDialog updated=sheet(tray,"dialog");
        shot("updated");
        String expected=conflict?"电脑已更新":mode.equals("resume")?"甲号样例":"乙号样例";
        require(find(updated.getWindow().getDecorView(),v->v instanceof TextView t &&
            t.getText().toString().endsWith(expected))!=null,"refreshed preview missing");
        if (move()) require(inside(updated,"1.  乙号样例")!=null && inside(updated,"2.  甲号样例")!=null,
            "reorder did not change both positions");
        if (mode.equals("merge")) {
            org.json.JSONObject node=(org.json.JSONObject)field(workspace,"node");
            require(node.getBoolean("queuePaused") && node.getInt("queueCount")==1 &&
                node.getInt("queuedImageCount")==2 && writes.get()==1,"merge changed pause, attachments or write count");
        }
        if (mode.equals("resume")) require(!((org.json.JSONObject)field(workspace,"node")).optBoolean("queuePaused"),"still paused");
        if (applied && !move() && !mode.equals("resume"))
            require(inside(updated,"1.  甲号样例")==null,"retired entry still visible");
        require(inside(updated,label)==null,"retired action remains");
        click(updated.getButton(-1));
    }

    private void refreshWhileConfirming(View tray,AlertDialog list) {
        click(inside(list,"移除"));
        AlertDialog old=sheet(tray,"confirmation");
        revision=28; // The next poll supplies only the legacy preview.
        until("retire confirmation",()->!old.isShowing() && inside(list,"移除")==null);
        runOnMainSync(()->old.getButton(-1).performClick());
        waitForIdleSync();
        require(writes.get()==0 && list.isShowing(),"expired confirmation wrote data");
        revision=29;
        until("controls restored",()->inside(list,"移除")!=null);
        for (int count=1;count<=2;count++) {
            if (count==2) click(tray);
            click(inside(sheet(tray,"dialog"),"移除"));
            click(sheet(tray,"confirmation").getButton(-1));
            int expected=29+count;
            until("updated queue",()->((org.json.JSONObject)field(workspace,"node")).optInt("queueRevision")==expected
                && !(boolean)field(workspace,"writing") && !(boolean)field(workspace,"checkingWrite"));
            require(writes.get()==count,"unexpected write count");
            runOnMainSync(()->require("保留这份草稿".contentEquals(((EditText)field(workspace,"editor")).getText()),"draft lost"));
        }
    }

    private AlertDialog openAccess() {
        until("catalog ready",()->catalogs.get()>0 && !(boolean)field(workspace,"catalogPending"));
        Object tools=field(workspace,"toolbar");
        click((View)field(tools,"permission"));
        return dialog();
    }

    private void access() throws Exception {
        boolean unsupported=mode.equals("access-legacy") || mode.equals("access-invalid");
        boolean form=mode.equals("access-inherit") || unsupported;
        AlertDialog options;
        if (form) {
            until("settings ready",()->catalogs.get()>0 && !(boolean)field(workspace,"catalogPending"));
            click((View)field(workspace,"titles"));
            options=dialog();
        } else options=openAccess();
        shot("access");
        String limited="仅使用默认权限",inherit="遵循执行机本机授权";
        String next=targetLimit().equals("default")?limited:inherit;
        if (unsupported) {
            require(inside(options,limited)==null && inside(options,inherit)==null,"legacy privilege setting");
        } else {
            RadioButton choice=(RadioButton)inside(options,next);
            require(choice!=null && !choice.isChecked(),"wrong initial permission");
            click(choice);
            require(choice.isChecked(),"selection failed");
            shot("selected");
        }
        require(writes.get()==0,"implicit configuration");
        int before=catalogs.get();
        click(options.getButton(-1));
        until("refresh settings",()->applied && refreshes.get()>0 && catalogs.get()>before &&
            !(boolean)field(workspace,"checkingWrite"));
        if (!unsupported) {
            AlertDialog saved=openAccess();
            require(((RadioButton)inside(saved,next)).isChecked(),"permission not read back");
            shot("saved");
            click(saved.getButton(-2));
        }
    }
}
