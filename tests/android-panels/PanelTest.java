package app.mindflow.mobile;

import android.app.*;
import android.content.Intent;
import android.os.*;
import android.view.*;
import android.widget.*;
import org.json.*;
import java.util.function.Consumer;

public final class PanelTest extends Instrumentation {
    static final String TITLE="滨江步道无障碍出行调研 · 车站电梯与夜间公交换乘路线核对";
    static final String[] KEYS={"model","effort","host","browser","context"};
    static final String[][] LABELS={
        {"GPT-5.4","GPT-5.4 mini","Gemini 3.1 Pro · 长上下文与复杂推理预览版","Gemini 3 Flash"},
        {"中","低","高","极高"},
        {"MacBook Pro","Mac mini · 设计工作室东侧靠窗的银色开发机","Mac mini · 设计工作室东侧靠窗的银色开发机（二）"},
        {"关闭","开启"},
        {"滨江步道调研 · 第一轮实地走访记录与车站入口照片清单","周五班次表","访谈纪要"}
    };
    private Activity activity;
    private ComposerExecution bar;
    private WorkspaceComposer.Execution handler;
    private WorkspaceTaskMenu tasks;
    private AlertDialog task;
    private JSONObject node,page,catalog;
    private String theme;
    private int writes;
    private String selected;
    private JSONObject submitted;
    private Consumer<String> finishTask;

