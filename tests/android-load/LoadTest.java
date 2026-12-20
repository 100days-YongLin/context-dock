package app.mindflow.mobile;

import android.app.Activity;
import android.app.Instrumentation;
import android.content.Intent;
import android.os.Bundle;
import android.os.SystemClock;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewGroup;
import android.widget.EditText;
import android.widget.ListView;
import android.widget.TextView;
import java.io.*;
import java.net.*;
import java.security.cert.Certificate;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import javax.net.ssl.HttpsURLConnection;
import org.json.*;

import static java.nio.charset.StandardCharsets.UTF_8;

/** Standalone, no network permission. Run seed once, then start a fresh process per sample. */
public final class LoadTest extends Instrumentation {
    private String mode;
    private long createUs;
    private static final AtomicInteger snapshots=new AtomicInteger(), chats=new AtomicInteger();
    private static volatile boolean mismatch;
    private static volatile String request="none";
    private static byte[] snapshot, history;
    private static int task;

    private static void require(boolean value,String message) {
        if (!value) throw new AssertionError(message);
    }

    private static byte[] output(JSONObject data) throws Exception {
        return new JSONObject().put("ok",true).put("output",data).toString().getBytes(UTF_8);
    }

    private void fixtures() throws Exception {
        task="scroll".equals(mode)?45:0;
        String padding=new String(new char[2048]).replace('\0','文');
        JSONArray nodes=new JSONArray(), entries=new JSONArray();
        int count="map".equals(mode)?1:300;
        for (int i=0;i<count;i++) nodes.put(new JSONObject().put("id","n"+i).put("title","Task"+i)
            .put("runtime","orca").put("orcaSessionId","s"+i).put("lastAssistantMessage",padding.substring(0,256)));
        for (int i=0;i<100;i++) entries.put(new JSONObject().put("ordinal",i).put("role","assistant")
            .put("text",i==99?"HistoryReady":padding));
        JSONObject chat=new JSONObject().put("orcaSessionId","s"+task).put("entries",entries);
        if ("pending".equals(mode)) {
            nodes.getJSONObject(task).put("hasPendingQuestion",true);
            JSONObject option=new JSONObject().put("label","FixtureChoice");
            JSONObject question=new JSONObject().put("title","FixtureQuestion")
                .put("options",new JSONArray().put(option));
            chat.put("pendingQuestion",new JSONObject().put("id","pending").put("ordinal",7)
                .put("questions",new JSONArray().put(question)));
        }
        if ("draft".equals(mode)) {
            chat.put("files",new JSONArray().put(new JSONObject().put("id","file1").put("name","fixture.txt").put("size",512)));
        }
        JSONObject page=new JSONObject().put("id","A").put("title","Canvas").put("nodes",nodes);
        snapshot=output(new JSONObject().put("pages",new JSONArray().put(page)).put("activePageId","A")
            .put("connectionId",new String(new char[64]).replace('\0','a')));
        history=output(chat);
    }

    private static final class Fake extends HttpsURLConnection {
        private final ByteArrayOutputStream body=new ByteArrayOutputStream();
        private byte[] response;
        Fake(URL url) { super(url); }
        public void connect() {}
        public void disconnect() {}
        public boolean usingProxy() { return false; }
        public Certificate[] getLocalCertificates() { return null; }
        public Certificate[] getServerCertificates() { return null; }
        public String getCipherSuite() { return "fixture"; }
        public OutputStream getOutputStream() { return body; }
        public String getContentType() { return "application/json"; }
        public long getContentLengthLong() { return -1; }
        public InputStream getInputStream() { return new ByteArrayInputStream(response); }
        public int getResponseCode() throws IOException {
            SystemClock.sleep(180);
            try {
                String path=url.getPath();
                request=path;
                if (path.endsWith("/login")) response=new JSONObject().put("ok",true).put("username","fixture")
                    .put("token","fixture").put("expiresAt",System.currentTimeMillis()+3600000).toString().getBytes(UTF_8);
                else if (path.endsWith("/devices")) response=("{\"ok\":true,\"devices\":[{\"id\":\"mac\","
                    +"\"name\":\"Mac\",\"label\":\"Demo\"}]}").getBytes(UTF_8);
                else {
                    JSONObject op=new JSONObject(body.toString("UTF-8")).getJSONObject("body");
                    if ("mindflow.getSnapshot".equals(op.getString("name"))) {
                        snapshots.incrementAndGet();
                        response=snapshot;
                    } else {
                        require("mindflow.readChat".equals(op.getString("name")),"unexpected action");
                        JSONObject input=op.getJSONObject("input");
                        require("A".equals(input.getString("pageId")) && ("n"+task).equals(input.getString("nodeId"))
                            && ("s"+task).equals(input.getString("expectedSessionId")),"unbound read");
                        chats.incrementAndGet();
                        response=mismatch?output(new JSONObject().put("orcaSessionId","wrong")):history;
                        mismatch=false;
                    }
                }
                return 200;
            } catch (Exception error) { throw new IOException(error); }
        }
    }

