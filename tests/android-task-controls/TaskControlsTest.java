package app.mindflow.mobile;

import android.app.*;
import android.content.Intent;
import android.os.*;
import android.view.*;
import android.widget.*;
import java.lang.reflect.Field;
import java.net.*;
import java.util.concurrent.TimeUnit;
import java.util.function.BooleanSupplier;
import java.util.function.Predicate;
import org.json.JSONObject;
import static app.mindflow.mobile.TaskRelay.*;

public final class TaskControlsTest extends Instrumentation {
    private Activity activity;
    private WorkspaceView workspace;
    private EditText editor;
    private Button menu;

    @Override public void onCreate(Bundle args) {
        super.onCreate(args);
        mode=args.getString("mode");
        start();
    }

    @Override public void onStart() {
        Bundle result=new Bundle();
        try {
            check("app.mindflow.taskcontrolsfixture".equals(getTargetContext().getPackageName()),"fixture only");
            URL.setURLStreamHandlerFactory(p->!"https".equals(p)?null:new URLStreamHandler(){
                protected URLConnection openConnection(URL url) { return new TaskRelay(url); }
            });
            activity=startActivitySync(new Intent(getTargetContext(),MainActivity.class)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
            openWorkspace();
            verify();
            waitForIdleSync();
            check(failure==null,"unexpected network call");
            result.putString("result","passed "+mode+" writes="+writes.get());
            finish(-1,result);
        } catch (Throwable t) {
            result.putString("failure",android.util.Log.getStackTraceString(failure==null?t:failure));
            finish(0,result);
        } finally { release.countDown(); }
    }

    private static Object field(Object obj,String key) {
        try {
            Field f=obj.getClass().getDeclaredField(key);
            f.setAccessible(true);
            return f.get(obj);
        } catch (ReflectiveOperationException e) { throw new AssertionError(e); }
    }

    private static View find(View v,Predicate<View> match) {
        if (!v.isShown()) return null;
        if (match.test(v)) return v;
        if (v instanceof ViewGroup group) for (int i=0;i<group.getChildCount();i++) {
            View hit=find(group.getChildAt(i),match);
            if (hit!=null) return hit;
        }
        return null;
    }

    private void await(String reason,BooleanSupplier condition) {
        boolean[] ready={false};
        for (int i=0;i<180 && failure==null;i++) {
            runOnMainSync(()->ready[0]=condition.getAsBoolean());
            if (ready[0]) return;
            SystemClock.sleep(50);
        }
        throw new AssertionError(reason);
    }

    private View control(String label,Predicate<View> predicate) {
        View[] hit={null};
        await(label,()->(hit[0]=find(activity.getWindow().getDecorView(),predicate))!=null);
        return hit[0];
    }

    private View text(String value) {
        return control(value,v->v instanceof TextView t && value.contentEquals(t.getText()));
    }

    private void click(View view) {
        runOnMainSync(()->{
            for (View v=view;v!=null;v=v.getParent() instanceof View p?p:null) {
                if (v.isClickable() && v.isEnabled()) { v.performClick(); return; }
                if (v.getParent() instanceof ListView list) {
                    int position=list.getPositionForView(v);
                    list.performItemClick(v,position,list.getItemIdAtPosition(position));
                    return;
                }
            }
        });
    }

    private void openWorkspace() {
        EditText user=(EditText)control("user",v->v instanceof EditText t && "账号".contentEquals(t.getHint()));
        EditText pass=(EditText)control("password",v->v instanceof EditText t && "密码".contentEquals(t.getHint()));
        runOnMainSync(()->{ user.setText("fixture"); pass.setText("isolated"); });
        click(text("登录"));
        openSource(ORIGINAL);
        workspace=(WorkspaceView)field(activity,"workspace");
        editor=(EditText)field(workspace,"editor");
        menu=(Button)field(workspace,"taskActions");
        await("composer unavailable",()->editor.isShown() && editor.isEnabled());
        runOnMainSync(()->editor.setText(DRAFT));
    }

    private void openSource(String label) {
        click(text("列表"));
        click(text(label));
        text("原卡历史");
    }

    private AlertDialog dialog() { return (AlertDialog)field(workspace,"dialog"); }
    private boolean draft() { return DRAFT.contentEquals(editor.getText()); }

    private void verify() throws Exception {
        if (mode.equals("legacy") || mode.equals("denied")) {
            waitForIdleSync();
            await("old or denied service exposed a menu",()->!menu.isShown() && draft());
            check(writes.get()==0,"implicit write");
            return;
        }
        await("missing menu",()->menu.isShown() && menu.isEnabled());
        click(menu);
        String label=switch(operation()) {
            case "child" -> "新增子任务";
            case "sibling" -> "新增同项目平级任务";
            case "rename" -> "重命名任务";
            default -> throw new AssertionError("unknown case");
        };
        await("menu choices",()->dialog()!=null && dialog().isShowing() && dialog().getListView()!=null
            && dialog().getListView().getChildCount()==3);
        runOnMainSync(()->{
            ListView list=dialog().getListView();
            for (int i=0;i<list.getCount();i++) if (label.equals(list.getItemAtPosition(i))) {
                list.performItemClick(list.getChildAt(i-list.getFirstVisiblePosition()),i,list.getItemIdAtPosition(i));
                return;
            }
        });
        await("name dialog",()->dialog()!=null && dialog().isShowing()
            && dialog().getButton(AlertDialog.BUTTON_POSITIVE)!=null);
        AlertDialog form=dialog();
        View root=form.getWindow().getDecorView();
        EditText[] title={null};
        await("title prompt",()->(title[0]=(EditText)find(root,v->v instanceof EditText))!=null);
        Button submit=form.getButton(AlertDialog.BUTTON_POSITIVE);
        await("wrong initial title",()->(rename()?ORIGINAL:"").contentEquals(title[0].getText()));
        runOnMainSync(()->{
            title[0].setText("  "+TITLE+"  ");
            submit.performClick();
            submit.performClick();
        });
        check(arrived.await(6,TimeUnit.SECONDS),"manageTask not delivered");
        await("missing in-flight guard",()->!submit.isEnabled() && !title[0].isEnabled() && draft());
        check(writes.get()==1,"double tap");
        release.countDown();
        if (retry()) {
            await("unconfirmed response",()->form.isShowing() && submit.isEnabled() && draft()
                && TITLE.equals(title[0].getText().toString().trim()) && !(boolean)field(workspace,"reading"));
            check(writes.get()==1,"automatic replay");
            retryAllowed=true;
            click(submit);
        }
        String id=rename()?"source":"created";
        String expectedParent=switch(mode) {
            case "sibling", "rename" -> "root";
            case "sibling-root" -> "";
            default -> "source";
        };
        await("wrong selected task or draft",()->{
            JSONObject node=(JSONObject)field(workspace,"node");
            return applied && !form.isShowing() && node!=null && id.equals(node.optString("id"))
                && TITLE.equals(node.optString("title")) && (rename()?draft():editor.length()==0)
                && (rename()?SID:"").equals(node.optString("orcaSessionId"))
                // Android optString renders JSONObject.NULL as the literal "null".
                && (expectedParent.isEmpty()?node.isNull("parentId"):expectedParent.equals(node.opt("parentId")));
        });
        text(TITLE);
        click((View)field(workspace,"back"));
        openSource(rename()?TITLE:ORIGINAL);
        await("source draft lost",()->editor.isShown() && draft());
        check(writes.get()==(retry()?2:1),"unexpected submit count");
    }
}