    @Override public void onCreate(Bundle b) { super.onCreate(b); theme=b.getString("theme"); start(); }
    @Override public void onStart() {
        Bundle result=new Bundle();
        try {
            check(getTargetContext().getPackageName().equals("app.mindflow.panelfixture"),"fixture only");
            getUiAutomation();
            activity=startActivitySync(new Intent(getTargetContext(),PanelActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
            build();
            runOnMainSync(this::setup);
            waitForIdleSync();
            verify();
            result.putString("result","passed "+theme+" writes="+writes);
            finish(-1,result);
        } catch(Throwable e) {
            try { shot("failure"); } catch(Throwable ignored) {}
            result.putString("failure",android.util.Log.getStackTraceString(e));
            finish(0,result);
        }
    }

    private void build() throws Exception {
        page=new JSONObject().put("id","routes");
        node=new JSONObject().put("id","station").put("title",TITLE).put("orcaSessionId","sample-thread")
            .put("canCreateChild",true).put("canCreateSibling",true).put("canRenameTask",true)
            .put("taskAgents",new JSONArray().put("codex").put("antigravity"));
        catalog=new JSONObject();
        for(int i=0;i<KEYS.length;i++) {
            JSONArray options=new JSONArray();
            for(int j=0;j<LABELS[i].length;j++) options.put(new JSONObject().put("label",LABELS[i][j]).put("id",KEYS[i]+j));
            catalog.put(KEYS[i],new JSONObject().put("options",options).put("current",i==4?"":KEYS[i]+0).put("includeChildren",i<4));
        }
    }

    private void setup() {
        WorkspaceWidgets w=new WorkspaceWidgets(activity);
        LinearLayout root=w.box(true);
        root.setBackgroundColor(w.bg);
        root.setPadding(w.dp(12),w.dp(54),w.dp(12),w.dp(42));
        root.addView(w.button(TITLE,false,this::openTasks));
        root.addView(w.text("正在整理沿线车站的换乘信息。",16,w.fg,false));
        root.addView(new Space(activity),new LinearLayout.LayoutParams(-1,0,1));
        bar=new ComposerExecution(w);
        root.addView(bar,-1,-2);
        activity.setContentView(root);
        handler=new WorkspaceComposer.Execution(){
            public void apply(String field,String id,boolean children){ writes++; selected=field+"/"+id+"/"+children; }
            public void attach(){ throw new AssertionError(); }
        };
        bar.bind(catalog,true,handler);
        tasks=new WorkspaceTaskMenu(w,d->task=d,(owner,action,input,callback)->{writes++;submitted=input;finishTask=callback;});
    }
    private void openTasks(){ tasks.show("sample",page,node); }
    static void check(boolean ok,String why){ if(!ok) throw new AssertionError(why); }
    private AlertDialog dialog() throws Exception {
        var f=ComposerExecution.class.getDeclaredField("dialog");
        f.setAccessible(true);
        return (AlertDialog)f.get(bar);
    }
    private void shot(String name) throws Exception {
        waitForIdleSync();
        SystemClock.sleep(500);
        var b=getUiAutomation().takeScreenshot();
        try(var out=getTargetContext().openFileOutput(name+".png",0)) {
            check(b.compress(android.graphics.Bitmap.CompressFormat.PNG,100,out),"png");
        } finally { b.recycle(); }
    }
    private void pick(AlertDialog d,int index){
        runOnMainSync(()->{
            ListView list=d.getListView();
            list.performItemClick(list.getChildAt(index-list.getFirstVisiblePosition()),index,list.getItemIdAtPosition(index));
        });
        waitForIdleSync();
    }
    private void cancel(AlertDialog d){runOnMainSync(d::cancel);waitForIdleSync();}
    private View find(View v,Class<?> type,String text) {
        if(!v.isShown()) return null;
        if(type.isInstance(v) && (text==null || v instanceof TextView t && t.getText().toString().contains(text))) return v;
        if(v instanceof ViewGroup group) for(int i=0;i<group.getChildCount();i++) {
            View found=find(group.getChildAt(i),type,text);
            if(found!=null) return found;
        }
        return null;
    }

    private View control(Class<?> type,String text) {
        View[] result={null};
        runOnMainSync(()->result[0]=find(task.getWindow().getDecorView(),type,text));
        check(result[0]!=null,"missing "+type+" "+text);
        return result[0];
    }

    private void visible(View v) {
        runOnMainSync(()->{
            android.graphics.Rect r=new android.graphics.Rect();
            check(v.getGlobalVisibleRect(r) && r.height()==v.getHeight() && r.width()==v.getWidth(),"clipped "+r);
        });
    }

    private void keyboard() {
        EditText title=(EditText)control(EditText.class,null);
        for(int i=0;i<40;i++) {
            boolean[] up={false};
            runOnMainSync(()->{
                var insets=title.getRootWindowInsets();
                up[0]=insets!=null && insets.isVisible(WindowInsets.Type.ime());
                if(!up[0]) title.getWindowInsetsController().show(WindowInsets.Type.ime());
            });
            if(up[0]) return;
            SystemClock.sleep(80);
        }
        throw new AssertionError("IME unavailable");
    }

    private void tapAfterScroll(View option) {
        runOnMainSync(()->option.requestRectangleOnScreen(
            new android.graphics.Rect(0,0,option.getWidth(),option.getHeight()),true));
        waitForIdleSync();
        SystemClock.sleep(300);
        visible(option);
        int[] point=new int[2];
        runOnMainSync(()->option.getLocationOnScreen(point));
        long start=SystemClock.uptimeMillis();
        for(int action:new int[]{MotionEvent.ACTION_DOWN,MotionEvent.ACTION_UP}) {
            MotionEvent event=MotionEvent.obtain(start,SystemClock.uptimeMillis(),action,
                point[0]+option.getWidth()/2f,point[1]+option.getHeight()/2f,0);
            event.setSource(InputDevice.SOURCE_TOUCHSCREEN);
            sendPointerSync(event);
            event.recycle();
        }
        waitForIdleSync();
    }

    private void open(int i) {
        runOnMainSync(()->{if(i==4) bar.mount();else bar.getChildAt(i).performClick();});
        waitForIdleSync();
    }

    private void verify() throws Exception {
        check(theme.equals("dark")==AppTheme.dark(activity),"theme");
        if(theme.equals("dark")) check(activity.getResources().getConfiguration().screenWidthDp==320,"width");
        for(int i:new int[]{0,2,1,3,4}) {
            open(i);
            shot(KEYS[i]);
            AlertDialog list=dialog();
            check(list.getListView().getCount()-list.getListView().getHeaderViewsCount()==LABELS[i].length,"choices "+KEYS[i]);
            if(i!=4) {
                pick(list,1);
                shot(KEYS[i]+"-confirm");
                check(dialog()!=list && dialog().isShowing(),"confirmation");
                visible(dialog().getButton(-1));
                visible(dialog().getButton(-3));
            }
            cancel(dialog());
            check(writes==0,"cancel submitted");
        }
        runOnMainSync(this::openTasks);
        shot("task");
        check(task.getListView().getCount()==3,"task actions");
        pick(task,0);
        keyboard();
        shot("edit");
        EditText title=(EditText)control(EditText.class,null);
        Button ok=task.getButton(-1);
        visible(title);
        visible(ok);
        runOnMainSync(ok::performClick);
        shot("error");
        visible(control(TextView.class,"请输入任务名称"));
        runOnMainSync(()->{title.setText("站".repeat(129));ok.performClick();});
        control(TextView.class,"128");
        check(writes==0,"invalid submission");
        cancel(task);
        runOnMainSync(this::openTasks);
        SystemClock.sleep(400);
        pick(task,2);
        keyboard();
        shot("rename");
        check(TITLE.contentEquals(((EditText)control(EditText.class,null)).getText()),"wrong rename target");
        runOnMainSync(()->task.getButton(-1).performClick());
        control(TextView.class,"新的任务名称");
        cancel(task);
        check(writes==0,"rename submitted");
        runOnMainSync(this::openTasks);
        SystemClock.sleep(400);
        pick(task,1);
        keyboard();
        shot("sibling");
        EditText name=(EditText)control(EditText.class,null);
        RadioButton option=(RadioButton)control(RadioButton.class,"Antigravity");
        String value="周五末班车与无障碍换乘路线复核";
        runOnMainSync(()->name.setText(value));
        waitForIdleSync();
        tapAfterScroll(option);
        check(option.isChecked(),"second engine not selectable");
        shot("selected");
        Button create=task.getButton(-1);
        visible(create);
        runOnMainSync(()->{create.performClick();create.performClick();});
        shot("saving");
        check(writes==1 && !create.isEnabled() && !task.getButton(-2).isEnabled(),"double submit");
        check(TaskManagement.valid(submitted) && submitted.getString("op").equals("sibling")
            && submitted.getString("agent").equals("antigravity") && submitted.getString("title").equals(value)
            && submitted.getString("expectedSessionId").equals("sample-thread")
            && submitted.getString("nodeId").equals("station") && submitted.getString("pageId").equals("routes"),"target");
        runOnMainSync(()->finishTask.accept("结果未确认，请核对后重试。"));
        shot("retry");
        visible(control(TextView.class,"结果未确认"));
        check(value.contentEquals(name.getText()) && option.isChecked() && create.isEnabled(),"lost form");
        String id=submitted.getString("requestId");
        runOnMainSync(create::performClick);
        check(writes==2 && id.equals(submitted.getString("requestId")),"retry identity");
        runOnMainSync(()->finishTask.accept(null));
        waitForIdleSync();
        check(!task.isShowing(),"success did not dismiss");
        open(0);
        SystemClock.sleep(350);
        pick(dialog(),1);
        SystemClock.sleep(350);
        Button accept=dialog().getButton(-1);
        runOnMainSync(()->{accept.performClick();accept.performClick();});
        waitForIdleSync();
        check(writes==3 && "model/model1/false".equals(selected),"scope or duplicate");
        open(2);
        SystemClock.sleep(350);
        pick(dialog(),0);
        shot("current");
        Button self=dialog().getButton(-1);
        check(self==null || !self.isShown(),"unchanged self");
        Button children=dialog().getButton(-3);
        visible(children);
        runOnMainSync(children::performClick);
        waitForIdleSync();
        check(writes==4 && "host/host0/true".equals(selected),"child scope");
        open(4);
        SystemClock.sleep(350);
        AlertDialog context=dialog();
        pick(context,context.getListView().getHeaderViewsCount());
        check(writes==5 && "context/context0/false".equals(selected),"context target");

        catalog.put("singleEngineTask",true);
        catalog.getJSONObject("model").getJSONArray("options").getJSONObject(2).put("id","antigravity::gemini");
        runOnMainSync(()->bar.bind(catalog,true,handler));
        open(0);
        shot("single");
        ListView rows=dialog().getListView();
        int target=-1;
        for(int i=0;i<rows.getCount();i++) if(LABELS[0][2].equals(rows.getItemAtPosition(i))) target=i;
        check(target>=0,"cross-engine choice missing");
        pick(dialog(),target);
        shot("single-confirm");
        Button descendants=dialog().getButton(-3);
        check(descendants==null || !descendants.isShown(),"cross-engine descendant option");
        AlertDialog retired=dialog();
        Button stale=retired.getButton(-1);
        visible(stale);
        runOnMainSync(()->{bar.bind(null,false,null);stale.performClick();});
        waitForIdleSync();
        check(!retired.isShowing() && writes==5,"stale confirmation submitted");
    }
}