    @Override public void callActivityOnCreate(Activity activity,Bundle state) {
        long start=System.nanoTime();
        super.callActivityOnCreate(activity,state);
        createUs=(System.nanoTime()-start)/1000;
    }

    private View find(View v,String label) {
        if (!v.isShown()) return null;
        if (v instanceof TextView && label.contentEquals(((TextView)v).getText())) return v;
        if (v instanceof ViewGroup) {
            ViewGroup group=(ViewGroup)v;
            for (int i=0;i<group.getChildCount();i++) {
                View child=find(group.getChildAt(i),label);
                if (child!=null) return child;
            }
        }
        return null;
    }

    private void waitFor(Activity activity,String label) {
        long until=SystemClock.elapsedRealtime()+6000;
        boolean[] found={false};
        do {
            runOnMainSync(()->found[0]=find(activity.getWindow().getDecorView(),label)!=null);
            if (found[0]) return;
            SystemClock.sleep(5);
        } while (SystemClock.elapsedRealtime()<until);
        throw new AssertionError("timeout "+label+" snapshots="+snapshots+" chats="+chats+" path="+request);
    }

    private ListView taskList(Activity activity,int index) {
        View row=find(activity.getWindow().getDecorView(),"Task"+index);
        require(row!=null,"task missing "+index);
        while (!(row.getParent() instanceof ListView)) row=(View)row.getParent();
        return (ListView)row.getParent();
    }

    private void tap(Activity activity) {
        runOnMainSync(()->{
            ListView list=taskList(activity,task);
            View row=list.getChildAt(task-list.getFirstVisiblePosition());
            require(list.performItemClick(row,task,task),"task tap");
        });
    }

    private EditText editor(View v) {
        if (!v.isShown()) return null;
        if (v instanceof EditText) return (EditText)v;
        if (v instanceof ViewGroup) {
            ViewGroup group=(ViewGroup)v;
            for (int i=0;i<group.getChildCount();i++) {
                EditText found=editor(group.getChildAt(i));
                if (found!=null) return found;
            }
        }
        return null;
    }

    private void checkReturn(Activity activity,Bundle result,int expectedTop) {
        View root=activity.getWindow().getDecorView();
        if ("pending".equals(mode)) {
            waitFor(activity,"FixtureChoice");
            runOnMainSync(()->find(root,"FixtureChoice").performClick());
        } else if ("draft".equals(mode)) {
            waitFor(activity,"领取  fixture.txt  ·  1 KB");
            runOnMainSync(()->editor(root).setText("FixtureDraft"));
        }
        runOnMainSync(activity::onBackPressed);
        waitFor(activity,"Canvas");
        waitFor(activity,"Task"+task);
        // Include the first post-return snapshot and pending transcript scroll callbacks.
        SystemClock.sleep(500);
        runOnMainSync(()->{
            require(find(root,"列表").isSelected(),"lost list mode");
            ListView list=taskList(activity,task);
            result.putInt("firstVisible",list.getFirstVisiblePosition());
            require(list.getFirstVisiblePosition()==task,"chat position leaked into task list");
            require(list.getChildAt(0).getTop()==expectedTop,"lost list offset");
            find(root,"脑图").performClick();
            require(find(root,"脑图").isSelected() && !list.isShown(),"map toggle");
            find(root,"列表").performClick();
        });
        waitFor(activity,"Task"+task);
        if ("pending".equals(mode) || "draft".equals(mode)) {
            tap(activity);
            if ("pending".equals(mode)) {
                waitFor(activity,"FixtureChoice");
                runOnMainSync(()->require(find(root,"FixtureChoice").isSelected(),"lost pending selection"));
            } else {
                waitFor(activity,"FixtureDraft");
                waitFor(activity,"领取  fixture.txt  ·  1 KB");
            }
        }
    }

    private View board(View root) {
        if (!root.isShown()) return null;
        CharSequence label=root.getContentDescription();
        if (label!=null && label.toString().startsWith("任务导图")) return root;
        if (root instanceof ViewGroup) {
            ViewGroup group=(ViewGroup)root;
            for (int i=0;i<group.getChildCount();i++) {
                View match=board(group.getChildAt(i));
                if (match!=null) return match;
            }
        }
        return null;
    }

    private void touch(View view,int action,float x,float y) {
        long now=SystemClock.uptimeMillis();
        MotionEvent event=MotionEvent.obtain(now,now,action,x,y,0);
        try { require(view.dispatchTouchEvent(event),"map input"); }
        finally { event.recycle(); }
    }

