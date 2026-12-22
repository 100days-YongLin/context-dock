package app.mindflow.mobile;

import android.content.Context;
import android.os.*;
import org.json.JSONObject;
import java.net.*;
import java.util.*;
import java.util.concurrent.*;
import javax.net.ssl.SSLException;

/** Main-thread API. Credentials live only in this instance, never in the peer list. */
public final class LanClient implements AutoCloseable {
    public interface Listener {
        void onPeers(List<Peer> peers);
        void onState(String state,String message,String code,String fp,long remainingMs);
    }
    public interface Callback<T> { void complete(T value,String error); }
    public static final class Peer {
        public final String id,fp,name="MindFlow Mac";
        final LanDiscovery.Link link;
        final InetAddress ip;
        final int port;
        final boolean invited;
        final long seen=now();
        Peer(String id,String fp,LanDiscovery.Link link,InetAddress ip,int port,boolean invited) {
            this.id=id; this.fp=fp; this.link=link; this.ip=ip; this.port=port; this.invited=invited;
        }
        boolean same(Peer p) {
            return p!=null && id.equals(p.id) && fp.equals(p.fp) && port==p.port &&
                ip.equals(p.ip) && link.same(p.link);
        }
    }
    private final Handler main=new Handler(Looper.getMainLooper());
    private final Context context;
    private final Listener listener;
    private final ExecutorService io=Executors.newFixedThreadPool(4);
    private final ExecutorService imageIo=Executors.newFixedThreadPool(2);
    private final ScheduledThreadPoolExecutor timer=new ScheduledThreadPoolExecutor(1);
    private final Set<LanTransport> calls=new HashSet<>();
    private final Set<LanTransport> imageCalls=new HashSet<>();
    private final String name;
    private String phone;
    private JSONObject readySnapshot;
    private final HistoryPreview previews=new HistoryPreview();
    private LanTransport overview;
    private String claim,staged,session,pairId,code="",state="idle",hint="";
    private Peer target;
    private long deadline,next,grantEnd;
    private boolean confirmed;
    private boolean probing,destroyed;
    private int generation,scan;
    private LanDiscovery discovery;
    private List<Peer> peers=Collections.emptyList();
    private final Set<String> handled=new HashSet<>();
    private static long now() { return SystemClock.elapsedRealtime(); }
    private static String randomId() {
        byte[] bytes=new byte[16];
        new java.security.SecureRandom().nextBytes(bytes);
        return LanTransport.hex(bytes);
    }
    public LanClient(Context context,Listener listener) {
        this.context=context.getApplicationContext();
        this.listener=listener;
        timer.setRemoveOnCancelPolicy(true);

        String model=Build.MODEL==null?"":Build.MODEL.trim();
        name=model.isEmpty() || model.length()>64 ? "Android" : model;
    }
    private void emit(String value,String message) {
        state=value;
        if (!destroyed && discovery!=null)
            listener.onState(state,message,code,target==null?"":target.fp,Math.max(0,deadline-now()));
    }
    public void start() {
        if (destroyed || discovery!=null) return;
        if (phone==null) phone=randomId();
        int epoch=++scan;
        discovery=new LanDiscovery(context,phone,name,(list,problem)->main.post(()->{
            if (scan!=epoch) return;
            boolean changed=peers.size()!=list.size();
            for (int i=0; !changed && i<list.size(); i++) changed=!list.get(i).same(peers.get(i));
            peers=Collections.unmodifiableList(list);
            if (changed) listener.onPeers(peers);
            if (target==null) {
                if (!hint.equals(problem)) {
                    hint=problem;
                    emit("idle",hint);
                }
                for (Peer p:list) if (p.invited && handled.size()<64 && handled.add(p.id)) {
                    connect(p);
                    break;
                }
            } else {
                // A new network handle is usable only after rediscovery of the
                // same desktop ID and pin. Never adopt another advertised key.
                for (Peer p:list) if (p.id.equals(target.id) && p.fp.equals(target.fp) &&
                        p.port==target.port && p.ip.equals(target.ip)) target=p;
            }
        }));
        new Thread(discovery,"MindFlow-LAN").start();
        hint="";
        next=0;
        if (target!=null && now()>=deadline) finish("closed","配对或授权已过期");
        else if (session!=null) emit("reconnecting","正在核对 Mac 授权");
        else if (claim!=null || staged!=null) showPairing();
        else emit("idle","");
        main.post(tick);
    }
    public void stop() {
        if (discovery==null) return;
        scan++;
        discovery.stop();
        discovery=null;
        peers=Collections.emptyList();
        main.removeCallbacks(tick);
        cancelCalls();
        if (session==null && claim==null && staged==null) { target=null; deadline=0; main.removeCallbacks(expire); }
    }
    private void cancelCalls() {
        previews.clear();
        overview=null;
        generation++;
        probing=false;
        for (LanTransport call:calls) call.cancelAsync(timer);
        calls.clear();
        for (LanTransport call:imageCalls) call.cancelAsync(timer);
        imageCalls.clear();
    }
    public void disconnect() {
        finish("closed","已断开连接");
    }
    private void finish(String value,String reason) {
        cancelCalls();
        target=null;
        claim=staged=session=pairId=null;
        grantEnd=0;
        confirmed=false;
        code="";
        deadline=0;
        main.removeCallbacks(expire);
        emit(value,reason);
    }
    @Override public void close() {
        destroyed=true;
        stop();
        disconnect();
        io.shutdown();
        imageIo.shutdown();
        timer.shutdown();
    }
    private final Runnable expire=()->{
        if (deadline>0 && now()>=deadline) finish("closed","配对或授权已过期");
    };
    private void limit(long end) {
        deadline=end;
        main.removeCallbacks(expire);
        main.postDelayed(expire,Math.max(0,end-now()));
    }
    /** Queue one short discovery window, never an HTTP connection or a grant. */
    public boolean probe(String ipv4) {
        return discovery!=null && target==null && discovery.probe(ipv4);
    }
    public void connect(Peer peer) {
        if (peer==null || discovery==null || target!=null) return;
        for (Peer p:peers) if (p.same(peer) && now()-p.seen<8000) {
            target=p;
            handled.add(p.id);
            long start=now();
            limit(start+120000);
            emit("pairing","正在连接 Mac");
            send("android",null,(reply,error)->{
                if (error!=null) { finish("error",error); return; }
                String id=reply.body.optString("id"),digits=reply.body.optString("code");
                if (!id.matches("[a-zA-Z0-9_-]{1,128}") || !digits.matches("[0-9]{6}") || reply.cookie==null) {
                    finish("error","配对响应无效"); return;
                }
                claim=reply.cookie;
                pairId=id;
                code=digits;
                next=now()+1200;
                showPairing();
            });
            return;
        }
        emit("error","电脑信息已过期，请重新选择");
    }
    private void showPairing() {
        if (confirmed) emit("confirmed","已在手机确认，请在 Mac 核对后批准");
        else emit("pending","请核对两端的配对码和证书指纹");
    }

