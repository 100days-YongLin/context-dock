package app.mindflow.mobile;

import android.app.*;
import android.content.Intent;
import android.graphics.*;
import android.os.*;
import android.view.*;
import android.view.accessibility.AccessibilityNodeInfo;
import android.widget.*;
import java.io.OutputStream;
import java.net.*;
import java.util.function.Predicate;
import static app.mindflow.mobile.ImageRelay.*;

/** Exercises the real activity and Android picker, including pause/resume and authorization. */
public final class ImageTest extends Instrumentation {
    private Activity activity;
    private EditText editor;
    private static final String PKG="app.mindflow.imagetest";

    @Override public void onCreate(Bundle args) {
        super.onCreate(args);
        mode=args.getString("mode","standard");
        start();
    }

    @Override public void onStart() {
        Bundle result=new Bundle();
        try {
            check(PKG.equals(getTargetContext().getPackageName()) && Build.HARDWARE.startsWith("ranchu"),"test emulator only");
            URL.setURLStreamHandlerFactory(p->!"https".equals(p)?null:new URLStreamHandler(){
                protected URLConnection openConnection(URL url) { return new ImageRelay(url); }
            });
            try (SyntheticPhotos photos=new SyntheticPhotos(getTargetContext().getContentResolver())) {
                photos.create(true);
                photos.create(false);
                activity=startActivitySync(new Intent(getTargetContext(),MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
                verify();
                check(failure==null,"unexpected request");
            }
            result.putString("result","passed "+mode+" attempts="+attempts+" accepted="+accepted+" fetches="+ImageHistory.requests);
            finish(-1,result);
        } catch (Throwable problem) {
            ImageHistory.release.countDown();
            try { shot("failure"); } catch (Throwable ignored) {}
            Throwable cause=failure==null?problem:failure;
            // Keep request and response bodies out of instrumentation logs.
            result.putString("failure",cause.getClass().getSimpleName()+" "+
                (cause instanceof AssertionError?cause.getMessage():"")+" at "+cause.getStackTrace()[0]);
            finish(0,result);
        }
    }

    private View find(View v,Predicate<View> predicate) {
        if (!v.isShown()) return null;
        if (predicate.test(v)) return v;
        if (v instanceof ViewGroup group) for(int i=0;i<group.getChildCount();i++) {
            View child=find(group.getChildAt(i),predicate);
            if (child!=null) return child;
        }
        return null;
    }

    private View await(String title,Predicate<View> predicate) {
        View[] found={null};
        for (int i=0;i<240 && failure==null;i++) {
            runOnMainSync(()->found[0]=find(activity.getWindow().getDecorView(),predicate));
            if (found[0]!=null) return found[0];
            SystemClock.sleep(60);
        }
        throw new AssertionError("missing "+title);
    }

    private View text(String label) {
        return await(label,v->v instanceof TextView t && label.contentEquals(t.getText()));
    }

    private void click(View button) {
        runOnMainSync(()->{
            for (View v=button;v!=null;v=v.getParent() instanceof View p?p:null) {
                if (v.isClickable() && v.isEnabled()) { v.performClick(); return; }
                if (v.getParent() instanceof ListView list) {
                    list.performItemClick(v,list.getPositionForView(v),0);
                    return;
                }
            }
        });
        SystemClock.sleep(160);
    }

    private void shot(String name) throws Exception {
        SystemClock.sleep(480);
        Bitmap photo=getUiAutomation().takeScreenshot();
        try (OutputStream out=getTargetContext().openFileOutput(name+".png",0)) {
            if (name.equals("history")) {
                long total=0,count=0;
                for (int y=photo.getHeight()/5;y<photo.getHeight()*4/5;y+=12)
                    for (int x=0;x<photo.getWidth()/2;x+=12) { total+=Color.green(photo.getPixel(x,y)); count++; }
                check(mode.equals("night")?total/count<80:total/count>175,"wrong rendered theme");
            }
            check(photo.compress(Bitmap.CompressFormat.PNG,100,out),"capture");
        } finally { photo.recycle(); }
    }

    private void visible(View view) {
        Rect r=new Rect();
        check(view.getGlobalVisibleRect(r) && r.width()>=view.getWidth()-1 && r.height()>=view.getHeight()-1,
            "clipped toolbar");
        WindowInsets insets=view.getRootWindowInsets();
        check(r.bottom<=view.getRootView().getHeight()-insets.getInsets(WindowInsets.Type.ime()).bottom,"keyboard overlap");
    }

    private void open(String name,String history) {
        click(text(name));
        // With two large rows the first message can be outside the ListView viewport.
        if (history!=null) text(history);
        else thumb(false);
        editor=(EditText)await("composer",v->v instanceof EditText && v.isEnabled());
    }

    private void login() {
        EditText user=(EditText)await("login",v->v instanceof EditText t && "账号".contentEquals(t.getHint()));
        EditText pass=(EditText)await("password",v->v instanceof EditText t && "密码".contentEquals(t.getHint()));
        runOnMainSync(()->{user.setText("fixture");pass.setText("offline");});
        click(text("登录"));
        click(text("列表"));
        open("色彩校对",switch (mode) {
            case "night" -> null;
            case "missing" -> "图片已失效";
            case "late", "foreign", "oversize", "mime" -> "校对样例";
            default -> "请提供色卡样本";
        });
    }

    private void systemClick(String label) {
        for (int i=0;i<150;i++) {
            AccessibilityNodeInfo root=getUiAutomation().getRootInActiveWindow();
            if (root!=null) for (AccessibilityNodeInfo item:root.findAccessibilityNodeInfosByText(label)) {
                if (!item.isVisibleToUser()) continue;
                for (AccessibilityNodeInfo n=item;n!=null;n=n.getParent()) {
                    if (n.isEnabled() && n.isClickable() && n.performAction(AccessibilityNodeInfo.ACTION_CLICK)) return;
                }
            }
            SystemClock.sleep(80);
        }
        throw new AssertionError("missing picker or dialog action "+label);
    }

    private View add() { return text("从相册选择图片"); }

    private View remove(int index) {
        return await("remove "+index,v->("移除图片 "+index).contentEquals(String.valueOf(v.getContentDescription())));
    }

    // Photo Picker exposes dates rather than file names. Locate our saturated
    // color swatches in its live grid and inject actual taps, never a result URI.
    private void tapPhoto(boolean blue) throws Exception {
        int color=blue?0xff2061c9:0xffda5522;
        int lastX=-1,lastY=-1;
        // The picker animates between its partial and expanded sheet positions.
        // Require the same swatch position in consecutive frames before tapping.
        for (int attempt=0;attempt<30;attempt++) {
            SystemClock.sleep(300);
            AccessibilityNodeInfo root=getUiAutomation().getRootInActiveWindow();
            if (root==null || !String.valueOf(root.getPackageName()).contains("providers.media")) continue;
            Bitmap b=getUiAutomation().takeScreenshot();
            try {
                int half=b.getWidth()/20;
                grid: for (int y=b.getHeight()/8;y<b.getHeight()-half;y+=10) {
                    for (int x=half;x<b.getWidth()-half;x+=10) {
                        if (!near(b.getPixel(x,y),color) || !near(b.getPixel(x-half,y),color)
                                || !near(b.getPixel(x+half,y),color) || !near(b.getPixel(x,y+half),color)) continue;
                        if (lastX!=x || lastY!=y) {
                            lastX=x;
                            lastY=y;
                            break grid;
                        }
                        long time=SystemClock.uptimeMillis();
                        for (int action:new int[]{MotionEvent.ACTION_DOWN,MotionEvent.ACTION_UP}) {
                            MotionEvent event=MotionEvent.obtain(time,SystemClock.uptimeMillis(),action,x,y,0);
                            event.setSource(InputDevice.SOURCE_TOUCHSCREEN);
                            check(getUiAutomation().injectInputEvent(event,true),"picker tap");
                            event.recycle();
                        }
                        return;
                    }
                }
            } finally { b.recycle(); }
        }
        throw new AssertionError("fixture swatch not found");
    }

    private static boolean near(int pixel,int color) {
        return Math.abs(Color.red(pixel)-Color.red(color))<16 && Math.abs(Color.green(pixel)-Color.green(color))<16
            && Math.abs(Color.blue(pixel)-Color.blue(color))<16;
    }

    private void pick(boolean blue,int count) throws Exception {
        click(add());
        tapPhoto(blue);
        if (attempts==0 && count==1) shot("01-picker");
        if (count<4) systemClick("Add");
        remove(count);
        await("restored editor",v->v==editor && v.isEnabled() && v.hasWindowFocus());
    }

    private View send() {
        String label=queue()?"排队发送":"发送";
        return await(label,v->v instanceof Button b && label.contentEquals(b.getText()) && b.isEnabled());
    }

    private void expect(String colors,String prompt) { expectedPrompt=prompt; expectedColors=colors; }

    private void settled(int count) {
        await("acknowledged",v->v instanceof EditText e && e.isEnabled() && e.length()==0 && accepted==count);
        SystemClock.sleep(500);
        check(!text(queue()?"排队发送":"发送").isEnabled(),"image remained sendable after receipt");
        check(find(activity.getWindow().getDecorView(),v->"移除图片 1".equals(v.getContentDescription()))==null,
            "stale thumbnail after receipt");
    }

    private static boolean swatch(View v,boolean blue) {
        if (!(v instanceof ImageView thumb) || !(thumb.getDrawable() instanceof android.graphics.drawable.BitmapDrawable d)) return false;
        Bitmap b=d.getBitmap();
        return b!=null && !b.isRecycled() && b.getWidth()>=32 &&
            near(b.getPixel(b.getWidth()/2,b.getHeight()/2),blue?0xff2061c9:0xffda5522);
    }

    private View thumb(boolean blue) {
        return await(blue?"blue thumbnail":"orange thumbnail",v->swatch(v,blue) && v.getGlobalVisibleRect(new Rect()));
    }

    private void noPhoto() {
        runOnMainSync(()->check(find(activity.getWindow().getDecorView(),v->swatch(v,true)||swatch(v,false))==null,
            "unauthorized or stale image"));
    }

    private void history() throws Exception {
        boolean sendPhotos=mode.equals("history");
        if (sendPhotos) {
            pick(true,1);
            runOnMainSync(()->editor.setText(ImageHistory.CAPTION));
            expect("A",ImageHistory.CAPTION);
            shot("caption-draft");
            click(send());
            settled(1);
            thumb(true);
            pick(false,1);
            expect("B","请查看图片");
            click(send());
            settled(2);
        }
        text(ImageHistory.CAPTION);
        thumb(true);
        thumb(false);
        check(ImageHistory.requests.get()>=2,"image bytes must come from separate reads");
        for (View image:new View[]{thumb(true),thumb(false)}) {
            visible(image);
            check(((ImageView)image).getScaleType()==ImageView.ScaleType.FIT_CENTER,"cropped history");
        }
        shot("history");
        click(thumb(false));
        SystemClock.sleep(600);
        Bitmap preview=getUiAutomation().takeScreenshot();
        try {
            int hits=0;
            for (int y=0;y<preview.getHeight();y+=4) for(int x=0;x<preview.getWidth();x+=4)
                if (near(preview.getPixel(x,y),0xffda5522)) hits++;
            check(hits*16>preview.getWidth()*preview.getHeight()/12,"image did not expand");
        } finally { preview.recycle(); }
        shot("expanded");
        systemClick("关闭");
        click(text("返回"));
        open("只读图片权限测试","独立任务");
        noPhoto();
        shot("other");
        click(text("返回"));
        open("色彩校对",null);
        check(attempts==(sendPhotos?2:0) && attempts==accepted,"unexpected replay");
    }

    private void dialogText(String text) {
        for (int i=0;i<120 && failure==null;i++) {
            AccessibilityNodeInfo root=getUiAutomation().getRootInActiveWindow();
            if (root!=null) for (AccessibilityNodeInfo item:root.findAccessibilityNodeInfosByText(text))
                if (item.isVisibleToUser()) return;
            SystemClock.sleep(75);
        }
        throw new AssertionError("missing "+text);
    }

    private void pull(ListView list) {
        runOnMainSync(()->{
            long time=SystemClock.uptimeMillis();
            for (int action:new int[]{MotionEvent.ACTION_DOWN,MotionEvent.ACTION_MOVE,MotionEvent.ACTION_UP}) {
                MotionEvent event=MotionEvent.obtain(time,time+(action==MotionEvent.ACTION_DOWN?0:action==MotionEvent.ACTION_MOVE?32:96),action,30,action==MotionEvent.ACTION_DOWN?30:165,0);
                list.dispatchTouchEvent(event);
                event.recycle();
            }
        });
        waitForIdleSync();
    }

    private void earlier() throws Exception {
        runOnMainSync(()->editor.setText("保留当前草稿"));
        ListView list=(ListView)await("chat",v->v instanceof ListView && v.isShown());
        check(ImageHistory.pages.get()==0,"opening must stay at the bottom");
        runOnMainSync(()->list.setSelection(0));
        View before=text("同步记录 23");
        int[] y=new int[2],after=new int[2];
        runOnMainSync(()->before.getLocationOnScreen(y));
        pull(list);
        await("first page",v->v==list && list.getCount()==51);
        waitForIdleSync();
        View anchor=text("同步记录 23");
        runOnMainSync(()->anchor.getLocationOnScreen(after));
        check(Math.abs(y[1]-after[1])<=1,"page boundary moved "+(after[1]-y[1]));
        runOnMainSync(()->list.setSelection(0));
        text("旧页色卡");
        if (mode.equals("earlier-late")) {
            await("older image pending",v->ImageHistory.requests.get()==1);
            click(text("返回"));
            open("只读图片权限测试","独立任务");
            ImageHistory.release.countDown();
            await("late image",v->ImageHistory.returned);
            SystemClock.sleep(500);
            text("独立任务");
            noPhoto();
            check(attempts==0,"unexpected write");
            return;
        }
        thumb(true);
        shot("older");
        int count=ImageHistory.recent.get();
        await("live poll",v->ImageHistory.recent.get()>count);
        text("旧页色卡");
        check(ImageHistory.pages.get()==1,"poll triggered extra load");
        pull(list);
        await("oldest page",v->v==list && list.getCount()==52);
        runOnMainSync(()->list.setSelection(0));
        thumb(false);
        shot("oldest");
        pull(list);
        SystemClock.sleep(300);
        runOnMainSync(()->check("保留当前草稿".contentEquals(editor.getText()),"lost draft"));
        check(attempts==0 && ImageHistory.pages.get()==2 && ImageHistory.requests.get()==2,"unexpected request");
    }

    private void unavailable() throws Exception {
        await("image fetch",v->ImageHistory.requests.get()>0);
        if (mode.equals("late")) {
            click(text("返回"));
            open("只读图片权限测试","独立任务");
            ImageHistory.release.countDown();
            await("delayed result",v->ImageHistory.returned);
            SystemClock.sleep(900);
            text("独立任务");
        } else {
            if (mode.equals("missing")) {
                text("仅保留附图记录");
                await("count without handle",v->v instanceof TextView t &&
                    t.getText().toString().contains("无查看权限或图片已失效"));
            }
            View retry=await("failed image",v->String.valueOf(v.getContentDescription()).contains("加载失败"));
            check(ImageHistory.requests.get()==1,"unrequested retry");
            if (mode.equals("missing")) {
                click(retry);
                await("manual retry result",v->ImageHistory.requests.get()==2 &&
                    String.valueOf(v.getContentDescription()).contains("加载失败"));
            }
        }
        noPhoto();
        shot("result");
        check(attempts==0,"read dispatched a message");
    }

    private void verify() throws Exception {
        login();
        switch (mode) {
            case "earlier", "earlier-late" -> { earlier(); return; }
            case "history", "night" -> { history(); return; }
            case "missing", "foreign", "late", "oversize", "mime" -> { unavailable(); return; }
        }
        if (!queue()) {
            visible(text("Demo"));
            visible(text("medium"));
            visible(text("后台浏览器"));
            visible(await("device",v->v instanceof Button t && "Mini".contentEquals(t.getText())));
        }
        visible(text("更多"));
        visible(text("引用文件"));
        visible(text("权限"));
        visible(text("发送队列"));
        visible(add());
        pick(true,1);
        visible(remove(1));
        View preview=await("draft thumbnail",v->"预览图片 1".equals(v.getContentDescription()));
        visible(preview);
        check(swatch(preview,true) && ((ImageView)preview).getScaleType()==ImageView.ScaleType.FIT_CENTER,
            "missing or cropped draft");
        visible(send());
        shot("02-preview");
        check(attempts==0,"automatic upload");
        if (mode.equals("revoke")) {
            runOnMainSync(()->editor.setText("保留图片和文字"));
            revoked=true;
            click(text("刷新"));
            await("missing grant",v->v instanceof TextView t && t.getText().toString().contains("图片权限已变化"));
            check(!text("发送").isEnabled() && !add().isEnabled(),"permission fail-open");
            remove(1);
            check("保留图片和文字".contentEquals(editor.getText()) && attempts==0,"silently sent text");
            shot("03-revoked");
            revoked=false;
            click(text("刷新"));
            visible(send());
            check(attempts==0,"auto send after regrant");
            return;
        }
        if (mode.equals("limit")) {
            pick(false,2);
            pick(true,3);
            pick(false,4);
            check(!add().isEnabled(),"fifth picker enabled");
            shot("03-four");
            expect("ABAB","请查看图片");
            click(send());
            settled(1);
            check(attempts==1 && add().isEnabled(),"four-image receipt");
            return;
        }
        if (queue() || transfer()) {
            if (queue()) pick(false,2);
            expect(queue()?"AB":"A","请查看图片");
            click(send());
            if (mode.equals("handoff")) {
                check(attempts==0,"unconfirmed handoff");
                shot("03-confirm");
                systemClick("接手并发送");
            }
            settled(1);
            if (queue()) {
                visible(text("待发 1 · 图片 2 张"));
                check(ImageHistory.requests.get()==0,"queued images requested before delivery");
            }
            shot("04-result");
            check(attempts==1,"repeated send");
            return;
        }
        click(await("preview",v->"预览图片 1".equals(v.getContentDescription())));
        shot("02-expanded");
        systemClick("关闭");
        click(remove(1));
        check(!text("发送").isEnabled(),"remove did not clear send");
        shot("03-removed");
        pick(false,1);
        expect("B","请查看图片");
        click(send());
        settled(1);
        pick(true,1);
        pick(false,2);
        String message="对比两张色卡";
        runOnMainSync(()->{ editor.setText(message); editor.requestFocus(); });
        await("focused draft",v->v==editor && editor.isFocused() && v.hasWindowFocus());
        int[] xy=new int[2];
        runOnMainSync(()->editor.getLocationOnScreen(xy));
        long time=SystemClock.uptimeMillis();
        for (int action:new int[]{MotionEvent.ACTION_DOWN,MotionEvent.ACTION_UP}) {
            MotionEvent event=MotionEvent.obtain(time,SystemClock.uptimeMillis(),action,
                xy[0]+editor.getWidth()/2f,xy[1]+editor.getHeight()/2f,0);
            event.setSource(InputDevice.SOURCE_TOUCHSCREEN);
            check(getUiAutomation().injectInputEvent(event,true),"editor touch");
            event.recycle();
        }
        await("IME",v->v==editor && v.getRootWindowInsets().isVisible(WindowInsets.Type.ime()));
        SystemClock.sleep(480);
        visible(send());
        visible(remove(2));
        shot("04-caption");
        expect("AB",message);
        loseReceipt=true;
        click(send());
        await("uncertain",v->v instanceof TextView t && t.getText().toString().contains("未确认"));
        remove(2);
        check(message.contentEquals(editor.getText()),"lost caption");
        shot("05-retained");
        check(attempts==2,"automatic retry");
        click(send());
        systemClick("确认发送");
        settled(2);
        check(attempts==3,"duplicate retry");
        shot("06-retried");
        pick(true,1);
        click(text("返回"));
        open("只读图片权限测试","独立任务");
        shot("07-isolation");
        check(!text("发送").isEnabled() && editor.length()==0 && attempts==3,"cross-card draft");
        check(find(activity.getWindow().getDecorView(),v->v.isEnabled() &&
            "从相册选择图片".equals(v.getContentDescription()))==null,"picker available on denied task");
        check(find(activity.getWindow().getDecorView(),v->"移除图片 1".equals(v.getContentDescription()))==null,"cross-card preview");
        click(text("返回"));
        open("色彩校对","请提供色卡样本");
        visible(remove(1));
        check(send().isEnabled() && attempts==3,"lost original draft or sent on task switch");
        shot("08-restored");
    }
}
