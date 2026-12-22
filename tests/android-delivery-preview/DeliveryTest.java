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
import static app.mindflow.mobile.DeliveryRelay.*;

public final class DeliveryTest extends Instrumentation {
    private Activity activity;
    private WorkspaceView workspace;
    private Bundle args;

    @Override public void onCreate(Bundle arguments) { super.onCreate(arguments); args=arguments; start(); }
    @Override public void onStart() {
        Bundle result=new Bundle();
        try {
            require("app.mindflow.deliveryfixture".equals(getTargetContext().getPackageName()),"fixture APK only");
            mode=args.getString("theme");
            URL.setURLStreamHandlerFactory(p->!"https".equals(p)?null:new URLStreamHandler(){
                protected URLConnection openConnection(URL url) { return new DeliveryRelay(url); }
            });
            getUiAutomation();
            samples();
            if(mode.equals("dark")) require(getTargetContext().getResources().getConfiguration().screenWidthDp==320,"wrong width");
            activity=startActivitySync(new Intent(getTargetContext(),MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
            verify();
            require(failure==null,"unexpected request");
            result.putString("result","passed "+args.getString("stage")+" "+mode+" claims="+claims+
                " refreshes="+refreshes+" byFile="+reads);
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
        View card=text("滨江线周末出行");
        runOnMainSync(()->{
            for (View v=card;v!=null;v=v.getParent() instanceof View parent?parent:null) {
                if (v.isClickable()) { v.performClick(); return; }
                if (v.getParent() instanceof ListView list) {
                    list.performItemClick(v,list.getPositionForView(v),0); return;
                }
            }
        });
        text("换乘指南和出行清单已整理好。");
        workspace=(WorkspaceView)field(activity,"workspace");
        android.content.IntentFilter filter=new android.content.IntentFilter(Intent.ACTION_CREATE_DOCUMENT);
        filter.addCategory(Intent.CATEGORY_OPENABLE);
        filter.addDataType("*/*");
        ActivityMonitor picker=addMonitor(filter,new ActivityResult(Activity.RESULT_OK,new Intent().setData(SaveSink.OUT)),true);
        shot("chat");
        tap(await(v->v instanceof TextView t && t.getText().toString().contains("交付文件")));
        row(0);
        shot("files");
        require(claims.get()==0,"opening list downloaded");
        String stage=args.getString("stage");
        expected=0;
        if("direct".equals(stage)) tap(await(v->v.isClickable() && has(v,"另存为 "+names[0])));
        else {
            clickFile(0);
            if("recheck".equals(stage)) {
                pdf(1);
                closePreview(false);
                View old=await(v->v.isClickable() && has(v,"预览文件 "+names[0]));
                runOnMainSync(()->{revoked=true;old.performClick();});
                await(v->has(v,"交付已变化"));
                shot("recheck-denied");
                require(claims.get()==1 && picker.getHits()==0 && activity.hasWindowFocus(),"cached PDF reopened");
                return;
            }
            if(!"baseline".equals(stage)) previewCases(picker);
        }
        java.io.File out=new java.io.File(getTargetContext().getFilesDir(),"export");
        until("saved PDF",()->out.length()==contents[0].length);
        require(picker.getHits()==1 && java.util.Arrays.equals(contents[0],java.nio.file.Files.readAllBytes(out.toPath())),"SAF output");
        shot("saved");
        if(!"full".equals(stage)) require(claims.get()==1,"duplicate direct download");
        if("full".equals(stage)) {
            require(reads.get(0)==3,"save must fetch verified bytes");
            revoke(picker);
        }
    }

    private void tap(View target) {
        int[] point=new int[2];
        runOnMainSync(()->target.requestRectangleOnScreen(new android.graphics.Rect(0,0,target.getWidth(),target.getHeight()),true));
        SystemClock.sleep(280);
        runOnMainSync(()->{
            android.graphics.Rect r=new android.graphics.Rect();
            require(target.getGlobalVisibleRect(r),"hidden target");
            point[0]=r.centerX();
            point[1]=r.centerY();
        });
        long start=SystemClock.uptimeMillis();
        for(int action:new int[]{MotionEvent.ACTION_DOWN,MotionEvent.ACTION_UP}) {
            MotionEvent e=MotionEvent.obtain(start,SystemClock.uptimeMillis(),action,point[0],point[1],0);
            e.setSource(InputDevice.SOURCE_TOUCHSCREEN);
            sendPointerSync(e);
            e.recycle();
        }
        waitForIdleSync();
    }
    private void until(String reason,BooleanSupplier ok) {
        for(int i=0;i<160 && failure==null;i++) {
            boolean[] ready={false};
            runOnMainSync(()->ready[0]=ok.getAsBoolean());
            if(ready[0]) return;
            SystemClock.sleep(60);
        }
        throw new AssertionError(reason);
    }
    private View row(int i) {
        return await(v->v instanceof TextView t && t.getText().toString().contains(names[i]));
    }
    private void clickFile(int i) {
        expected=i;
        tap(row(i));
    }
    private View inDialog(Predicate<View> matcher) {
        for(View root:android.view.inspector.WindowInspector.getGlobalWindowViews()) {
            if(root==activity.getWindow().getDecorView() || !root.isShown()) continue;
            View v=find(root,matcher);
            if(v!=null) return v;
        }
        return null;
    }
    private View dialogView(String label,Predicate<View> match) {
        View[] v={null};
        until("missing "+label,()->(v[0]=inDialog(match))!=null);
        return v[0];
    }
    private static boolean has(View v,String label) {
        return v instanceof TextView t && t.getText().toString().contains(label)
            || v.getContentDescription()!=null && v.getContentDescription().toString().contains(label);
    }
    private View action(String text) {
        return dialogView(text,v->v.isClickable() && v.isEnabled() && has(v,text));
    }
    private void closePreview(boolean back) {
        if(back) sendKeyDownUpSync(KeyEvent.KEYCODE_BACK);
        else tap(action("返回"));
        until("return to conversation",()->activity.hasWindowFocus() && inDialog(v->has(v,"另存"))==null);
        text("换乘指南和出行清单已整理好。");
    }
    private void pdf(int hits) {
        dialogView("rendered PDF",v->v instanceof ImageView image && image.getDrawable() instanceof android.graphics.drawable.BitmapDrawable);
        require(reads.get(0)==hits,"expected "+hits+" PDF claims, got "+reads.get(0));
    }
    private int matches(android.webkit.WebView web,String text) throws Exception {
        var done=new java.util.concurrent.CountDownLatch(1);
        int[] hits={-1};
        runOnMainSync(()->{
            web.setFindListener((active,count,finished)->{
                if(finished) { hits[0]=count;done.countDown(); }
            });
            web.findAllAsync(text);
        });
        require(done.await(5,java.util.concurrent.TimeUnit.SECONDS),"document search timed out");
        return hits[0];
    }
    private void html(int i,String tag) throws Exception {
        clickFile(i);
        android.webkit.WebView web=(android.webkit.WebView)dialogView("HTML",v->v instanceof android.webkit.WebView);
        until("HTML layout",()->web.getProgress()==100 && web.getContentHeight()>0);
        runOnMainSync(()->{
            var s=web.getSettings();
            require(!s.getJavaScriptEnabled() && s.getBlockNetworkLoads() && !s.getAllowFileAccess()
                && !s.getAllowContentAccess(),"active document");
        });
        // A completed navigation can still be an intercepted empty document.
        String needle=i==1?"沿江步道":"07:30";
        require(matches(web,needle)>0,"missing rendered text "+needle);
        require(matches(web,"SCRIPT_RAN")==0,"active content visible");
        runOnMainSync(()->{ web.clearMatches();web.setFindListener(null); });
        shot(tag);
        android.graphics.Rect bounds=new android.graphics.Rect();
        runOnMainSync(()->web.getGlobalVisibleRect(bounds));
        android.graphics.Bitmap frame=getUiAutomation().takeScreenshot();
        int ink=0;
        try {
            int base=android.graphics.Color.green(frame.getPixel(bounds.left+5,bounds.top+5));
            for(int y=bounds.top+10;y<bounds.bottom-10;y+=3)
                for(int x=bounds.left+10;x<bounds.right-10;x+=3)
                    if(Math.abs(android.graphics.Color.green(frame.getPixel(x,y))-base)>60) ink++;
        } finally { frame.recycle(); }
        require(ink>80,"blank "+tag+" document, sampled ink="+ink);

        require(reads.get(i)==1,"HTML fetch count");
        closePreview(true);
    }
    private void previewCases(ActivityMonitor picker) throws Exception {
        pdf(1);
        shot("pdf");
        tap(action("下一页"));
        dialogView("page 2",v->has(v,"2 / 2"));
        shot("page-two");
        closePreview(false);
        clickFile(0);
        pdf(1);
        shot("cached");
        closePreview(true);

        // Only age this fixture's single PDF, without changing the emulator clock.
        java.io.File folder=new java.io.File(getTargetContext().getCacheDir(),"delivery-previews-v1");
        var cached=folder.listFiles(f->f.isFile() && f.length()==contents[0].length);
        require(cached!=null && cached.length==1 && cached[0].setLastModified(
            System.currentTimeMillis()-java.util.concurrent.TimeUnit.DAYS.toMillis(8)),"age PDF");
        clickFile(0);
        pdf(2);
        closePreview(false);
        html(1,"html");
        html(2,"htm");
        failNext=true;
        clickFile(3);
        await(v->has(v,"下载失败"));
        shot("network-error");
        require(reads.get(3)==1 && activity.hasWindowFocus(),"silent retry");
        clickFile(3);
        dialogView("text",v->has(v,"提前十分钟到站"));
        require(reads.get(3)==2,"explicit retry");
        shot("text");
        closePreview(false);
        clickFile(4);
        dialogView("invalid PDF",v->has(v,"无法预览") || has(v,"预览失败"));
        action("另存");
        shot("broken");
        closePreview(false);
        require(picker.getHits()==0,"preview started export");
        clickFile(0);
        pdf(2);
        tap(action("另存"));
    }

    private void revoke(ActivityMonitor picker) throws Exception {
        View stale=await(v->v.isClickable() && has(v,"预览文件 "+names[0]));
        clickFile(0);
        pdf(3);
        View retired=action("另存");
        int count=claims.get();
        revoked=true;
        // Simulate a desktop revocation on the next verified poll.
        runOnMainSync(()->((View)field(workspace,"refresh")).performClick());
        until("revoked preview remained",()->activity.hasWindowFocus() && inDialog(v->has(v,"另存"))==null);
        runOnMainSync(()->{retired.performClick();stale.performClick();});
        waitForIdleSync();
        shot("revoked");
        require(picker.getHits()==1 && claims.get()==count,"expired grant reused");
        runOnMainSync(()->require(find(activity.getWindow().getDecorView(),v->has(v,names[0]))==null &&
            inDialog(v->has(v,"另存"))==null,"retired file visible"));
    }
}