    public void confirm(String digits,String fp) {
        if (discovery==null || target==null || !"pending".equals(state) ||
                !code.equals(digits) || !target.fp.equals(fp)) return;
        if (now()>=deadline) { finish("closed","配对已过期"); return; }
        confirmed=true;
        if (staged==null) showPairing();
        else activate();
    }

    // Poll may consume the Mac approval before the phone user confirms.
    // Keep that cookie unreachable from all API calls until both agree.
    private void activate() {
        if (!confirmed || staged==null || discovery==null) return;
        if (now()>=Math.min(deadline,grantEnd)) { finish("closed","授权已过期"); return; }
        session=staged;
        staged=null;
        code="";
        limit(grantEnd);
        next=0;
        // Recheck revocation before displaying any workspace, even when
        // the phone was backgrounded between the two confirmations.
        emit("reconnecting","正在核对 Mac 授权");
        main.removeCallbacks(tick);
        main.post(tick);
    }

    private final Runnable tick=new Runnable() {
        public void run() {
            if (discovery==null) return;
            if (target!=null && now()>=deadline) finish("closed","配对或授权已过期");
            if (!probing && now()>=next && (claim!=null || session!=null)) {
                probing=true;
                boolean pending=claim!=null;
                send(pending?"poll":"mindflow.getSnapshot",null,(reply,error)->{
                    probing=false;
                    next=now()+(pending?1500:5000);
                    if (error!=null) return;
                    if (!pending && reply.body.optJSONObject("output")==null) { finish("closed","授权响应无效"); return; }
                    if (pending) {
                        String result=reply.body.optString("state");
                        if ("pending".equals(result)) return;
                        if (!"approved".equals(result) || reply.cookie==null) {
                            finish("closed","Mac 未批准配对"); return;
                        }
                        claim=pairId=null;
                        staged=reply.cookie;
                        activate();
                        return;
                    }
                    next=now()+20000;
                    if (!"ready".equals(state)) {
                        // Only the synchronous ready listener may take this validated
                        // response. Never cache a snapshot across a lifecycle boundary.
                        readySnapshot=reply.body.optJSONObject("output");
                        try { emit("ready","已连接"); }
                        finally { readySnapshot=null; }
                    }
                });
            }
            if (discovery!=null) main.postDelayed(this,500);
        }
    };
    boolean deliveryReady() {
        return discovery!=null && session!=null && "ready".equals(state) && now()<deadline;
    }