    private void checkMap(Activity activity) {
        View root=activity.getWindow().getDecorView();
        waitFor(activity,"适配全图");
        waitForIdleSync();
        View[] original=new View[1];
        float[] point=new float[2];
        runOnMainSync(()->{
            View view=original[0]=board(root);
            require(view!=null && view.getWidth()>0 && view.getHeight()>0,"map board");
            find(root,"适配全图").performClick();
            float x=view.getWidth()/2f, y=view.getHeight()/2f;
            point[0]=x;
            point[1]=y+view.getHeight()*.28f;
            touch(view,MotionEvent.ACTION_DOWN,x,y);
            touch(view,MotionEvent.ACTION_MOVE,x,point[1]);
            touch(view,MotionEvent.ACTION_UP,x,point[1]);
        });
        for (int i=0;i<2;i++) {
            runOnMainSync(()->{
                require(board(root)==original[0] && find(root,"脑图").isSelected(),"lost map");
                touch(original[0],MotionEvent.ACTION_DOWN,point[0],point[1]);
                touch(original[0],MotionEvent.ACTION_UP,point[0],point[1]);
            });
            waitFor(activity,"HistoryReady");
            runOnMainSync(activity::onBackPressed);
            waitFor(activity,"适配全图");
            waitForIdleSync();
        }
        require(chats.get()==2,"expected two map opens");
    }

    private void seed() throws Exception {
        CompletableFuture<String> login=new CompletableFuture<>();
        runOnMainSync(()->{
            CloudClient client=new CloudClient(getTargetContext());
            client.login("fixture","fixture",(value,error)->{ client.close(); login.complete(error); });
        });
        require(login.get(8,TimeUnit.SECONDS)==null,"fixture login");
        require(getTargetContext().getSharedPreferences("app.mindflow.mobile.cloud.v1",0)
            .edit().putBoolean("seeded",true).commit(),"flush before process exit");
    }

    private void sample(Bundle result) throws Exception {
        require(getTargetContext().getSharedPreferences("app.mindflow.mobile.cloud.v1",0)
            .contains("grant"),"missing fixture login");
        fixtures();
        long start=SystemClock.elapsedRealtime();
        Activity activity=startActivitySync(new Intent(getTargetContext(),MainActivity.class)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        try {
            waitFor(activity,"Canvas");
            long canvas=SystemClock.elapsedRealtime();
            if ("map".equals(mode)) {
                checkMap(activity);
                return;
            }
            if (!"baseline".equals(mode)) {
                runOnMainSync(()->{
                    View root=activity.getWindow().getDecorView();
                    require(find(root,"脑图").isSelected() && !find(root,"列表").isSelected(),"map default");
                    require(find(root,"检查更新").isEnabled(),"update entry");
                    find(root,"列表").performClick();
                });
            }
            waitFor(activity,"Task0");
            if (task>0) {
                runOnMainSync(()->taskList(activity,0).setSelectionFromTop(task,-13));
                waitFor(activity,"Task"+task);
            }
            int[] top={0};
            runOnMainSync(()->top[0]=taskList(activity,task).getChildAt(0).getTop());
            long list=SystemClock.elapsedRealtime();
            mismatch="mismatch".equals(mode);
            tap(activity);
            waitFor(activity,"HistoryReady");
            long chat=SystemClock.elapsedRealtime();
            int reads=snapshots.get();
            result.putString("timing","createUs="+createUs+" canvasMs="+(canvas-start)
                +" listMs="+(list-canvas)+" chatMs="+(chat-list)+" snapshots="+reads+" chats="+chats.get());
            if ("back".equals(mode) || "scroll".equals(mode) || "draft".equals(mode) || "pending".equals(mode)) {
                checkReturn(activity,result,top[0]);
                return;
            }
            if ("baseline".equals(mode)) { require(reads==2,"baseline reads"); return; }
            if ("mismatch".equals(mode)) {
                require(reads==2 && chats.get()==2,"revalidate mismatched session");
            } else require(reads==1 && chats.get()==1,"redundant reads");
        } finally { runOnMainSync(activity::finish); }
    }

    @Override public void onCreate(Bundle args) {
        super.onCreate(args);
        mode=args.getString("mode","test");
        start();
    }

    @Override public void onStart() {
        Bundle result=new Bundle();
        try {
            require("app.mindflow.loadtest".equals(getTargetContext().getPackageName()),"fixture only");
            URL.setURLStreamHandlerFactory(protocol->!"https".equals(protocol)?null:new URLStreamHandler() {
                protected URLConnection openConnection(URL url) { return new Fake(url); }
            });
            if ("seed".equals(mode)) seed(); else sample(result);
            result.putString("result","passed");
            finish(-1,result);
        } catch (Throwable t) {
            result.putString("failure",t+" at "+t.getStackTrace()[0]);
            finish(0,result);
        }
    }
}
