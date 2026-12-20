package app.mindflow.mobile;

import android.app.*;
import android.content.Intent;
import android.os.*;
import android.view.*;
import android.widget.*;
import java.net.*;
import java.util.concurrent.*;
import org.json.JSONObject;

public final class SpeedTest extends Instrumentation {
    private Activity activity;
    private String mode,previewPolicy;
    private final StringBuilder report=new StringBuilder();
    private int devices,snaps,chats;
    private long start;
    private static void require(boolean pass,String reason) {
        if (!pass) throw new AssertionError(reason+" "+Relay.error);
    }
    private View find(View v,String label) {
        if (!v.isShown()) return null;
        if (v instanceof TextView text && label.contentEquals(text.getText())) return v;
        if (v instanceof ViewGroup group) for (int i=0;i<group.getChildCount();i++) {
            View match=find(group.getChildAt(i),label);
            if (match!=null) return match;
        }
        return null;
    }
    private View visible(String label) {
        View[] result={null};
        runOnMainSync(()->result[0]=find(activity.getWindow().getDecorView(),label));
        return result[0];
    }
    private View await(String label) {
        long until=SystemClock.elapsedRealtime()+7000;
        do {
            View match=visible(label);
            if (match!=null) return match;
            SystemClock.sleep(5);
        } while (SystemClock.elapsedRealtime()<until && Relay.error.isEmpty());
        throw new AssertionError("missing "+label+" "+Relay.error+" "+report);
    }
    private void tap(String label) { tap(label,()->{}); }
    private void tap(String label,Runnable before) {
        View target=await(label);
        runOnMainSync(()->{
            before.run();
            for(View v=target;v!=null;v=v.getParent() instanceof View parent?parent:null) {
                if (v.isClickable()) {v.performClick();return;}
                if (v.getParent() instanceof ListView list) {
                    int i=list.getPositionForView(v);
                    list.performItemClick(v,i,list.getItemIdAtPosition(i));
                    return;
                }
            }
            throw new AssertionError("cannot click "+label);
        });
    }
    private void begin() {
        devices=Relay.devices.get();snaps=Relay.snapshots.get();chats=Relay.chats.get();
        start=SystemClock.elapsedRealtime();
    }
    private void end(String stage,String marker) {
        await(marker);
        long elapsed=SystemClock.elapsedRealtime()-start;
        report.append(" ").append(stage).append("=").append(elapsed).append(",")
            .append(Relay.devices.get()-devices).append(",").append(Relay.snapshots.get()-snaps)
            .append(",").append(Relay.chats.get()-chats);
    }
    private void resume(String version,String stage,String label) {
        runOnMainSync(()->callActivityOnPause(activity));
        require(visible(label)==null,"background not masked");
        Relay.revision=version;
        begin();
        runOnMainSync(()->callActivityOnResume(activity));
        end(stage,label.substring(0,label.length()-1)+version);
    }
    private void seed() throws Exception {
        Relay.seeding=true;
        CompletableFuture<String> login=new CompletableFuture<>();
        runOnMainSync(()->{
            CloudClient c=new CloudClient(getTargetContext());
            c.login("fixture","test-only",(value,error)->{c.close();login.complete(error);});
        });
        require(login.get(8,TimeUnit.SECONDS)==null,"fixture login");
        require(getTargetContext().getSharedPreferences("app.mindflow.mobile.cloud.v1",0)
            .edit().putBoolean("seeded",true).commit(),"flush grant");
    }
    private void measure() throws Exception {
        Relay.prepare();
        Relay.revision=mode.equals("cold")?"0":"3";
        begin();
        activity=startActivitySync(new Intent(getTargetContext(),MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        String initial="Canvas A "+Relay.revision;
        end(mode,initial);
        require(Relay.devices.get()==1 && Relay.snapshots.get()==(Relay.profile.equals("bundled")?0:1)
            && Relay.chats.get()==0,"unexpected startup requests "+report);
        if (mode.equals("restart")) return;
        resume("1","warm",initial);
        tap("列表");
        await("A Task0");
        begin();
        tap("A Task0");
        end("open","A Message 1");
        resume("2","chatResume","A Message 1");
        begin();
        tap("返回");
        await("A Task0");
        tap("A Task0");
        end("reopen","A Message 2");
        tap("返回");
        await("Canvas A 2");
    }
    // Observe the frame submitted to the compositor, not just a populated adapter.
    private boolean fullyVisible(View root,String text) {
        View v=find(root,text);
        android.graphics.Rect rect=new android.graphics.Rect();
        return v!=null && v.getHeight()>0 && v.getGlobalVisibleRect(rect)
            && rect.height()==v.getHeight() && rect.width()==v.getWidth();
    }
    private void bodyFrame(String stage,String version,String page) throws Exception {
        Relay.revision=version;
        View root=activity.getWindow().getDecorView();
        CompletableFuture<Long> committed=new CompletableFuture<>();
        CompletableFuture<Long> firstBody=new CompletableFuture<>();
        String marker=page+" Message "+version;
        String other=page.equals("A")?"B":"A";
        boolean again=stage.equals("again");
        String expected=again?page+" Message 0":page+" Snapshot";
        ViewTreeObserver.OnPreDrawListener watcher=new ViewTreeObserver.OnPreDrawListener() {
            boolean registered,preview;
            public boolean onPreDraw() {
                if (find(root,other+" Message 0")!=null || find(root,other+" Snapshot")!=null
                        || find(root,other+" Message 1")!=null)
                    committed.completeExceptionally(new AssertionError("foreign session drawn"));
                boolean current=fullyVisible(root,marker);
                // The overview itself also contains lastAssistantMessage.
                if (!preview && !current && find(root,"返回")!=null && fullyVisible(root,expected)) {
                    preview=true;
                    root.getViewTreeObserver().registerFrameCommitCallback(
                        ()->firstBody.complete(SystemClock.elapsedRealtime()));
                }
                if (!registered && current) {
                    registered=true;
                    root.getViewTreeObserver().registerFrameCommitCallback(
                        ()->committed.complete(SystemClock.elapsedRealtime()));
                }
                return true;
            }
        };
        waitForIdleSync();
        tap(page+" Task0",()->{
            root.getViewTreeObserver().addOnPreDrawListener(watcher);
            Relay.requested=Relay.responded=0;
            begin();
        });
        long frame;
        try {frame=committed.get(10,TimeUnit.SECONDS);}
        finally {runOnMainSync(()->root.getViewTreeObserver().removeOnPreDrawListener(watcher));}
        report.append(" ").append(stage).append("Visible=").append(firstBody.getNow(frame)-start);
        report.append(" ").append(stage).append("Source=")
            .append(firstBody.isDone()?(again?"cache":"snapshot"):"history");
        if (previewPolicy.equals("required") && Relay.historyDelay>=900)
            require(firstBody.isDone() && firstBody.getNow(frame)<Relay.responded,"missing early preview "+report);
        int reads=Relay.chats.get()-chats, snapshots=Relay.snapshots.get()-snaps;
        long sent=Relay.requested,received=Relay.responded;
        report.append(" ").append(stage).append("=").append(frame-start).append(",")
            .append(sent-start).append(",").append(received-sent).append(",").append(frame-received)
            .append(",").append(snapshots).append(",").append(reads);
        require(sent>=start && received>=sent && frame>=received && Relay.devices.get()==devices,
            "unexpected history timing "+report);
        require(reads==(mode.equals("mismatch")?2:1),"wrong read count "+report);
        require(visible(marker)!=null && visible(other+" Message 0")==null && visible(expected)==null,"wrong session "+report);
    }
    private void body() throws Exception {
        Relay.prepare();
        activity=startActivitySync(new Intent(getTargetContext(),MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        await("Canvas A 0");
        tap("列表");
        await("A Task0");
        bodyFrame("first","0","A");
        if (mode.equals("mismatch")) return;
        tap("返回");
        await("A Task0");
        if (mode.equals("swap")) {
            tap("Canvas A 0");
            tap("Canvas B");
            await("Canvas B 0");
            tap("列表");
            bodyFrame("other","0","B");
            return;
        }
        bodyFrame("again","1","A");
    }
    private void compatibility() throws Exception {
        Relay.prepare();
        begin();
        activity=startActivitySync(new Intent(getTargetContext(),MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        if (mode.equals("multiple")) {
            await("Second");
            require(visible("Canvas A 0")==null && Relay.snapshots.get()==0,"auto-entered with two devices");
            tap("进入");
        }
        end(mode,"Canvas A 0");
        boolean manual=mode.equals("manual");
        require(Relay.devices.get()==1 && Relay.snapshots.get()==(manual?0:1),"unexpected fallback "+report);
        if (manual) {
            Relay.revision="1";
            tap("电脑列表");
            await("进入");
            require(Relay.devices.get()==2 && Relay.snapshots.get()==0,"prefetch outside auto-enter");
            begin();
            tap("进入");
            end("reselect","Canvas A 1");
            require(Relay.snapshots.get()==1,"reused initial offer");
        }
    }
    private void staleHistory() throws Exception {
        Relay.prepare();
        activity=startActivitySync(new Intent(getTargetContext(),MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        await("Canvas A 0");
        tap("列表");
        tap("A Task0");
        await("A Message 0");
        runOnMainSync(()->callActivityOnPause(activity));
        Relay.revision="1";
        Relay.changed=Relay.hold=true;
        runOnMainSync(()->callActivityOnResume(activity));
        require(Relay.entered.await(3,TimeUnit.SECONDS),"missing resume snapshot");
        SystemClock.sleep(Relay.delay+200);
        require(visible("A Message 1")==null && visible("A Message 0")==null,"premature history");
        report.append(" prefetched=").append(Relay.chats.get()-1);
        Relay.release.countDown();
        await("Canvas A late");
        SystemClock.sleep(250);
        require(visible("A Message 1")==null && visible("A Message 0")==null,"replaced session leaked");
    }
    private void isolation() throws Exception {
        Relay.prepare();
        activity=startActivitySync(new Intent(getTargetContext(),MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
        await("Canvas A 0");
        Relay.hold=true;
        tap("刷新");
        require(Relay.entered.await(3,TimeUnit.SECONDS),"missing delayed A");
        tap("Canvas A 0");
        await("Canvas B");
        begin();
        tap("Canvas B");
        end("switch","Canvas B 0");
        tap("列表");
        await("B Task0");
        begin();
        tap("B Task0");
        end("openB","B Message 0");
        Relay.release.countDown();
        require(Relay.late.await(4,TimeUnit.SECONDS),"no late A response");
        SystemClock.sleep(300);
        require(visible("B Message 0")!=null && visible("A Message 0")==null && visible("Canvas A late")==null,"late A leaked");
        tap("返回");
        await("Canvas B 0");
        require(visible("A Task0")==null,"A row leaked");
        tap("Canvas B 0");
        tap("Canvas A");
        await("Canvas A 0");
        tap("列表");
        tap("A Task0");
        await("A Message 0");
        require(visible("B Message 0")==null,"B leaked");
    }
    @Override public void onCreate(Bundle args) {
        super.onCreate(args);
        mode=args.getString("mode");
        Relay.mode=mode;
        previewPolicy=args.getString("preview","none");
        Relay.summary=!previewPolicy.equals("none");
        Relay.profile=args.getString("profile","bundled");
        Relay.delay=Integer.parseInt(args.getString("delay","180"));
        Relay.historyDelay=Integer.parseInt(args.getString("historyDelay",String.valueOf(Relay.delay)));
        start();
    }
    @Override public void onStart() {
        Bundle result=new Bundle();
        try {
            require("app.mindflow.speedtest".equals(getTargetContext().getPackageName()),"fixture package only");
            URL.setURLStreamHandlerFactory(protocol->!"https".equals(protocol)?null:new URLStreamHandler(){
                protected URLConnection openConnection(URL url){return new Relay(url);}
            });
            if (mode.equals("seed")) seed();
            else if (mode.startsWith("journey")) {
                Relay.prepare();
                Relay.revision=mode.equals("journeyMultiRestart")?"1":"0";
                Journey journey=new Journey(this);
                activity=startActivitySync(new Intent(getTargetContext(),MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
                report.append(journey.run(activity,this::tap));
            }
            else if (mode.equals("body") || mode.equals("mismatch") || mode.equals("swap")) body();
            else if (mode.equals("isolate")) isolation();
            else if (mode.equals("stale")) staleHistory();
            else if (mode.equals("cold") || mode.equals("restart")) measure();
            else compatibility();
            require(Relay.error.isEmpty(),"unexpected request");
            result.putString("result","passed"+report);
            finish(-1,result);
        } catch(Throwable e) {
            result.putString("failure",android.util.Log.getStackTraceString(e));
            finish(0,result);
        }
    }
}
