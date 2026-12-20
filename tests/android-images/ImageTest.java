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
            result.putString("result","passed "+mode+" attempts="+attempts+" accepted="+accepted);
            finish(-1,result);
        } catch (Throwable problem) {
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
        text(history);
        editor=(EditText)await("composer",v->v instanceof EditText && v.isEnabled());
    }

    private void login() {
        EditText user=(EditText)await("login",v->v instanceof EditText t && "账号".contentEquals(t.getHint()));
        EditText pass=(EditText)await("password",v->v instanceof EditText t && "密码".contentEquals(t.getHint()));
        runOnMainSync(()->{user.setText("fixture");pass.setText("offline");});
        click(text("登录"));
        click(text("列表"));
        open("色彩校对","请提供色卡样本");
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
        check(find(activity.getWindow().getDecorView(),v->"预览图片 1".equals(v.getContentDescription()))==null,
            "stale thumbnail after receipt");
    }

    private void verify() throws Exception {
        login();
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
            expect("A","请查看图片");
            click(send());
            if (mode.equals("handoff")) {
                check(attempts==0,"unconfirmed handoff");
                shot("03-confirm");
                systemClick("接手并发送");
            }
            settled(1);
            if (queue()) text("待发 1");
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
