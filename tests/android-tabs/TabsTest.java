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
import static app.mindflow.mobile.TabsRelay.*;

public final class TabsTest extends Instrumentation {
    private Activity activity;
    private WorkspaceView workspace;
    private Bundle args;

    @Override public void onCreate(Bundle arguments) { super.onCreate(arguments); args=arguments; start(); }
    @Override public void onStart() {
        Bundle result=new Bundle();
        try {
            require("app.mindflow.tabsfixture".equals(getTargetContext().getPackageName()),"fixture APK only");
            mode=args.getString("mode","legacy");
            if (mode.equals("narrow")) directory=DirectoryData.narrow;
            URL.setURLStreamHandlerFactory(p->!"https".equals(p)?null:new URLStreamHandler(){
                protected URLConnection openConnection(URL url) { return new TabsRelay(url); }
            });
            getUiAutomation();
            activity=startActivitySync(new Intent(getTargetContext(),MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
            verify();
            require(failure==null,"unexpected request");
            result.putString("result","passed "+mode+" path="+visited+" snapshots="+snapshots+" reads="+reads);
            finish(-1,result);
        } catch (Throwable t) {
            try { shot("failure"); } catch (Throwable ignored) {}
            result.putString("path",visited.toString());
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

    private void until(String name,BooleanSupplier check) {
        for (int i=0;i<160 && failure==null;i++) {
            boolean[] done={false};
            runOnMainSync(()->done[0]=check.getAsBoolean());
            if (done[0]) return;
            SystemClock.sleep(50);
        }
        throw new AssertionError(name);
    }

    private void click(View view) {
        runOnMainSync(()->{
            require(view!=null && view.isShown() && view.isEnabled() && view.isClickable(),"action unavailable");
            view.performClick();
        });
    }

    private void verify() throws Exception {
        EditText user=(EditText)await(v->v instanceof EditText t && "账号".contentEquals(t.getHint()));
        EditText pass=(EditText)await(v->v instanceof EditText t && "密码".contentEquals(t.getHint()));
        runOnMainSync(()->{ user.setText("fixture"); pass.setText("isolated"); });
        runOnMainSync(text("登录")::performClick);
        text("列表");
        workspace=(WorkspaceView)field(activity,"workspace");
        if (mode.equals("single")) {
            require(find(workspace,v->v instanceof CanvasTabs)==null,"tabs on single grant");
            open("A2","");
            shot("single");
            return;
        }
        if (mode.equals("legacy") || mode.equals("invalid")) {
            selected("A2","全部画布","调研");
            require(track(true).getChildCount()==1 && track(false).getChildCount()==5,"flat fallback");
            click(tab(false,"清单"));
            selected("B1","全部画布","清单");
            open("B1","");
            shot("fallback");
            return;
        }
        selected("A2","研发","调研");
        shot("initial");
        switch (mode) {
            case "switch" -> {
                click(tab(false,"调研"));
                click(tab(false,"复盘"));
                selected("A3","研发","复盘");
                click(tab(true,"交付"));
                selected("B1","交付","清单");
                click(tab(false,"调研"));
                selected("B2","交付","调研");
                shot("second");
                click(tab(true,"研发"));
                selected("A3","研发","复盘");
                click(tab(true,"交付"));
                selected("B2","交付","调研");
                require(visited.equals(java.util.List.of("A2","A3","B1","B2","A3","B2")),"wrong switch path");
                shot("remembered");
            }
            case "drafts" -> {
                EditText a=open("A2","");
                runOnMainSync(()->a.setText("草稿甲"));
                click(tab(true,"交付"));
                selected("B1","交付","清单");
                click(tab(false,"调研"));
                selected("B2","交付","调研");
                EditText b=open("B2","");
                runOnMainSync(()->b.setText("草稿乙"));
                shot("draft-b");
                click(tab(true,"研发"));
                selected("A2","研发","调研");
                open("A2","草稿甲");
                shot("draft-a");
                click(tab(true,"交付"));
                selected("B2","交付","调研");
                open("B2","草稿乙");
            }
            case "refresh" -> {
                refresh(DirectoryData.groupOnly);
                selected("A2","仅组名变更","调研");
                shot("group-only");
                refresh(DirectoryData.renamed);
                selected("A2","新版研发","调研");
                until("directory order",()->"交付".contentEquals(track(true).getChildAt(0).getTooltipText())
                    && "复盘".contentEquals(track(false).getChildAt(0).getTooltipText()));
                shot("renamed");
                click(tab(false,"新版设计"));
                selected("A1","新版研发","新版设计");
            }
            case "timeout" -> {
                int before=snapshots.get();
                click(tab(true,"交付"));
                until("failed switch must check original",()->attempts.get()==1 && snapshots.get()>before);
                selected("A2","研发","调研");
                require(visited.size()==1,"unverified page published");
                shot("recovered");
                click(tab(true,"交付"));
                selected("B1","交付","清单");
                require(attempts.get()==2,"unexpected retry");
            }
            case "prune" -> {
                EditText editor=open("A2","");
                runOnMainSync(()->editor.setText("应清除的草稿"));
                click(tab(true,"交付"));
                selected("B1","交付","清单");
                refresh(DirectoryData.pruned);
                until("pruned count",()->groupCount("研发",2));
                click(tab(true,"研发"));
                selected("A1","研发","设计稿");
                shot("removed");
                refresh(DirectoryData.base);
                until("restored count",()->groupCount("研发",3));
                click(tab(false,"调研"));
                selected("A2","研发","调研");
                open("A2","");
                shot("pruned");
            }
            case "search" -> {
                click(await(v->"搜索全部画布".contentEquals(String.valueOf(v.getContentDescription()))));
                EditText query=(EditText)await(v->v instanceof EditText t && "搜索画布名称".contentEquals(t.getHint()));
                runOnMainSync(()->query.setText("清单"));
                until("filtered row",()->find(workspace,v->"B1".equals(v.getTag()) &&
                    v.getParent() instanceof ListView list && list.getCount()==1)!=null);
                shot("search");
                tap(await(v->"B1".equals(v.getTag()) && v.getParent() instanceof ListView));
                selected("B1","交付","清单");
            }
            case "narrow" -> {
                require(activity.getResources().getConfiguration().screenWidthDp<=330,"not narrow");
                scrollToEnd(false);
                tap(tab(false,"研究画布12"));
                selected("A12","研发","研究画布12");
                shot("lower-end");
                scrollToEnd(true);
                tap(tab(true,"项目分组10"));
                selected("C10","项目分组10","项目画布10");
                shot("upper-end");
                click(tab(true,"研发"));
                selected("A12","研发","研究画布12");
                shot("reveal");
            }
            default -> throw new AssertionError("unknown mode");
        }
    }

    private ViewGroup track(boolean upper) {
        View tabs=(View)field(workspace,"canvasTabs");
        HorizontalScrollView scroll=(HorizontalScrollView)field(tabs,upper?"groups":"pages");
        return (ViewGroup)scroll.getChildAt(0);
    }

    private boolean groupCount(String label,int count) {
        return find(workspace,v->("分组，"+label+"，"+count+" 张画布").contentEquals(
            String.valueOf(v.getContentDescription())))!=null;
    }

    private View tab(boolean upper,String name) {
        return await(v->v.getParent()==track(upper) && name.equals(v.getTooltipText()));
    }

    private boolean chosen(boolean upper,String label) {
        ViewGroup row=track(upper);
        int selected=0;
        for (int i=0;i<row.getChildCount();i++) {
            View v=row.getChildAt(i);
            if (!v.isSelected()) continue;
            android.graphics.Rect bounds=new android.graphics.Rect();
            if (!label.equals(v.getTooltipText()) || !v.getGlobalVisibleRect(bounds)
                    || bounds.width()<v.getWidth()-1 || bounds.height()<v.getHeight()-1) return false;
            selected++;
        }
        return selected==1;
    }

    private void selected(String id,String group,String page) {
        until("selection "+id+" / "+group+" / "+page,()->id.equals(active)
            && id.equals(((org.json.JSONObject)field(workspace,"page")).optString("id"))
            && chosen(true,group) && chosen(false,page));
    }

    private void selectRow(View card) {
        runOnMainSync(()->{
            for (View v=card;v!=null;v=v.getParent() instanceof View parent?parent:null) {
                if (v.isClickable()) { v.performClick(); return; }
                if (v.getParent() instanceof ListView list) {
                    list.performItemClick(v,list.getPositionForView(v),0); return;
                }
            }
            throw new AssertionError("row unavailable");
        });
    }

    private EditText open(String id,String draft) {
        click(text("列表"));
        selectRow(text("任务 "+id));
        text("正文 "+id);
        EditText editor=(EditText)field(workspace,"editor");
        until("draft on "+id,()->editor.isShown() && editor.isEnabled() && draft.contentEquals(editor.getText()));
        runOnMainSync(()->require(find(workspace,v->v instanceof TextView t &&
            t.getText().toString().startsWith("正文 ") && !("正文 "+id).contentEquals(t.getText()))==null,"stale body"));
        return editor;
    }

    private void refresh(String data) {
        directory=data;
        int before=snapshots.get();
        click(await(v->"刷新".contentEquals(String.valueOf(v.getContentDescription()))));
        until("refresh",()->snapshots.get()>before);
    }

    private void touch(long start,int action,float x,float y) {
        MotionEvent e=MotionEvent.obtain(start,SystemClock.uptimeMillis(),action,x,y,0);
        e.setSource(InputDevice.SOURCE_TOUCHSCREEN);
        try { sendPointerSync(e); } finally { e.recycle(); }
    }

    private void tap(View tab) {
        android.graphics.Rect r=new android.graphics.Rect();
        require(tab.getGlobalVisibleRect(r) && r.width()==tab.getWidth(),"offscreen target");
        long start=SystemClock.uptimeMillis();
        touch(start,0,r.centerX(),r.centerY());
        touch(start,1,r.centerX(),r.centerY());
    }

    private void scrollToEnd(boolean upper) {
        HorizontalScrollView scroll=(HorizontalScrollView)track(upper).getParent();
        HorizontalScrollView other=(HorizontalScrollView)track(!upper).getParent();
        int fixed=other.getScrollX();
        android.graphics.Rect r=new android.graphics.Rect();
        require(scroll.getGlobalVisibleRect(r) && scroll.canScrollHorizontally(1),"track cannot scroll");
        for (int n=0;n<12 && scroll.canScrollHorizontally(1);n++) {
            long start=SystemClock.uptimeMillis();
            touch(start,0,r.right-30,r.centerY());
            for (int i=1;i<=10;i++) {
                SystemClock.sleep(18);
                touch(start,2,r.right-30-(r.width()-60)*i/10f,r.centerY());
            }
            touch(start,1,r.left+30,r.centerY());
            SystemClock.sleep(300);
        }
        SystemClock.sleep(350);
        require(scroll.getScrollX()>0 && !scroll.canScrollHorizontally(1) &&
            other.getScrollX()==fixed,"tracks scrolled together or stopped early");
    }
}
