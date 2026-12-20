package app.mindflow.mobile;

import android.app.*;
import android.content.Intent;
import android.graphics.Bitmap;
import android.os.*;
import android.text.Spanned;
import android.text.style.RelativeSizeSpan;
import android.view.*;
import android.widget.*;
import java.io.*;
import java.net.*;
import java.util.*;
import java.util.function.Predicate;

public final class Parity extends Instrumentation {
    private Activity activity;
    private boolean old;

    @Override public void onCreate(Bundle b) {
        super.onCreate(b);
        old="old".equals(b.getString("phase"));
        start();
    }
    static void check(boolean ok,String reason) {
        if (!ok) throw new AssertionError(reason);
    }
    private View find(View view,Predicate<View> matches) {
        if (!view.isShown()) return null;
        if (matches.test(view)) return view;
        if (view instanceof ViewGroup g) for (int i=0;i<g.getChildCount();i++) {
            View child=find(g.getChildAt(i),matches);
            if (child!=null) return child;
        }
        return null;
    }
    private View await(String label,Predicate<View> matches) {
        View[] result={null};
        long end=SystemClock.elapsedRealtime()+10000;
        do {
            runOnMainSync(()->result[0]=find(activity.getWindow().getDecorView(),matches));
            if (result[0]!=null) return result[0];
            SystemClock.sleep(50);
        } while (SystemClock.elapsedRealtime()<end);
        throw new AssertionError("missing "+label+" "+Fixture.unexpected);
    }
    private View text(String s) {return await(s,v->v instanceof TextView t && s.contentEquals(t.getText()));}
    private void click(String s) {
        View button=text(s);
        runOnMainSync(button::performClick);
        waitForIdleSync();
    }
    private void shot(String name) throws Exception {
        waitForIdleSync();
        SystemClock.sleep(450);
        Bitmap bitmap=getUiAutomation().takeScreenshot();
        try (OutputStream out=getTargetContext().openFileOutput(name+".png",0)) {
            check(bitmap.compress(Bitmap.CompressFormat.PNG,100,out),"screenshot");
        } finally {bitmap.recycle();}
    }
    private void login() throws Exception {
        EditText user=(EditText)await("account",v->v instanceof EditText t && "账号".contentEquals(t.getHint()));
        EditText pass=(EditText)await("password",v->v instanceof EditText t && "密码".contentEquals(t.getHint()));
        runOnMainSync(()->{user.setText("fixture");pass.setText("spring-demo");});
        click("登录");
        text(Fixture.ROOT);
        check(Fixture.logins==1,"login count");
        shot("01-old");
    }
    private View board() {
        return await("map",v->String.valueOf(v.getContentDescription()).startsWith("任务导图"));
    }
    private float[] position(View map) throws Exception {
        waitForIdleSync();
        float[] a=new float[3];
        int i=0;
        for (String key:new String[]{"tx","ty","scale"}) {
            java.lang.reflect.Field f=map.getClass().getDeclaredField(key);
            f.setAccessible(true);
            a[i++]=f.getFloat(map);
        }
        return a;
    }
    private void tap(View view,float x,float y) {
        int[] point=new int[2];
        runOnMainSync(()->view.getLocationOnScreen(point));
        long time=SystemClock.uptimeMillis();
        for (int action:new int[]{MotionEvent.ACTION_DOWN,MotionEvent.ACTION_UP}) {
            MotionEvent event=MotionEvent.obtain(time,SystemClock.uptimeMillis(),action,
                point[0]+view.getWidth()*x,point[1]+view.getHeight()*y,0);
            sendPointerSync(event);
            event.recycle();
        }
    }
    // Pan and pinch around the root on the fixed Pixel 6 portrait fixture.
    private void move(View board) {
        runOnMainSync(()->{
            long now=SystemClock.uptimeMillis();
            float x=board.getWidth()*.25f,y=board.getHeight()*.57f;
            var fingers=new MotionEvent.PointerProperties[2];
            var pos=new MotionEvent.PointerCoords[2];
            for (int i=0;i<2;i++) {
                fingers[i]=new MotionEvent.PointerProperties();
                fingers[i].id=i;
                fingers[i].toolType=MotionEvent.TOOL_TYPE_FINGER;
                pos[i]=new MotionEvent.PointerCoords();
            }
            int second=1<<MotionEvent.ACTION_POINTER_INDEX_SHIFT;
            for (int action:new int[]{MotionEvent.ACTION_DOWN,MotionEvent.ACTION_POINTER_DOWN|second,
                    MotionEvent.ACTION_MOVE,MotionEvent.ACTION_POINTER_UP|second,MotionEvent.ACTION_UP}) {
                boolean moved=action!=MotionEvent.ACTION_DOWN && action!=(MotionEvent.ACTION_POINTER_DOWN|second);
                for (int i=0;i<2;i++) {
                    pos[i].x=x+(moved?0:-40)+(i==0?-1:1)*(moved?110:100);
                    pos[i].y=y+(moved?0:-54);
                }
                int count=action==MotionEvent.ACTION_DOWN || action==MotionEvent.ACTION_UP?1:2;
                MotionEvent event=MotionEvent.obtain(now,SystemClock.uptimeMillis(),action,count,fingers,pos,
                    0,0,1,1,0,0,InputDevice.SOURCE_TOUCHSCREEN,0);
                board.dispatchTouchEvent(event);
                event.recycle();
            }
        });
    }
    private void markdown(String expected) throws Exception {
        text("复制代码");
        check(expected.equals(Fixture.read),"wrong session "+Fixture.read);
        await("heading and list",v->v instanceof TextView t && t.getText() instanceof Spanned s
            && s.toString().contains("春日观测简报") && s.getSpans(0,s.length(),RelativeSizeSpan.class).length>0);
        await("bullets",v->v instanceof TextView t && t.getText().toString().contains("•  湖畔样地"));
        await("code",v->v instanceof TextView t && t.getText().toString().trim().equals("const bloom = 12;")
            && android.graphics.Typeface.MONOSPACE.equals(t.getTypeface()));
        View cell=text("7 株");
        text("花株数");text("5 株");
        check(cell.getParent().getParent().getParent() instanceof HorizontalScrollView,"table");
    }
    private void verify() throws Exception {
        View map=board();
        check(text("脑图").isSelected() && Fixture.logins==0 && Fixture.devices>0,"default map and restored grant");
        shot("02-default");
        click("列表");
        text(Fixture.ROOT);
        check(text("列表").isSelected() && !map.isShown(),"list toggle");
        shot("03-list");
        tap(text("样地选择"),.5f,.5f);
        markdown("s1");
        click("返回");
        check(text("列表").isSelected(),"list retained");
        click("脑图");
        click("适配全图");
        shot("03-fit");
        click("回到根节点");
        map=board();
        float[] initial=position(map);
        move(map);
        float[] moved=position(map);
        check(initial[2]<moved[2] && initial[0]!=moved[0],"zoom and pan");
        shot("04-before");
        tap(map,.25f,.57f);
        markdown("s0");
        shot("05-markdown");
        sendKeyDownUpSync(KeyEvent.KEYCODE_BACK);
        View restored=board();
        shot("06-after");
        check(Arrays.equals(moved,position(restored)),"lost viewport");
        click("检查更新");
        long end=SystemClock.elapsedRealtime()+6000;
        boolean shown=false;
        while (SystemClock.elapsedRealtime()<end) {
            var root=getUiAutomation().getRootInActiveWindow();
            if (root!=null && !root.findAccessibilityNodeInfosByText("下载更新").isEmpty()
                && !root.findAccessibilityNodeInfosByText("MindFlow 2.0.0").isEmpty()) {shown=true;break;}
            SystemClock.sleep(100);
        }
        check(Fixture.updates==1 && shown,"mock update offer");
        shot("07-update");
        sendKeyDownUpSync(KeyEvent.KEYCODE_BACK);
        check(Fixture.logins==0,"unexpected relogin");
    }
    @Override public void onStart() {
        Bundle result=new Bundle();
        try {
            check("app.mindflow.parity".equals(getTargetContext().getPackageName()),"test APK only");
            URL.setURLStreamHandlerFactory(p->!"https".equals(p)?null:new URLStreamHandler(){
                protected URLConnection openConnection(URL url) {return new Fixture(url);}
            });
            activity=startActivitySync(new Intent(getTargetContext(),MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
            if (old) login(); else verify();
            check(Fixture.unexpected.isEmpty(),Fixture.unexpected);
            result.putString("result","passed logins="+Fixture.logins+" updates="+Fixture.updates+" read="+Fixture.read);
            finish(-1,result);
        } catch(Throwable failure) {
            try {shot("failure");} catch(Throwable ignored) {}
            result.putString("failure",android.util.Log.getStackTraceString(failure));
            finish(0,result);
        }
    }
}
