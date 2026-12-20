package app.mindflow.mobile;

import android.app.*;
import android.content.Intent;
import android.os.Bundle;
import android.view.*;
import android.widget.*;
import org.json.*;
import java.util.ArrayList;

/** bash tests/android-load/build.sh android "$out" android-task-agents
 * Install the test APK with -t on an isolated emulator, then run
 * adb shell am instrument -w app.mindflow.tasktest/app.mindflow.mobile.TaskTest
 */
public final class TaskTest extends Instrumentation {
    private AlertDialog dialog;
    private final ArrayList<JSONObject> requests=new ArrayList<>();

    @Override public void onCreate(Bundle args) { super.onCreate(args); start(); }

    private static void check(boolean pass,String detail) {
        if (!pass) throw new AssertionError(detail);
    }

    private static <T extends View> T find(View view,Class<T> type) {
        if (type.isInstance(view)) return type.cast(view);
        if (view instanceof ViewGroup group) for (int i=0;i<group.getChildCount();i++) {
            T child=find(group.getChildAt(i),type);
            if (child!=null) return child;
        }
        return null;
    }

    private void submit() {
        runOnMainSync(()->dialog.getButton(AlertDialog.BUTTON_POSITIVE).performClick());
        waitForIdleSync();
    }

    private void exercise() throws Exception {
        JSONObject page=new JSONObject().put("id","p");
        JSONObject node=new JSONObject().put("id","n").put("title","示例");
        check(!WorkspaceTaskMenu.visible(node),"old service");
        node.put("canCreateChild",true);
        JSONObject input=WorkspaceProtocol.target(page,node).put("op","child").put("title","新任务").put("requestId","r");
        check(TaskManagement.available(node,input),"legacy default");
        check(!TaskManagement.available(node,input.put("agent","codex")),"no explicit legacy engine");
        node.put("taskAgents",new JSONArray());
        check(!WorkspaceTaskMenu.visible(node),"no available engine");
        node.getJSONArray("taskAgents").put("antigravity");
        check(!TaskManagement.available(node,input),"unavailable Codex");
        check(TaskManagement.available(node,input.put("agent","antigravity")),"single engine");
        check(!TaskManagement.valid(input.put("op","rename")),"rename with agent");
        input.remove("agent");
        check(TaskManagement.valid(input),"rename");
        check(!TaskManagement.valid(input.put("op","sibling").put("agent","other")),"unknown engine");
        check(!TaskManagement.valid(input.put("agent","codex").put("host","extra")),"unexpected field");
        input.remove("host");
        check(!TaskManagement.valid(input.put("title","a\nb")),"invalid title");

        node.getJSONArray("taskAgents").put("codex");
        Activity activity=startActivitySync(new Intent(getTargetContext(),Activity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        runOnMainSync(()->new WorkspaceTaskMenu(new WorkspaceWidgets(activity),d->dialog=d,
            (owner,action,request,finish)->{
                requests.add(request);
                finish.accept(requests.size()<3?"未确认":null);
            }).show("owner",page,node));
        waitForIdleSync();
        runOnMainSync(()->dialog.getListView().performItemClick(null,0,0));
        waitForIdleSync();
        View root=dialog.getWindow().getDecorView();
        EditText title=find(root,EditText.class);
        RadioGroup group=find(root,RadioGroup.class);
        check(group!=null && group.getChildCount()==2,"two engines");
        runOnMainSync(()->title.setText("新任务"));
        submit();
        check("codex".equals(requests.get(0).opt("agent")),"Codex default");
        runOnMainSync(()->group.getChildAt(1).performClick());
        submit();
        check("新任务".contentEquals(title.getText()),"draft retained");
        submit();
        check("antigravity".equals(requests.get(1).opt("agent")),"Antigravity selected");
        String retry=requests.get(1).getString("requestId");
        check(!retry.equals(requests.get(0).opt("requestId")),"changed engine needs a new request");
        check(retry.equals(requests.get(2).opt("requestId")),"same engine and title retry");
        check(!dialog.isShowing(),"successful dismissal");
        runOnMainSync(activity::finish);
    }

    @Override public void onStart() {
        Bundle result=new Bundle();
        try {
            exercise();
            result.putString("result","passed");
            finish(Activity.RESULT_OK,result);
        } catch (Throwable failure) {
            result.putString("failure",android.util.Log.getStackTraceString(failure));
            finish(Activity.RESULT_CANCELED,result);
        }
    }
}
