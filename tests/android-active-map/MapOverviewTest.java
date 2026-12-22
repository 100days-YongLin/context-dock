package app.mindflow.mobile;

import android.app.*;
import android.content.Intent;
import android.graphics.*;
import android.os.*;
import android.view.*;
import android.widget.*;
import java.net.*;
import java.util.function.Predicate;
import static app.mindflow.mobile.OverviewRelay.*;
import static app.mindflow.mobile.MindMapLayout.*;

public final class MapOverviewTest extends Instrumentation {
    private Activity activity;
    private View root;
    private MindMapView map;
    private View board;

    @Override public void onCreate(Bundle args) { super.onCreate(args); start(); }

    @Override public void onStart() {
        Bundle result=new Bundle();
        try {
            require(getTargetContext().getPackageName().equals("app.mindflow.activemapfixture"),"fixture only");
            URL.setURLStreamHandlerFactory(p->!"https".equals(p)?null:new URLStreamHandler(){
                protected URLConnection openConnection(URL url){return new OverviewRelay(url);}
            });
            getUiAutomation();
            activity=startActivitySync(new Intent(getTargetContext(),MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
            root=activity.getWindow().getDecorView();
            verify(result);
            require(failure==null,"unexpected request");
            result.putString("result","passed");
        } catch(Throwable t) {
            try { shot("failure"); } catch(Throwable ignored) {}
            result.putString("failure",android.util.Log.getStackTraceString(failure==null?t:failure));
        }
        result.putString("requests","pages="+visited+" snapshots="+snapshots+" reads="+reads);
        finish(result.containsKey("result")?-1:0,result);
    }

    private View find(View v,Predicate<View> match){
        if(!v.isShown() || !v.isLaidOut() || v.getWidth()==0 || v.getHeight()==0) return null;
        if(match.test(v)) return v;
        if(v instanceof ViewGroup g) for(int i=0;i<g.getChildCount();i++){
            View item=find(g.getChildAt(i),match);
            if(item!=null) return item;
        }
        return null;
    }

    private View await(String label,Predicate<View> match){
        View[] item={null};
        for(int i=0;i<140 && failure==null;i++){
            runOnMainSync(()->item[0]=find(root,match));
            if(item[0]!=null) return item[0];
            SystemClock.sleep(50);
        }
        throw new AssertionError(label);
    }
    private View text(String label){
        return await(label,v->v instanceof TextView t && label.contentEquals(t.getText()));
    }
    private View desc(String label){
        return await(label,v->v.getContentDescription()!=null && v.getContentDescription().toString().startsWith(label));
    }
    private void shot(String name) throws Exception {
        waitForIdleSync();
        SystemClock.sleep(240);
        Bitmap b=getUiAutomation().takeScreenshot();
        try(var out=getTargetContext().openFileOutput(name+".png",0)){
            require(b.compress(Bitmap.CompressFormat.PNG,100,out),"screenshot");
        }finally{b.recycle();}
    }
    private void touch(long start,int action,float x,float y){
        MotionEvent e=MotionEvent.obtain(start,SystemClock.uptimeMillis(),action,x,y,0);
        e.setSource(InputDevice.SOURCE_TOUCHSCREEN);
        try{sendPointerSync(e);}finally{e.recycle();}
    }
    private void gesture(float x,float y,float dy){
        long start=SystemClock.uptimeMillis();
        touch(start,0,x,y);
        if(dy!=0) for(int i=1;i<=8;i++) touch(start,2,x,y+dy*i/8);
        touch(start,1,x,y+dy);
        waitForIdleSync();
    }
    private void tap(View v){
        Rect bounds=new Rect();
        require(v.getGlobalVisibleRect(bounds),"offscreen control");
        gesture(bounds.centerX(),bounds.centerY(),0);
    }
    private Card card(String page,String id){
        for(Card c:map.layoutSnapshot().cards.values())
            if(("sid-"+page+"-"+id).equals(c.node.optString("orcaSessionId"))) return c;
        throw new AssertionError("missing "+page+"/"+id);
    }
    // Read the current viewport only. All changes and navigation use touch events.
    private float value(String key) throws Exception {
        var field=board.getClass().getDeclaredField(key);
        field.setAccessible(true);
        return field.getFloat(board);
    }
    private PointF center(Card c) throws Exception {
        int[] xy=new int[2];
        board.getLocationOnScreen(xy);
        return new PointF(xy[0]+value("tx")+(c.x+WIDTH/2f)*value("scale"),
            xy[1]+value("ty")+(c.y+HEIGHT/2f)*value("scale"));
    }
    private void graph(int count){
        map=(MindMapView)await("overview map "+count,v->v instanceof MindMapView m &&
            m.getWidth()>0 && m.layoutSnapshot().cards.size()==count);
        board=desc("活跃总览脑图");
        waitForIdleSync();
        Card a=card("A","shared"),b=card("B","shared");
        require(a!=b && a.title.equals(b.title) && a.title.equals("核对清单"),"same-name tasks");
        require(a.parent==card("A","root") && b.parent==card("B","root"),"crossed tree edges");
        require(b.pending && !b.executing && card("B","pack").executing,"waiting and running");
    }
    private float shift(PointF expected) throws Exception {
        PointF p=center(card("B","shared"));
        float d=(float)Math.hypot(p.x-expected.x,p.y-expected.y);
        require(d<=2,"position shifted "+d+"px");
        return d;
    }
    // Sample only the long horizontal edges of the card, excluding text,
    // the clock, the orbit icon and connectors from adjacent tasks.
    private int changed(Bitmap a,Bitmap b,Card c) throws Exception {
        PointF p=center(c);
        float scale=value("scale");
        int dx=Math.round((WIDTH/2f-10)*scale),dy=Math.round(HEIGHT/2f*scale);
        int n=0;
        for(int sign:new int[]{-1,1}) for(int x=Math.round(p.x)-dx;x<=Math.round(p.x)+dx;x++){
            int edge=Math.round(p.y)+sign*dy;
            for(int y=edge-3;y<=edge+3;y++){
                int first=a.getPixel(x,y),second=b.getPixel(x,y);
                if(Math.abs(Color.blue(first)-Color.blue(second))>10) n++;
            }
        }
        return n;
    }
    private void lights(Bundle result,boolean refreshed) throws Exception {
        Bitmap a=getUiAutomation().takeScreenshot();
        SystemClock.sleep(440);
        Bitmap b=getUiAutomation().takeScreenshot();
        try {
            int shared=changed(a,b,card("A","shared"));
            int running=changed(a,b,card("B","pack"));
            int waiting=changed(a,b,card("B","shared"));
            result.putString(refreshed?"after":"before","A="+shared+" B="+waiting+" pack="+running);
            require(running>20 && waiting==0 && (refreshed?shared==0:shared>20),"running light pixels");
        } finally { a.recycle(); b.recycle(); }
    }
    private void verify(Bundle result) throws Exception {
        EditText user=(EditText)await("username",v->v instanceof EditText e && "账号".contentEquals(e.getHint()));
        EditText pass=(EditText)await("password",v->v instanceof EditText e && "密码".contentEquals(e.getHint()));
        runOnMainSync(()->{ user.setText("fixture"); pass.setText("isolated"); });
        runOnMainSync(text("登录")::performClick);
        tap(desc("活跃总览，2 个活跃任务树"));
        shot("entry");
        graph(5);
        require(card("A","shared").executing,"A running");
        lights(result,false);
        tap(text("列表"));
        ListView list=(ListView)await("list",v->v instanceof ListView l && l.getCount()==5);
        java.util.List<String> twins=new java.util.ArrayList<>();
        for(int i=0;i<list.getChildCount();i++){
            View row=list.getChildAt(i);
            if(find(row,v->v instanceof TextView t && "核对清单".contentEquals(t.getText()))!=null)
                twins.add(((ActiveTasks.Task)row.getTag()).session);
        }
        require(twins.toString().equals("[sid-A-shared, sid-B-shared]"),"both list rows");
        shot("list");
        tap(text("脑图"));
        graph(5);
        require(visited.toString().equals("[A]") && reads.get()==0,"unexpected prefetch");
        PointF before=center(card("B","shared"));
        gesture(before.x,before.y,-110);
        PointF anchor=center(card("B","shared"));
        require(before.y-anchor.y>50,"pan");
        shot("panned");
        gesture(anchor.x,anchor.y,0);
        text("交付组专属正文");
        require(visited.toString().equals("[A, B]") && reads.get()>0,"B chat");
        shot("chat");
        tap(desc("返回"));
        graph(5);
        result.putFloat("returnShift",shift(anchor));
        shot("back");
        version="shifted";
        tap(desc("刷新"));
        graph(6);
        require(!card("A","shared").executing && card("A","new").executing,"running transition");
        result.putFloat("refreshShift",shift(anchor));
        shot("refreshed");
        lights(result,true);
        tap(text("列表"));
        View row=await("B list row",v->v.getTag() instanceof ActiveTasks.Task task &&
            "sid-B-shared".equals(task.session));
        int beforeReads=reads.get();
        tap(row);
        text("交付组专属正文");
        await("list chat verified",v->reads.get()>beforeReads);
        tap(desc("返回"));
        await("return to list",v->v instanceof ListView l && l.getCount()==6);
        tap(text("脑图"));
        graph(6);
        result.putFloat("modeShift",shift(anchor));
    }
}