    JSONObject preview(JSONObject page,JSONObject node) {
        if (!deliveryReady()) return null;
        return previews.preview(page,node,now());
    }

    // Only the WorkspaceView overview read is replaceable. Pairing, grant
    // heartbeats, mutations and downloads are never tagged as overview reads.
    boolean supersedeOverview() {
        if (overview==null || discovery==null || session==null || !"ready".equals(state)
                || now()>=deadline || !calls.remove(overview)) return false;
        overview.cancelAsync(timer);
        overview=null;
        return true;
    }

    public void api(String name,JSONObject input,Callback<JSONObject> cb) {
        String op=name.startsWith("mindflow.")?name:"mindflow."+name;
        if (WorkspaceProtocol.detailRead(input)) {
            String reason=input.has("imageId")?WorkspaceProtocol.IMAGE_ERROR:WorkspaceProtocol.HISTORY_ERROR;
            HistoryPreview.Detail detail="mindflow.readChat".equals(op)?previews.detail(input):null;
            if (detail==null) { cb.complete(null,reason); return; }
            send(op,detail.input,(reply,error)->{
                JSONObject output=error==null && reply!=null && detail.current()?reply.body.optJSONObject("output"):null;
                cb.complete(output,output==null?reason:null);
            });
            return;
        }
        if (!TurnSteer.valid(op,input)) {
            cb.complete(null,"请刷新核对当前轮次，插队未发送"); return;
        }
        boolean queue="mindflow.queue".equals(op);
        boolean manage="mindflow.manageTask".equals(op);
        if (manage && !TaskManagement.valid(input)) {
            cb.complete(null,"请核对任务名称和执行引擎"); return;
        }
        if (queue ? !QueueControls.valid(input) :
                !Arrays.asList("mindflow.getSnapshot","mindflow.readChat","mindflow.runNode","mindflow.stopNode","mindflow.manageTask").contains(op)) {
            cb.complete(null,"不支持的操作"); return;
        }
        if (readySnapshot!=null && "mindflow.getSnapshot".equals(op) && (input==null || input.length()==0)
                && discovery!=null && session!=null && "ready".equals(state) && now()<deadline) {
            JSONObject snapshot=readySnapshot;
            readySnapshot=null;
            int epoch=generation;
            main.post(()->{
                if (epoch!=generation || !"ready".equals(state)) return;
                if (now()>=deadline) { finish("closed","授权已过期"); return; }
                previews.snapshot(snapshot,now());
                cb.complete(snapshot,null);
            });
            return;
        }
        boolean snapshot="mindflow.getSnapshot".equals(op);
        if (manage || queue || "mindflow.runNode".equals(op) || "mindflow.stopNode".equals(op)) previews.clear();
        HistoryPreview.Read read="mindflow.readChat".equals(op)?previews.begin(input):null;
        send(op,input,snapshot,(reply,error)->{
            JSONObject output=reply==null?null:reply.body.optJSONObject("output");
            if (snapshot) previews.snapshot(error==null?output:null,now());
            if (read!=null) read.complete(error==null?output:null);
            cb.complete(output,error!=null?error:output==null?"响应无效":null);
        });
    }
    public void download(JSONObject input,Callback<byte[]> cb) {
        send("mindflow.claimDelivery",input,(reply,error)->cb.complete(reply==null?null:reply.bytes,error));
    }
    private void send(String op,JSONObject input,Callback<LanTransport.Reply> cb) {
        send(op,input,false,cb);
    }
    private void send(String op,JSONObject input,boolean replaceable,Callback<LanTransport.Reply> cb) {
        boolean api=op.startsWith("mindflow.");
        boolean write=op.equals("mindflow.runNode") || op.equals("mindflow.stopNode") || op.equals("mindflow.queue") || op.equals("mindflow.manageTask");
        boolean file=op.equals("mindflow.claimDelivery");
        long start=now();
        Peer peer=target;
        if (discovery==null || peer==null || start>=deadline ||
                (api && (session==null || (!"ready".equals(state) && !op.equals("mindflow.getSnapshot"))))) {
            cb.complete(null,"请先连接 Mac"); return;
        }
        boolean image="mindflow.readChat".equals(op) && WorkspaceProtocol.detailRead(input);
        Set<LanTransport> active=image?imageCalls:calls;
        if (active.size()>=4) { cb.complete(null,"请求处理中，请稍后重试"); return; }
        boolean photos="mindflow.runNode".equals(op) && input!=null && input.optJSONArray("images")!=null;
        JSONObject data=new JSONObject();
        byte[] body;
        try {
            if (api) data.put("name",op).put("input",input==null?new JSONObject():input);
            else if (op.equals("android")) data.put("op",op).put("id",phone).put("name",name);
            else data.put("op","poll").put("id",pairId);
            body=photos?null:data.toString().getBytes(java.nio.charset.StandardCharsets.UTF_8);
            if (!photos && body.length>65536) throw new IllegalArgumentException();
        } catch (Exception e) { cb.complete(null,"请求格式或大小超出限制"); return; }
        int epoch=generation;
        int timeout=write?125000:file?65000:image?55000:12000;
        String cookie=api?session:claim;
        LanTransport call=new LanTransport();
        if (replaceable) overview=call;
        call.image=image;
        active.add(call);
        ScheduledFuture<?> abort=timer.schedule(call::cancel,timeout+5000L,TimeUnit.MILLISECONDS);
        (image?imageIo:io).execute(()->{
            LanTransport.Reply response=null;
            int failure=0;
            try {
                if (!peer.link.same(LanDiscovery.current(context)) || !peer.link.accepts(peer.ip))
                    throw new java.io.IOException();
                byte[] payload=photos?data.toString().getBytes(java.nio.charset.StandardCharsets.UTF_8):body;
                if (photos && payload.length>4*1024*1024) throw new java.io.IOException();
                response=call.post(peer.link.network.getSocketFactory(),peer.ip,peer.port,peer.fp,op,cookie,payload,timeout);
                if (image && WorkspaceProtocol.detailReply(input,response.body.optJSONObject("output"))==null)
                    failure=-2;
            } catch (LanTransport.Denied e) { failure=e.status; }
            catch (SSLException e) {
                failure=-2;
                for (Throwable cause=e; cause!=null; cause=cause.getCause())
                    if (cause instanceof java.security.cert.CertificateException) { failure=-1; break; }
            }
            catch (java.security.cert.CertificateException e) { failure=-1; }
            catch (Exception e) { failure=-2; }
            LanTransport.Reply reply=response;
            int status=failure;
            main.post(()->{
                abort.cancel(false);
                if (generation!=epoch || !active.remove(call)) return;
                if (overview==call) overview=null;
                if (now()>=deadline || status==401 || status==410 || status==-1 || (status>=300 && status<400)) {
                    String reason=status==-1?"无法验证 Mac 证书，请重新配对":"连接已失效，请重新配对";
                    finish("closed",reason);
                    if (api) cb.complete(null,reason);
                    return;
                }
                if (status!=0) {
                    if (!image && status<0 && session!=null && !"reconnecting".equals(state)) {
                        next=now()+2500;
                        emit("reconnecting","连接中断，正在重新核对授权");
                    }
                    cb.complete(null,status==429?"请求过于频繁，请稍后重试":
                        status==409?"状态已变化，请刷新核对":status==403?"Mac 未允许此操作，请核对连接":
                        write?"操作未确认，请在 Mac 核对，勿重复发送":"无法完成请求，请检查 Mac 和 Wi-Fi");
                    return;
                }
                if ((api && !file) || (op.equals("poll") && "approved".equals(reply.body.optString("state")))) {
                    long ms=reply.body.optLong("remainingMs",0);
                    long end=start+Math.min(ms,900000L);
                    if (ms<=0 || end<=now()) {
                        finish("closed","授权已过期"); cb.complete(null,"授权已过期"); return;
                    }
                    if (api) limit(Math.min(end,deadline));
                    else {
                        grantEnd=end;
                        limit(Math.min(deadline,end));
                    }
                }
                if (api && !image && "ready".equals(state)) next=now()+20000;
                cb.complete(reply,null);
            });
        });
    }
}
