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
import static app.mindflow.mobile.QueueSheetRelay.*;

public final class QueueSheetTest extends Instrumentation {
    private Activity activity;
    private WorkspaceView workspace;
    private Bundle args;

    @Override public void onCreate(Bundle arguments) { super.onCreate(arguments); args=arguments; start(); }
    @Override public void onStart() {
        Bundle result=new Bundle();
        try {
            require("app.mindflow.queuefixture".equals(getTargetContext().getPackageName()),"fixture APK only");
            mode=args.getString("mode","legacy");
            URL.setURLStreamHandlerFactory(p->!"https".equals(p)?null:new URLStreamHandler(){
                protected URLConnection openConnection(URL url) { return new QueueSheetRelay(url); }
            });
            getUiAutomation();
            activity=startActivitySync(new Intent(getTargetContext(),MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
            verify();
            require(failure==null,"unexpected request");
            result.putString("result","passed "+mode+" writes="+writes+" refreshes="+refreshes);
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
        View card=text("调研任务");
        runOnMainSync(()->{
            for (View v=card;v!=null;v=v.getParent() instanceof View parent?parent:null) {
                if (v.isClickable()) { v.performClick(); return; }
                if (v.getParent() instanceof ListView list) {
                    list.performItemClick(v,list.getPositionForView(v),0); return;
                }
            }
        });
        text("正在核对路线。");
        workspace=(WorkspaceView)field(activity,"workspace");
        ComposerQueue queue=(ComposerQueue)await(v->v instanceof ComposerQueue && v.isLaidOut());
        EditText editor=(EditText)field(workspace,"editor");
        runOnMainSync(()->editor.setText("还要核对天气"));
        waitForIdleSync();
        runOnMainSync(queue::performClick);
        waitForIdleSync();
        require(field(queue,"dialog") instanceof Dialog d && d.isShowing(),"queue not visible");
        shot(mode);
        Dialog sheet=(Dialog)field(queue,"dialog");
        if(args.getString("capture")!=null) return; // Reproduce pre-sheet screenshots.
        View root=sheet.getWindow().getDecorView();
        visible(label(root,"待发消息"));
        visible(label(root,messages[0]));
        if(mode.equals("summary")) {
            summary(root);
            return;
        }
        View merge=label(root,"合并待发");
        visible(merge);
        if(mode.equals("paused")) {
            visible(label(root,"队列已暂停"));
            View resume=label(root,"恢复队列");
            confirm(queue,resume,"3 条",true);
        } else {
            View steer=described(root,"插队，第 2 条");
            visible(steer);
            visible(described(root,"第 3 条，更多操作"));
            if(mode.equals("merge")) click(merge);
            else if(mode.equals("queue")) confirm(queue,steer,messages[1],true);
            else {
                PopupMenu popup=openMenu(sheet,root);
                shot(mode+"-more");
                if(mode.equals("refresh")) {
                    revision=28;
                    until("menu retired",()->field(sheet,"menu")==null);
                    replayDismissed(popup,"移除");
                    idle(queue,sheet);
                    summary(root);
                    revision=29;
                    until("actions restored",()->lookup(root,"第 2 条，更多操作")!=null);
                    openMenu(sheet,root);
                    tapMenu("移除");
                    AlertDialog old=confirmation(queue,messages[1]);
                    shot("remove-confirm");
                    revision=30;
                    until("confirmation retired",()->!old.isShowing() && field(queue,"confirmation")==null);
                    runOnMainSync(()->old.getButton(-1).performClick());
                    idle(queue,sheet);
                    require(refreshes.get()>=4,"missing polls");
                    return;
                }
                tapMenu("上移");
            }
        }
        until("receipt",()->applied && !(boolean)field(workspace,"writing") &&
            ((org.json.JSONObject)field(workspace,"node")).optInt("queueRevision")==28);
        click(queue);
        until("updated sheet",()->field(queue,"dialog") instanceof Dialog d && d.isShowing());
        shot(mode+"-updated");
        View updated=((Dialog)field(queue,"dialog")).getWindow().getDecorView();
        int count=mode.equals("queue")?2:mode.equals("merge")?1:3;
        visible(described(updated,count+" 条待发消息"));
        if(mode.equals("paused")) require(lookup(updated,"恢复队列")==null,"still paused");
        if(mode.equals("queue")) require(lookup(updated,messages[1])==null,"wrong item removed");
        if(mode.equals("merge")) visible(label(updated,String.join(" ",messages)));
        if(mode.equals("move")) visible(described(updated,"第 1 条，"+messages[1]));
        require(writes.get()==1 && editor.getText().toString().equals("还要核对天气"),"draft or write count");
    }

    private void until(String reason,BooleanSupplier check) {
        boolean[] ok={false};
        for(int i=0;i<240 && failure==null;i++) {
            runOnMainSync(()->ok[0]=check.getAsBoolean());
            if(ok[0]) return;
            SystemClock.sleep(50);
        }
        throw new AssertionError(reason);
    }

    private View lookup(View root,String value) {
        return find(root,v->value.equals(v.getContentDescription()) || v instanceof TextView t && value.contentEquals(t.getText()));
    }

    private View label(View root,String value) {
        View v=lookup(root,value);
        require(v!=null,"missing "+value);
        return v;
    }

    private View described(View root,String value) {
        View v=find(root,item->value.equals(item.getContentDescription()));
        require(v!=null,"missing "+value);
        return v;
    }

    private void visible(View v) {
        runOnMainSync(()->{
            android.graphics.Rect r=new android.graphics.Rect();
            require(v.getGlobalVisibleRect(r) && r.width()==v.getWidth() && r.height()==v.getHeight(),
                "clipped or hidden "+v.getContentDescription()+" "+r);
        });
    }

    private void click(View v) {
        visible(v);
        runOnMainSync(()->require(v.isEnabled() && v.performClick(),"unclickable"));
        waitForIdleSync();
    }

    private void summary(View root) {
        visible(findRequired(root,"图片 2 张"));
        visible(findRequired(root,"待发摘要"));
        for(String key:new String[]{"合并待发","恢复队列","插队","第 1 条，更多操作","移除"})
            require(lookup(root,key)==null,"unexpected control "+key);
        require(writes.get()==0,"summary modified queue");
    }

    private View findRequired(View root,String text) {
        View view=find(root,v->v instanceof TextView t && t.getText().toString().contains(text));
        require(view!=null,"missing "+text);
        return view;
    }

    private PopupMenu openMenu(Dialog sheet,View root) {
        click(described(root,"第 2 条，更多操作"));
        PopupMenu popup=(PopupMenu)field(sheet,"menu");
        require(popup!=null && popup.getMenu().size()==4,"middle row menu");
        return popup;
    }

    private void tapMenu(String text) {
        android.graphics.Rect r=new android.graphics.Rect();
        for(int i=0;i<60;i++) {
            var root=getUiAutomation().getRootInActiveWindow();
            if(root!=null) for(var node:root.findAccessibilityNodeInfosByText(text)) {
                if(!text.contentEquals(node.getText()) || !node.isVisibleToUser()) continue;
                node.getBoundsInScreen(r);
                long now=SystemClock.uptimeMillis();
                for(int action:new int[]{MotionEvent.ACTION_DOWN,MotionEvent.ACTION_UP}) {
                    MotionEvent e=MotionEvent.obtain(now,SystemClock.uptimeMillis(),action,r.centerX(),r.centerY(),0);
                    e.setSource(InputDevice.SOURCE_TOUCHSCREEN);
                    sendPointerSync(e);
                    e.recycle();
                }
                waitForIdleSync();
                return;
            }
            SystemClock.sleep(50);
        }
        throw new AssertionError("missing visible option "+text);
    }

    private void replayDismissed(PopupMenu popup,String text) {
        Menu m=popup.getMenu();
        for(int i=0;i<m.size();i++) {
            if(text.contentEquals(m.getItem(i).getTitle())) {
                int index=i;
                runOnMainSync(()->{
                    // Use the actual menu item, including when the old menu is no longer attached.
                    m.getItem(index).setAlphabeticShortcut('q',0);
                    m.setQwertyMode(true);
                    require(m.performShortcut(KeyEvent.KEYCODE_Q,new KeyEvent(KeyEvent.ACTION_DOWN,KeyEvent.KEYCODE_Q),0),"old option not invoked");
                });
                waitForIdleSync();
                return;
            }
        }
        throw new AssertionError("missing menu option "+text);
    }

    private void idle(ComposerQueue queue,Dialog sheet) {
        waitForIdleSync();
        require(field(queue,"confirmation")==null && sheet.isShowing() && writes.get()==0,"stale action accepted");
    }

    private AlertDialog confirmation(ComposerQueue queue,String message) {
        until("confirmation",()->field(queue,"confirmation") instanceof AlertDialog d && d.isShowing());
        AlertDialog d=(AlertDialog)field(queue,"confirmation");
        visible(findRequired(d.getWindow().getDecorView(),message));
        return d;
    }

    private void confirm(ComposerQueue queue,View button,String message,boolean cancel) throws Exception {
        click(button);
        AlertDialog d=confirmation(queue,message);
        shot(mode+"-confirm");
        if(cancel) {
            click(d.getButton(-2));
            until("cancel",()->field(queue,"confirmation")==null);
            require(writes.get()==0,"cancel wrote");
            click(button);
            d=confirmation(queue,message);
        }
        click(d.getButton(-1));
    }
}
