package app.mindflow.mobile;

import android.app.*;
import android.content.Intent;
import android.graphics.*;
import android.os.*;
import android.view.*;
import android.widget.*;
import java.lang.reflect.Field;
import java.net.*;
import java.util.function.Predicate;
import static app.mindflow.mobile.TabsRelay.*;

/** Exercise the actual application with a read-only fake account. Each phase starts a new process. */
public final class ThemeTest extends Instrumentation {
    private static final String DARK="切换到深色模式", LIGHT="切换到浅色模式", DRAFT="待核对的访谈提纲";
    private String phase;
    private Activity activity;
    private final StringBuilder observations=new StringBuilder();

    @Override public void onCreate(Bundle args) {
        super.onCreate(args);
        phase=args.getString("phase");
        start();
    }

    @Override public void onStart() {
        Bundle result=new Bundle();
        try {
            require("app.mindflow.themefixture".equals(getTargetContext().getPackageName()),"test APK only");
            mode="theme";
            URL.setURLStreamHandlerFactory(p->!"https".equals(p)?null:new URLStreamHandler(){
                protected URLConnection openConnection(URL url) { return new TabsRelay(url); }
            });
            getUiAutomation();
            activity=startActivitySync(new Intent(getTargetContext(),MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
            View start=await("login or map",v->v instanceof MindMapView ||
                (v instanceof EditText e && "账号".contentEquals(e.getHint())));
            if (start instanceof EditText user) {
                EditText pass=(EditText)await("password",v->v instanceof EditText e && "密码".contentEquals(e.getHint()));
                View login=await("login",v->v instanceof Button b && "登录".contentEquals(b.getText()));
                runOnMainSync(()->{ user.setText("fixture"); pass.setText("isolated"); login.performClick(); });
            }
            verify();
            require(failure==null && visited.equals(java.util.List.of("A2")),"unexpected request or canvas");
            result.putString("result","passed "+phase+" pid="+android.os.Process.myPid()+" reads="+reads+observations);
            finish(-1,result);
        } catch (Throwable t) {
            try { capture("failure",null); } catch (Throwable ignored) {}
            result.putString("failure",android.util.Log.getStackTraceString(failure==null?t:failure));
            finish(0,result);
        }
    }

    private View find(View root,Predicate<View> test) {
        if (!root.isShown()) return null;
        if (test.test(root)) return root;
        if (root instanceof ViewGroup g) for (int i=0;i<g.getChildCount();i++) {
            View hit=find(g.getChildAt(i),test);
            if (hit!=null) return hit;
        }
        return null;
    }

    private View await(String name,Predicate<View> test) {
        View[] found={null};
        for (int i=0;i<200 && failure==null;i++) {
            runOnMainSync(()->found[0]=find(activity.getWindow().getDecorView(),test));
            if (found[0]!=null) return found[0];
            SystemClock.sleep(50);
        }
        throw new AssertionError("missing "+name);
    }

    private View action(String label) {
        return await(label,v->label.equals(v.getContentDescription()) && v.isEnabled() && v.getWidth()>0);
    }

    private static Rect bounds(View v) {
        Rect r=new Rect();
        require(v.getGlobalVisibleRect(r) && r.width()==v.getWidth() && r.height()==v.getHeight(),"clipped control");
        return r;
    }

    private void press(View v,boolean hold) {
        Rect r=bounds(v);
        long time=SystemClock.uptimeMillis();
        for (int type:new int[]{MotionEvent.ACTION_DOWN,MotionEvent.ACTION_UP}) {
            if (hold && type==MotionEvent.ACTION_UP) SystemClock.sleep(ViewConfiguration.getLongPressTimeout()+200);
            MotionEvent e=MotionEvent.obtain(time,SystemClock.uptimeMillis(),type,r.centerX(),r.centerY(),0);
            e.setSource(InputDevice.SOURCE_TOUCHSCREEN);
            sendPointerSync(e);
            e.recycle();
        }
        waitForIdleSync();
    }

    private void capture(String name,Boolean dark) throws Exception {
        waitForIdleSync();
        SystemClock.sleep(350);
        Bitmap b=getUiAutomation().takeScreenshot();
        try (var out=getTargetContext().openFileOutput(phase+"-"+name+".png",0)) {
            require(b.compress(Bitmap.CompressFormat.PNG,100,out),"PNG");
            if (dark!=null) {
                Rect area=bounds(board());
                long sum=0,count=0;
                for(int y=area.top;y<area.bottom;y+=13) for(int x=area.left;x<area.right;x+=13) {
                    sum+=Color.green(b.getPixel(x,y));
                    count++;
                }
                observations.append(" ").append(name).append("=").append(sum/count);
                require(dark?sum/count<90:sum/count>165,"rendered background disagrees with label");
            }
        } finally { b.recycle(); }
    }

    private View board() {
        return await("map",v->v.getParent() instanceof LinearLayout &&
            String.valueOf(v.getContentDescription()).startsWith("任务导图"));
    }

    private float[] viewport() throws Exception {
        View b=board();
        float[] state=new float[3];
        int i=0;
        for (String name:new String[]{"tx","ty","scale"}) {
            Field f=b.getClass().getDeclaredField(name);
            f.setAccessible(true);
            state[i++]=f.getFloat(b);
        }
        return state;
    }

    private void same(float[] before) throws Exception {
        float[] after=viewport();
        for(int i=0;i<3;i++) require(Math.abs(before[i]-after[i])<(i==2?.001f:1f),"viewport reset "+i);
    }

    private View check(boolean dark,String name) throws Exception {
        View theme=action(dark?LIGHT:DARK), fit=action("适配全图"), root=action("回到根节点");
        runOnMainSync(()->{
            ViewGroup bar=(ViewGroup)fit.getParent();
            int index=bar.indexOfChild(fit);
            require(index>0 && bar.getChildAt(index-1)==theme && bar.getChildAt(index+1)==root,"button order");
            Rect a=bounds(theme), b=bounds(fit), c=bounds(root);
            require(a.right<=b.left && b.right<=c.left && a.centerY()==b.centerY() &&
                theme.isClickable() && theme.isLongClickable(),"overlap or inactive theme control");
            TextView info=(TextView)bar.getChildAt(0);
            require(bounds(info).right<=a.left && info.getText().toString().contains("5 个任务"),"summary");
        });
        capture(name,dark);
        return theme;
    }

    private void draft(boolean create) {
        View b=board();
        runOnMainSync(b::performClick);
        await("verified chat",v->v instanceof TextView t && "正文 A2".contentEquals(t.getText()));
        EditText e=(EditText)await("composer",v->v instanceof EditText && v.isEnabled());
        runOnMainSync(()->{
            if (create) e.setText(DRAFT);
            require(DRAFT.contentEquals(e.getText()),"draft lost");
        });
        press(action("返回"),false);
        action("适配全图");
    }

    private void systemNight(boolean dark) throws Exception {
        String command="cmd uimode night "+(dark?"yes":"no");
        try (var input=new ParcelFileDescriptor.AutoCloseInputStream(getUiAutomation().executeShellCommand(command))) {
            while (input.read()!=-1) {}
        }
        int expected=dark?android.content.res.Configuration.UI_MODE_NIGHT_YES:
            android.content.res.Configuration.UI_MODE_NIGHT_NO;
        await("system uiMode",v->(activity.getResources().getConfiguration().uiMode &
            android.content.res.Configuration.UI_MODE_NIGHT_MASK)==expected);
    }

    private void verify() throws Exception {
        switch (phase) {
            case "toggle" -> {
                action(DARK);
                draft(true);
                float originalZoom=viewport()[2];
                press(action("适配全图"),false);
                View b=board();
                float[] initial=viewport();
                require(Math.abs(initial[2]-originalZoom)>.001f,"non-default zoom required");
                Rect r=bounds(b);
                long t=SystemClock.uptimeMillis();
                for(int i=0;i<=6;i++) {
                    MotionEvent e=MotionEvent.obtain(t,SystemClock.uptimeMillis(),i==0?0:i==6?1:2,
                        r.centerX(),r.centerY()-Math.min(i,5)*18,0);
                    e.setSource(InputDevice.SOURCE_TOUCHSCREEN);
                    sendPointerSync(e);
                    e.recycle();
                    SystemClock.sleep(30);
                }
                float[] original=viewport();
                require(Math.abs(initial[1]-original[1])>30,"pan did not move");
                press(check(false,"light"),false);
                check(true,"dark");
                same(original);
                draft(false);
                same(original);
            }
            case "dark" -> { press(check(true,"restored"),false); check(false,"light"); }
            case "light" -> { press(check(false,"restored"),true); check(true,"system"); }
            case "follow" -> {
                check(false,"system");
                systemNight(true);
                check(true,"changed");
                systemNight(false);
                check(false,"reverted");
            }
            case "narrow" -> {
                require(activity.getResources().getConfiguration().screenWidthDp<=320,"expected narrow screen");
                press(check(true,"dark"),false);
                check(false,"light");
                float[] start=viewport();
                press(action("适配全图"),false);
                require(Math.abs(start[2]-viewport()[2])>.001f,"fit did not change zoom");
                press(action("回到根节点"),false);
                same(start);
                draft(true);
            }
            default -> throw new AssertionError("unknown phase");
        }
    }
}
