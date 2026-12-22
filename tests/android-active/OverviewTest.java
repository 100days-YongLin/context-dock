package app.mindflow.mobile;

import android.app.*;
import android.content.Intent;
import android.content.res.Configuration;
import android.os.*;
import android.view.*;
import android.widget.*;
import java.net.*;
import java.util.function.Predicate;
import java.util.function.BooleanSupplier;
import static app.mindflow.mobile.OverviewRelay.*;

public final class OverviewTest extends Instrumentation {
    private Activity activity;
    private boolean narrow;

    @Override public void onCreate(Bundle arguments) { super.onCreate(arguments); narrow="narrow".equals(arguments.getString("mode")); start(); }
    @Override public void onStart() {
        Bundle result=new Bundle();
        try {
            require("app.mindflow.activefixture".equals(getTargetContext().getPackageName()),"fixture APK only");
            URL.setURLStreamHandlerFactory(p->!"https".equals(p)?null:new URLStreamHandler(){
                protected URLConnection openConnection(URL url) { return new OverviewRelay(url); }
            });
            getUiAutomation();
            activity=startActivitySync(new Intent(getTargetContext(),MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
            verify();
            require(failure==null,"unexpected request");
            result.putString("result","passed path="+visited+" snapshots="+snapshots+" reads="+reads);
            finish(-1,result);
        } catch (Throwable t) {
            try { shot("failure"); } catch (Throwable ignored) {}
            result.putString("path",visited.toString());
            result.putString("failure",android.util.Log.getStackTraceString(failure==null?t:failure));
            finish(0,result);
        }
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

    private void verify() throws Exception {
        EditText user=(EditText)await(v->v instanceof EditText t && "账号".contentEquals(t.getHint()));
        EditText pass=(EditText)await(v->v instanceof EditText t && "密码".contentEquals(t.getHint()));
        runOnMainSync(()->{ user.setText("fixture"); pass.setText("isolated"); });
        runOnMainSync(text("登录")::performClick);
        text("列表");
        tap(description("活跃总览，4 个活跃任务树"));
        tap(description("总览列表"));
        rows("春季调研","汇总访谈","核对发布清单","回归报告","整理附件");
        require(reads.get()==0 && visited.toString().equals("[A]"),"overview fetched other pages");
        checkTabs();
        shot("overview");

        if(narrow){ verifyNarrow(); return; }
        tap(filter("待答"));
        rows("核对发布清单");
        tap(text("核对发布清单"));
        text("交付组专属正文");
        require(reads.get()>0 && visited.toString().equals("[A, B]"),"incorrect page or chat");
        shot("chat");
        tap(description("返回"));
        rows("核对发布清单");
        checkTabs();
        shot("back");

        // The partition strip and the status filter both have a visible 全部.
        tap(description("活跃分区，交付"));
        rows("核对发布清单");
        tap(filter("全部"));
        rows("核对发布清单","回归报告","整理附件");
        require(description("活跃分区，交付").isSelected() && filter("全部").isSelected(),"filter changed partition");
        shot("all-statuses");
        tap(filter("运行中"));
        await(v->v instanceof TextView t && t.getText().toString().startsWith("没有符合条件"));
        tap(description("活跃分区，全部"));
        rows("汇总访谈");
        require(description("活跃分区，全部").isSelected() && filter("运行中").isSelected(),"partition changed filter");
        tap(description("活跃分区，全部"));
        rows("汇总访谈");
        require(filter("运行中").isSelected(),"repeated partition tap cleared filter");
        shot("all-canvases");
        tap(filter("全部"));
        rows("春季调研","汇总访谈","核对发布清单","回归报告","整理附件");
        tap(description("活跃分区，交付"));
        rows("核对发布清单","回归报告","整理附件");
        refresh("refresh");
        rows("更新发布清单","回归报告","整理附件");
        shot("refresh");
        tap(description("进入画布，交付"));
        text("列表");
        require(active.equals("B"),"wrong canvas");
        shot("canvas");
        tap(description("活跃总览，4 个活跃任务树"));
        rows("更新发布清单","回归报告","整理附件");
        refresh("empty");
        await(v->v instanceof TextView t && t.getText().toString().startsWith("暂无活跃任务"));
        description("活跃总览，0 个活跃任务树");
        shot("empty");
        refresh("base");
        rows("春季调研","汇总访谈","核对发布清单","回归报告","整理附件");
        tap(description("排序，项目顺序"));
        waitForIdleSync();
        SystemClock.sleep(350);
        var option=getUiAutomation().getRootInActiveWindow().findAccessibilityNodeInfosByText("最近活跃");
        require(!option.isEmpty(),"sort popup");
        android.graphics.Rect rect=new android.graphics.Rect();
        option.get(0).getBoundsInScreen(rect);
        long start=SystemClock.uptimeMillis();
        touch(start,0,rect.centerX(),rect.centerY());
        touch(start,1,rect.centerX(),rect.centerY());
        description("排序，最近活跃");
        shot("recent");
        rows("回归报告","春季调研","汇总访谈","核对发布清单","整理附件");

        // A canvas shortcut must not read a chat. Before the next cross-page
        // tap resolves, replace the target session under the same task ID.
        int before=reads.get();
        tap(description("进入画布，研发"));
        text("列表");
        require(active.equals("A") && reads.get()==before,"canvas shortcut opened history");
        tap(description("活跃总览，4 个活跃任务树"));
        tap(filter("待答"));
        rows("核对发布清单");
        rebindOnSwitch=true;
        tap(text("核对发布清单"));
        until("target page revalidated",()->active.equals("B") && version.equals("rebound"));
        await(v->v instanceof TextView t && t.getText().toString().startsWith("没有符合条件"));
        tap(filter("全部"));
        text("换绑后的任务");
        shot("rebound");
        refresh("paused");
        rows("整理附件");
        View paused=description("活跃总览，1 个活跃任务树");
        shot("paused");
        require(!paused.getContentDescription().toString().contains("运行中"),"paused queue shown as running");
        await(v->v instanceof TextView t && t.getText().toString().contains("队列暂停"));
        refresh("legacy");
        description("活跃总览，数据不可用");
        await(v->v instanceof TextView t && t.getText().toString().contains("升级")
            && t.getText().toString().contains("网关"));
        runOnMainSync(()->require(find(activity.getWindow().getDecorView(),
            v->v instanceof TextView t && ("整理附件".contentEquals(t.getText())
                || t.getText().toString().contains("暂无活跃任务")))==null,"stale or empty legacy overview"));
        tap(description("返回"));
        text("列表");
        tap(description("活跃总览，数据不可用"));
        await(v->v instanceof TextView t && t.getText().toString().contains("升级"));
        shot("legacy");
        refresh("paused");
        rows("整理附件");
        shot("recovered");
        require(reads.get()==before && visited.toString().equals("[A, B, A, B]"),"stale chat opened");
    }

    private void verifyNarrow() throws Exception {
        var config=activity.getResources().getConfiguration();
        require(config.screenWidthDp<=320 && (config.uiMode & Configuration.UI_MODE_NIGHT_MASK)==Configuration.UI_MODE_NIGHT_YES,"expected narrow night configuration");
        scrollFilter(true);
        tap(filter("异常"));
        await(v->v instanceof TextView t && t.getText().toString().startsWith("没有符合条件"));
        shot("filter-end");
        scrollFilter(false);
        tap(filter("全部"));
        rows("春季调研","汇总访谈","核对发布清单","回归报告","整理附件");
        // Between tap and fresh projection, a recently finished task ages out.
        // It remains on the destination canvas with the same node and session.
        expireOnSwitch=true;
        tap(text("回归报告"));
        rows("春季调研","汇总访谈","核对发布清单","整理附件");
        require(active.equals("B") && reads.get()==0,"expired summary opened history");
        shot("expired");
        expireOnSwitch=false;
        refresh("base");
        rows("春季调研","汇总访谈","核对发布清单","回归报告","整理附件");
        tap(description("活跃分区，交付"));
        tap(filter("待答"));
        rows("核对发布清单");
        tap(text("核对发布清单"));
        text("交付组专属正文");
        require(reads.get()>0,"missing authorized history");
        shot("chat");
        tap(description("返回"));
        rows("核对发布清单");
        require(description("活跃分区，交付").isSelected() && filter("待答").isSelected(),"return lost selection");
        shot("back");
        int before=reads.get();
        refresh("refresh");
        await(v->v instanceof TextView t && t.getText().toString().startsWith("没有符合条件"));
        require(description("活跃分区，交付").isSelected() && filter("待答").isSelected(),"refresh lost selection");
        shot("filtered-empty");
        tap(filter("全部"));
        tap(description("活跃分区，研发"));
        rows("春季调研","汇总访谈");
        refresh("pruned");
        rows("核对发布清单","回归报告","整理附件");
        View all=description("活跃分区，全部");
        require(all.isSelected() && ((ViewGroup)all.getParent()).getChildCount()==2,"revoked partition retained");
        shot("pruned");
        refresh("base");
        rows("春季调研","汇总访谈","核对发布清单","回归报告","整理附件");
        checkTabs();
        refresh("reverse");
        rows("春季调研","汇总访谈","核对发布清单","回归报告","整理附件");
        checkTabs();
        tap(description("返回"));
        text("列表");
        tap(description("活跃总览，4 个活跃任务树"));
        rows("核对发布清单","回归报告","整理附件","春季调研","汇总访谈");
        shot("reordered");
        tap(description("活跃分区，交付"));
        tap(filter("待答"));
        refresh("long");
        ListView list=(ListView)await(v->v instanceof ListView l && l.getCount()==13);
        runOnMainSync(()->list.setSelectionFromTop(5,-12));
        anchor(list,5);
        shot("scroll-before");
        refresh("shifted");
        anchor(list,6);
        shot("scroll-after");
        require(reads.get()==before,"refresh fetched chat");
        tap(text("核对发布清单"));
        text("交付组专属正文");
        tap(description("返回"));
        anchor(list,6);
        require(filter("待答").isSelected() && description("活跃分区，交付").isSelected(),"lost filters after scroll");
        shot("scroll-return");
        before=reads.get();
        rotated=true;
        refresh("base");
        await(v->v instanceof TextView t && t.getText().toString().contains("请选择要连接的电脑"));
        runOnMainSync(()->require(find(activity.getWindow().getDecorView(),v->v instanceof TextView t &&
            java.util.Set.of("核验项 0","交付组专属正文","核对发布清单","汇总访谈","回归报告","整理附件","春季调研")
                .contains(t.getText().toString()))==null,"stale data after pin change"));
        shot("rotated");
        require(reads.get()==before && visited.toString().equals("[A, B]"),"unexpected history or canvas");
    }

    private void scrollFilter(boolean end) {
        View track=(View)filter("待答").getParent().getParent();
        android.graphics.Rect rect=new android.graphics.Rect();
        require(track.getGlobalVisibleRect(rect),"filter track not visible");
        if(!track.canScrollHorizontally(end?1:-1)) return;
        long start=SystemClock.uptimeMillis();
        int from=end?rect.right-20:rect.left+20, to=rect.left+rect.right-from;
        touch(start,0,from,rect.centerY());
        for(int i=1;i<=10;i++){
            SystemClock.sleep(18);
            touch(start,2,from+(to-from)*i/10,rect.centerY());
        }
        touch(start,1,to,rect.centerY());
        until("filter scroll",()->!track.canScrollHorizontally(end?1:-1));
        SystemClock.sleep(300);
    }

    private void anchor(ListView list,int index) {
        until("same top task and offset "+index,()->list.isShown() && list.getFirstVisiblePosition()==index
            && list.getChildCount()>0 && Math.abs(list.getChildAt(0).getTop()+12)<=1
            && find(list.getChildAt(0),v->v instanceof TextView t && "核验项 0".contentEquals(t.getText()))!=null);
    }

    private void checkTabs() {
        View first=description("活跃总览，4 个活跃任务树");
        View all=description("活跃分区，全部");
        runOnMainSync(()->{
            require(first.isSelected() && ((ViewGroup)first.getParent()).getChildAt(0)==first,"first group");
            ViewGroup strip=(ViewGroup)all.getParent();
            require(all.isSelected() && strip.getChildAt(0)==all && strip.getChildCount()==3,"all partitions");
            String[] labels={"全部","研发 · 调研","交付 · 发布"};
            for(int i=0;i<labels.length;i++){
                View tab=strip.getChildAt(i);
                require(("活跃分区，"+labels[i]).contentEquals(tab.getContentDescription())
                    && tab.isSelected()==(i==0),"partition order or selection");
            }
        });
    }

    private View filter(String label) {
        return await(v->v instanceof Button b && label.contentEquals(b.getText()));
    }

    private View description(String prefix) {
        return await(v->String.valueOf(v.getContentDescription()).startsWith(prefix));
    }

    private void rows(String... names) {
        until("overview row order "+java.util.Arrays.toString(names),()->{
            View root=activity.getWindow().getDecorView();
            View view=find(root,v->v instanceof ListView);
            if (!(view instanceof ListView list) || list.getCount()!=names.length) return false;
            for(int i=0;i<names.length;i++){
                String name=names[i];
                View row=list.getChildAt(i);
                if(row==null || find(row,v->v instanceof TextView t && name.contentEquals(t.getText()))==null)
                    return false;
            }
            return true;
        });
    }

    private void refresh(String next) {
        version=next;
        int before=snapshots.get();
        tap(description("刷新"));
        until("snapshot refresh",()->snapshots.get()>before);
    }
}
