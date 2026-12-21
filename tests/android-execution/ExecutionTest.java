package app.mindflow.mobile;

import android.app.*;
import android.content.Intent;
import android.os.*;
import android.view.*;
import android.widget.*;
import java.lang.reflect.Field;
import java.net.*;
import java.util.function.Predicate;
import static app.mindflow.mobile.ExecutionRelay.*;

/** Build with tests/android-load/build.sh android "$out" android-execution.
 * Run each mode on a fresh fixture install: offline, legacy, raw, unready, revoked, wrongWorker, uncertain, stale,
 * engineGPT, engineGemini, engineOld, engineHost, engineWrong, engineChanged, engine403, engineEmpty, engineCancel, engineConflict.
 */
public final class ExecutionTest extends Instrumentation {
    private Activity activity;
    private WorkspaceView workspace;
    private Bundle args;

    @Override public void onCreate(Bundle arguments) { super.onCreate(arguments); args=arguments; start(); }
    @Override public void onStart() {
        Bundle result=new Bundle();
        try {
            require("app.mindflow.executiontest".equals(getTargetContext().getPackageName()),"fixture APK only");
            mode=args.getString("mode","offline");
            URL.setURLStreamHandlerFactory(p->!"https".equals(p)?null:new URLStreamHandler(){
                protected URLConnection openConnection(URL url) { return new ExecutionRelay(url); }
            });
            activity=startActivitySync(new Intent(getTargetContext(),MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
            verify();
            require(failure==null,"unexpected request");
            result.putString("result","passed "+mode);
            finish(-1,result);
        } catch (Throwable t) {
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

    @SuppressWarnings("unchecked")
    private void engineTest(EditText input,Button send) {
        release.countDown();
        await(v->v==workspace && catalogs.get()>=2 && !(boolean)field(workspace,"catalogPending"));
        Object chooser=field(field(workspace,"toolbar"),"execution");
        Button modelButton=((Button[])field(chooser,"controls"))[0];
        WorkspaceImages images=(WorkspaceImages)field(workspace,"images");
        runOnMainSync(()->{
            try {
                android.graphics.Bitmap b=android.graphics.Bitmap.createBitmap(8,8,android.graphics.Bitmap.Config.ARGB_8888);
                java.io.ByteArrayOutputStream out=new java.io.ByteArrayOutputStream();
                b.compress(android.graphics.Bitmap.CompressFormat.PNG,100,out);
                var constructor=WorkspaceImage.class.getDeclaredConstructor(android.graphics.Bitmap.class,byte[].class,boolean.class);
                constructor.setAccessible(true);
                WorkspaceImage picture=constructor.newInstance(b,out.toByteArray(),true);
                photo=picture.url;
                ((java.util.Map<String,java.util.List<WorkspaceImage>>)field(images,"drafts"))
                    .put((String)field(images,"owner"),new java.util.ArrayList<>(java.util.List.of(picture)));
            } catch (Exception e) { throw new AssertionError(e); }
            input.setText("继续调研");
            require(modelButton.isShown() && modelButton.isEnabled(),"missing model button");
            modelButton.performClick();
        });
        AlertDialog list=(AlertDialog)field(chooser,"dialog");
        runOnMainSync(()->{
            ListView rows=list.getListView();
            int target=-1;
            for (int i=0;i<rows.getCount();i++) if (rows.getItemAtPosition(i).toString().contains(model(targetAgent()))) target=i;
            if (mode.equals("engineOld") || mode.equals("engine403") || mode.equals("engineHost")) {
                require(target<0 && writes.get()==0 && runs.get()==0 && send.isEnabled(),"unsafe catalog fallback");
                return;
            }
            require(target>=0,"target missing");
            rows.performItemClick(null,target,target);
        });
        if (mode.equals("engineOld") || mode.equals("engine403") || mode.equals("engineHost")) return;
        runOnMainSync(()->{
            AlertDialog confirm=(AlertDialog)field(chooser,"dialog");
            require(!confirm.getButton(-3).isShown(),"subtasks offered");
            confirm.getButton(-1).performClick();
        });
        await(v->v==workspace && writes.get()==1 && !(boolean)field(workspace,"checkingWrite")
            && !(boolean)field(workspace,"catalogPending") && catalogs.get()>=4);
        text("原卡历史");
        runOnMainSync(()->require("继续调研".contentEquals(input.getText()) && images.any(),"draft lost"));
        if (mode.equals("engineWrong")) {
            runOnMainSync(()->require(!send.isShown() || !send.isEnabled(),"unconfirmed engine enabled"));
            require(runs.get()==0,"unsafe fallback");
            return;
        }
        runOnMainSync(()->{
            require(send.isShown() && send.isEnabled() && runs.get()==0,"handoff unavailable");
            send.performClick();
        });
        AlertDialog confirm=dialog();
        require(runs.get()==0,"sent before confirmation");
        changed=mode.equals("engineChanged");
        runOnMainSync(()->confirm.getButton(-1).performClick());
        if (mode.equals("engineCancel") || mode.equals("engineConflict")) {
            await(v->v==workspace && runs.get()==1 && catalogs.get()>=5 && !(boolean)field(workspace,"checkingWrite")
                && !(boolean)field(workspace,"catalogPending"));
            runOnMainSync(()->{
                require((!send.isShown() || !send.isEnabled()) && phase!=2 && runs.get()==1,"fallback or retry");
                require(images.any() && "继续调研".contentEquals(input.getText()),"lost rejected draft");
                require(((TextView)field(workspace,"notice")).getText().toString().contains("已保留草稿"),"missing conflict notice");
            });
            return;
        }
        if (changed) {
            await(v->v==workspace && catalogs.get()>=5 && !(boolean)field(workspace,"catalogPending"));
            runOnMainSync(()->require((!send.isEnabled() || !send.isShown())
                && ((TextView)field(workspace,"notice")).getText().toString().contains("消息未发送"),"missing refusal"));
            require(runs.get()==0 && images.any() && "继续调研".contentEquals(input.getText()),"stale send");
            return;
        }
        text("新线程正文");
        text("原卡历史");
        require(runs.get()==1 && writes.get()==1,"duplicate engine send");
    }

    private void verify() {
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
        Button send=(Button)field(workspace,"send");
        if (engine()) { engineTest(input,send); return; }
        if (mode.equals("revoked")) {
            runOnMainSync(()->{
                ((View)field(workspace,"titles")).performClick();
                require(!workspace.canConfigure() && !send.isShown() && catalogs.get()==0,"unsupported catalog");
            });
            return;
        }
        await(v->v==workspace && catalogs.get()==1);
        runOnMainSync(()->{
            require(!send.isShown(),"source must remain read only");
            ((View)field(workspace,"titles")).performClick();
        });
        release.countDown();
        AlertDialog settings=dialog();
        runOnMainSync(()->{
            View root=settings.getWindow().getDecorView();
            require(find(root,v->v instanceof TextView t && t.getText().toString().contains("设备离线"))!=null,"offline reason");
            if (mode.equals("unready")) {
                require(find(root,v->v instanceof Spinner)==null,"non-ready choice");
                return;
            }
            View browser=find(root,v->v instanceof CheckBox b && "后台浏览器".contentEquals(b.getText()));
            require(browser!=null && !browser.isEnabled(),"unsupported browser");
            settings.getButton(-1).performClick();
        });
        if (mode.equals("unready")) { require(writes.get()==0,"unexpected configuration"); return; }
        if (mode.equals("uncertain") || mode.equals("wrongWorker")) {
            await(v->v==workspace && phase==1 && !((boolean)field(workspace,"checkingWrite")) && writes.get()==1
                && (mode.equals("uncertain") || catalogs.get()==2 && !((boolean)field(workspace,"catalogPending"))));
            runOnMainSync(()->require(!send.isShown() && runs.get()==0,"unknown result retried"));
            return;
        }
        await(v->v==input && v.isEnabled());
        runOnMainSync(()->{
            require(writes.get()==1 && runs.get()==0,"config ran task");
            input.setText("/status");
            require(!send.isEnabled(),"command allowed");
            input.setText("【后台浏览器】打开");
            require(!send.isEnabled(),"browser directive allowed");
            input.setText("继续调研");
            require(send.isEnabled(),"ordinary handoff disabled");
            send.performClick();
        });
        AlertDialog confirm=dialog();
        require(runs.get()==0,"implicit first send");
        runOnMainSync(()->confirm.getButton(-1).performClick());
        if (mode.equals("stale")) {
            await(v->v instanceof TextView t && t.getText().toString().contains("未确认"));
            runOnMainSync(()->require("继续调研".contentEquals(input.getText()),"lost uncertain draft"));
        } else {
            text("新线程正文");
            text("原卡历史");
            runOnMainSync(()->require(input.length()==0 && workspace==field(activity,"workspace"),"card replaced"));
        }
        require(runs.get()==1,"duplicate or missing send");
    }
}
