package app.mindflow.mobile;

import android.app.Activity;
import android.app.Instrumentation;
import android.content.Intent;
import android.content.res.Configuration;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.os.Bundle;
import android.os.SystemClock;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewGroup;
import android.widget.TextView;
import android.widget.FrameLayout;
import java.util.concurrent.FutureTask;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import org.json.JSONArray;
import org.json.JSONObject;
import java.io.FileOutputStream;
import java.util.ArrayList;
import java.util.List;
import static app.mindflow.mobile.MindMapLayout.*;

/** Device-only fixture. No app storage, accounts or network permissions. */
public final class MindMapTest extends Instrumentation {
    public static final class Host extends Activity {
        @Override public void onCreate(Bundle state) { super.onCreate(state); }
    }

    private static void check(boolean condition,String message) {
        if (!condition) throw new AssertionError(message);
    }

    private static JSONObject task(String id,String parent,String title,String state) throws Exception {
        return new JSONObject().put("id",id).put("title",title).put("parentId",parent).put("liveState",state);
    }

    private static JSONObject sample() throws Exception {
        return new JSONObject().put("id","demo").put("nodes",new JSONArray()
            .put(task("a","","春季产品发布计划","done").put("agent","codex").put("runtime","direct")
                .put("host","设计工作站").put("model","Codex · 测试模型"))
            .put(task("b","a","访谈记录与需求整理","done"))
            .put(task("c","a","确认首页布局与配色","waiting").put("hasPendingQuestion",true))
            .put(task("d","a","撰写发布说明","working").put("runtime","direct")
                .put("host","编辑工作站").put("queueCount",2))
            .put(task("e","a","检查素材包","failed"))
            .put(task("f","c","生成窄屏预览图","idle").put("extraParentIds",new JSONArray("[\"b\",\"b\",\"c\",\"f\"]"))));
    }

    private static void layout() throws Exception {
        MindMapLayout graph=new MindMapLayout(sample());
        check(graph.questions==1 && graph.cards.get("f").extra.size()==1,"extra parents");
        check(graph.cards.get("a").activeBelow && !graph.cards.get("b").activeBelow,"active branch");
        check(graph.hit(1,graph.roots.get(0).y+1)==graph.roots.get(0),"hit");
        JSONArray rows=new JSONArray().put(task("x","y","","offline").put("hasPendingQuestion",true))
            .put(task("y","x","","working")).put(task("z","missing","","idle"))
            .put(task("self","self","","idle")).put(task("x","","","done")).put(JSONObject.NULL);
        graph=new MindMapLayout(new JSONObject().put("nodes",rows));
        check(graph.cards.size()==4 && graph.roots.size()==3 && graph.questions==0,"cycle and orphans");
        check(graph.cards.get("x").extra.contains(graph.cards.get("y")),"back edge");
        rows.getJSONObject(0).put("offset",new JSONObject().put("x",-316).put("y",-158));
        graph=new MindMapLayout(new JSONObject().put("nodes",rows));
        check(graph.left==-WIDTH && graph.top==-WIDTH/2f &&
            graph.hit(-WIDTH/2f,-WIDTH/2f+HEIGHT/2f)==graph.cards.get("x"),"offset");
        rows=new JSONArray();
        for (int i=12000;i>=0;i--) rows.put(task("k"+i,"k"+(i-1),"deep",i==12000?"working":"done"));
        graph=new MindMapLayout(new JSONObject().put("nodes",rows));
        check(graph.roots.size()==1 && graph.width==12000*DX+WIDTH && graph.roots.get(0).activeBelow,"deep");
    }

    private static void touch(View v,int action,float... points) {
        int n=points.length/2;
        MotionEvent.PointerProperties[] ids=new MotionEvent.PointerProperties[n];
        MotionEvent.PointerCoords[] coords=new MotionEvent.PointerCoords[n];
        for (int i=0;i<n;i++) {
            ids[i]=new MotionEvent.PointerProperties();
            ids[i].id=i;
            coords[i]=new MotionEvent.PointerCoords();
            coords[i].x=points[i*2]; coords[i].y=points[i*2+1];
        }
        long now=SystemClock.uptimeMillis();
        MotionEvent e=MotionEvent.obtain(now,now,action,n,ids,coords,0,0,1,1,0,0,0,0);
        try { v.dispatchTouchEvent(e); } finally { e.recycle(); }
    }

    private static void tap(View v,float x,float y) {
        touch(v,0,x,y);
        touch(v,1,x,y);
    }

    private void render(Host host,boolean dark,int width) throws Exception {
        float dp=host.getResources().getDisplayMetrics().density;
        List<JSONObject> opened=new ArrayList<>();
        JSONObject data=sample();
        int w=Math.round(width*dp),h=Math.round(620*dp);
        FutureTask<MindMapView> attach=new FutureTask<>(()->{
            Configuration config=new Configuration(host.getResources().getConfiguration());
            config.uiMode=(config.uiMode & ~Configuration.UI_MODE_NIGHT_MASK) |
                (dark?Configuration.UI_MODE_NIGHT_YES:Configuration.UI_MODE_NIGHT_NO);
            host.getResources().updateConfiguration(config,host.getResources().getDisplayMetrics());
            MindMapView map=new MindMapView(host,opened::add);
            map.submit(data);
            host.setContentView(map,new FrameLayout.LayoutParams(w,h));
            return map;
        });
        runOnMainSync(attach);
        MindMapView map=attach.get();
        // Let the window remeasure the summary after the board learns its width.
        CountDownLatch frame=new CountDownLatch(1);
        runOnMainSync(()->map.postOnAnimation(()->map.postOnAnimation(()->map.postOnAnimation(frame::countDown))));
        check(frame.await(5,TimeUnit.SECONDS),"map frame timeout");
        waitForIdleSync();
        FutureTask<Void> verify=new FutureTask<>(()->{
            check(map.getWidth()==w && map.getHeight()==h,"map viewport");
            exercise(map,opened,data,dark,dp,w);
            return null;
        });
        runOnMainSync(verify);
        verify.get();
    }

    private void exercise(MindMapView map,List<JSONObject> opened,JSONObject data,boolean dark,float dp,int w) throws Exception {
        ViewGroup column=(ViewGroup)map.getChildAt(0);
        View board=column.getChildAt(0);
        ViewGroup bar=(ViewGroup)column.getChildAt(1);
        TextView summary=(TextView)bar.getChildAt(0);
        check("6 个任务\n1 待答\n查看末列 →".contentEquals(summary.getText()) && summary.isClickable(),
            "map summary: "+summary.getText());
        screenshot(map,dark?"dark":"light");
        for (int i=0;i<bar.getChildCount();i++) {
            TextView item=(TextView)bar.getChildAt(i);
            check(item.getWidth()>0 && item.getRight()<=w && item.getLeft()>=(i==0?0:bar.getChildAt(i-1).getRight()),
                "toolbar fits");
            check(item.getLayout().getHeight()<=item.getHeight()-item.getCompoundPaddingTop()-item.getCompoundPaddingBottom(),
                "clipped toolbar: "+item.getText());
            for (int line=0;line<item.getLineCount();line++)
                check(item.getLayout().getEllipsisCount(line)==0,"truncated toolbar: "+item.getText());
        }
        MindMapLayout graph=map.layoutSnapshot();
        check(graph.initialSpan(320-14)==DX+WIDTH && graph.initialSpan(2*DX+WIDTH)==2*DX+WIDTH,
            "root and child on narrow screens, third column when it fits");
        check("测试模型".equals(WorkspaceCardStyle.model(graph.cards.get("a"))),"model label");
        check("待发 2".equals(WorkspaceWidgets.queueLabel(graph.cards.get("d").node)),"queue label");
        float x=90*dp,y=board.getHeight()/2f;
        tap(board,x,y);
        check(opened.size()==1 && opened.get(0)==data.getJSONArray("nodes").get(0),"initial root");
        touch(board,0,x-20*dp,y);
        touch(board,5|256,x-20*dp,y,x+20*dp,y);
        touch(board,2,x-40*dp,y,x+40*dp,y);
        touch(board,6|256,x-40*dp,y,x+40*dp,y);
        touch(board,1,x-40*dp,y);
        check(opened.size()==1,"pinch suppression");
        screenshot(map,dark?"zoom-dark":"zoom-light");
        tap(board,x+98*dp,y);
        check(opened.size()==2 && opened.get(1)==opened.get(0),"zoom around focus");
        touch(board,0,x,y);
        touch(board,2,x,y+180*dp);
        touch(board,1,x,y+180*dp);
        JSONObject fresh=sample();
        map.submit(fresh);
        tap(board,x,y);
        check(opened.size()==2,"pan retained");
        tap(board,x,y+180*dp);
        check(opened.size()==3 && opened.get(2)==fresh.getJSONArray("nodes").get(0),"latest node");
        bar.getChildAt(1).performClick();
        screenshot(map,dark?"fit-dark":"fit-light");
        Card target=graph.cards.get("c");
        float scale=Math.min((w-32*dp)/graph.width,(board.getHeight()-32*dp)/graph.height);
        tap(board,w/2f+(target.x+WIDTH/2f-graph.left-graph.width/2)*scale,
            y+(target.y+HEIGHT/2f-graph.top-graph.height/2)*scale);
        check(opened.size()==4 && opened.get(3).optString("id").equals("c"),"fit");
        bar.getChildAt(2).performClick();
        tap(board,x,y);
        check(opened.size()==5 && opened.get(4).optString("id").equals("a"),"home");
        touch(board,0,x,y);
        JSONObject replaced=sample();
        replaced.getJSONArray("nodes").getJSONObject(0).put("orcaSessionId","replacement");
        map.submit(replaced);
        touch(board,1,x,y);
        check(opened.size()==5,"session replaced during tap");
        touch(board,0,x,y);
        map.submit(sample().put("id","another"));
        touch(board,1,x,y);
        check(opened.size()==5,"stale tap");
        check(summary.performClick(),"last column action");
        screenshot(map,dark?"last-dark":"last-light");
        tap(board,w-60*dp,y);
        check(opened.size()==6 && opened.get(5).optString("id").equals("f"),"last column target");
        map.clear();
        tap(board,x,y);
        check(opened.size()==6 && !bar.getChildAt(1).isEnabled() && !summary.isClickable(),"clear");
    }

    private void screenshot(View view,String name) throws Exception {
        Bitmap bitmap=Bitmap.createBitmap(view.getWidth(),view.getHeight(),Bitmap.Config.ARGB_8888);
        view.draw(new Canvas(bitmap));
        try (FileOutputStream stream=getTargetContext().openFileOutput(name+".png",0)) {
            bitmap.compress(Bitmap.CompressFormat.PNG,100,stream);
        } finally { bitmap.recycle(); }
    }

    @Override public void onCreate(Bundle args) { super.onCreate(args); start(); }
    @Override public void onStart() {
        Bundle result=new Bundle();
        try {
            layout();
            Host host=(Host)startActivitySync(new Intent(getTargetContext(),Host.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
            try { render(host,false,392); render(host,true,320); }
            finally { runOnMainSync(host::finish); }
        } catch (Throwable t) { result.putString("failure",android.util.Log.getStackTraceString(t)); }
        finish(result.isEmpty()?Activity.RESULT_OK:Activity.RESULT_CANCELED,result);
    }
}
