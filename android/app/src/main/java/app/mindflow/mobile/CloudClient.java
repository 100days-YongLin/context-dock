package app.mindflow.mobile;

import android.content.Context;
import android.content.SharedPreferences;
import android.os.Handler;
import android.os.Looper;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.JsonReader;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.*;
import java.net.URL;
import java.security.KeyStore;
import java.util.*;
import java.util.concurrent.*;
import java.util.function.BooleanSupplier;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;
import javax.net.ssl.HttpsURLConnection;

import static java.nio.charset.StandardCharsets.UTF_8;

/** Main-thread API. The UI never receives the bearer, even at login. */
public final class CloudClient implements AutoCloseable {
    private static final String BASE="https://teuriwrjljmy.sealoshzh.site/mindflow/";
    private static final String LOGIN="请重新登录 MindFlow 账号";
    private static final String INVALID="账号服务响应无效，请稍后重试";
    // Local identity marker for the existing String callback. A relay-supplied
    // error with identical text must never authorize retaining a visible view.
    private static final String TRANSIENT=new String("网络波动，正在自动重试…");
    static boolean transientRead(String error) { return error==TRANSIENT; }

    private static final String UNKNOWN="操作结果未确认，请刷新核对，勿重复发送";
    private static final int MIB=1024*1024;
    private static final String ALIAS="app.mindflow.mobile.cloud.v1";
    private static final String ACCOUNT="[a-zA-Z0-9_.-]{3,32}";
    private final SharedPreferences prefs;
    private final Handler main=new Handler(Looper.getMainLooper());
    private final ExecutorService io=Executors.newFixedThreadPool(4);
    private final ExecutorService imageIo=Executors.newFixedThreadPool(2);
    private final Set<Call> calls=new HashSet<>();
    private final Set<Call> imageCalls=new HashSet<>();
    private final HistoryPreview previews=new HistoryPreview();
    private Session session;
    private CloudDevice preference, expectedDevice;
    private String pendingChoice;
    // Only live inside the devices callback. The first select consumes the
    // offer and only a matching device may pass its output to the workspace.
    private JSONObject offered, initialOutput;
    private String device="",pageId="",connectionId="";
    // Only a verified all-pages snapshot grants a directory. Never persist it.
    private CanvasDirectory canvasDirectory;
    private boolean workspacePaused,recovering;
    // Transport cancellation also changes selection. This identity changes
    // only when the actual grant/device selection is replaced.
    private Object workspaceKey=new Object();
    private boolean snapshotRequired,awaitingView;
    private int selection;
    private boolean closed;
    private int loginAttempt;

    private static final class Session {
        final String token,username;
        final long expiresAt;
        final CloudDevice restoredChoice;
        Session(JSONObject obj) throws Exception { this(obj,false); }
        Session(JSONObject obj,boolean local) throws Exception {
            restoredChoice=local?CloudDevice.read(obj):null;
            token=string(obj,"token");
            username=string(obj,"username");
            Object expiry=obj.opt("expiresAt");
            if (!(expiry instanceof Number) || !token.matches("[a-zA-Z0-9._~+/=-]{1,4096}") ||
                    !username.matches(ACCOUNT)) throw new IOException();
            expiresAt=((Number)expiry).longValue();
            if (expiresAt<=System.currentTimeMillis()) throw new IOException();
        }
        JSONObject info() throws Exception {
            return new JSONObject().put("ok",true).put("username",username).put("expiresAt",expiresAt);
        }
    }

    private boolean restoring=true;
    private Runnable onReady;

    public CloudClient(Context context) {
        prefs=context.getApplicationContext().getSharedPreferences(ALIAS,Context.MODE_PRIVATE);
        io.execute(()->{
            Session loaded=null;
            boolean invalid=false;
            boolean choosing=prefs.contains("choosing");
            try {
                String encrypted=prefs.getString("grant",null);
                if (encrypted!=null) loaded=restore(encrypted);
            } catch (Exception unavailable) { invalid=true; }
            Session restored=loaded;
            boolean discard=invalid;
            main.post(()->{
                if (closed) return;
                // A newer login or logout always wins over a late disk read.
                if (loginAttempt==0) {
                    session=restored;
                    if (restored!=null) preference=(choosing || prefs.contains("choosing"))?
                        CloudDevice.MANUAL:restored.restoredChoice;
                    if (discard) prefs.edit().remove("grant").remove("choosing").apply();
                }
                restoring=false;
                Runnable ready=onReady;
                onReady=null;
                if (ready!=null) ready.run();
            });
        });
    }

    // One account screen per client. A resume replaces the previous waiter.
    boolean awaitingRestore(Runnable resume) {
        if (restoring) onReady=resume;
        return restoring;
    }

    private static synchronized SecretKey key(boolean create) throws Exception {
        KeyStore store=KeyStore.getInstance("AndroidKeyStore");
        store.load(null);
        SecretKey key=(SecretKey)store.getKey(ALIAS,null);
        if (key!=null) return key;
        if (!create) throw new IOException();
        KeyGenerator generator=KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES,"AndroidKeyStore");
        generator.init(new KeyGenParameterSpec.Builder(ALIAS,KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
            .setKeySize(256).setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build());
        return generator.generateKey();
    }

    private static String seal(Session grant,CloudDevice choice) throws Exception {
        Cipher cipher=Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.ENCRYPT_MODE,key(true));
        cipher.updateAAD(BASE.getBytes(UTF_8));
        JSONObject record=grant.info().put("token",grant.token);
        if (choice!=null) record.put("preferred",choice.encode());
        byte[] plain=record.toString().getBytes(UTF_8);
        try {
            return Base64.getEncoder().encodeToString(cipher.getIV())+"."+
                Base64.getEncoder().encodeToString(cipher.doFinal(plain));
        } finally { Arrays.fill(plain,(byte)0); }
    }

    private static Session restore(String text) throws Exception {
        String[] parts=text.split("\\.",-1);
        if (parts.length!=2 || text.length()>10000) throw new IOException();
        Cipher cipher=Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.DECRYPT_MODE,key(false),new GCMParameterSpec(128,Base64.getDecoder().decode(parts[0])));
        cipher.updateAAD(BASE.getBytes(UTF_8));
        byte[] plain=cipher.doFinal(Base64.getDecoder().decode(parts[1]));
        try { return new Session(new JSONObject(new String(plain,UTF_8)),true); }
        finally { Arrays.fill(plain,(byte)0); }
    }

    public String username() {
        if (session!=null && session.expiresAt<=System.currentTimeMillis()) forget();
        return session==null?"":session.username;
    }

    public void register(String username,String password,LanClient.Callback<JSONObject> cb) {
        reject(cb,"请通过 MindFlow 管理端注册账号");
    }

    static boolean validPasswordLength(String password) {
        int count=password==null?0:password.codePointCount(0,password.length());
        return count>=6 && count<=128;
    }

    public void login(String username,String password,LanClient.Callback<JSONObject> cb) {
        if (closed) return;
        int attempt=++loginAttempt;
        if (username==null || !username.matches(ACCOUNT) || !validPasswordLength(password)) {
            reject(cb,"账号须为 3 至 32 位字母、数字、下划线、点或连字符，密码须为 6 至 128 个字符");
            return;
        }
        try {
            byte[] data=encode(new JSONObject().put("username",username).put("password",password));
            Call call=new Call("login",null);
            io.execute(()->{
                Session grant=null;
                try {
                    grant=new Session((JSONObject)call.post(data,false));
                    if (!username.equalsIgnoreCase(grant.username)) throw new IOException();
                    String encrypted=seal(grant,null);
                    JSONObject result=grant.info();
                    Session accepted=grant;
                    main.post(()->{
                        if (closed || attempt!=loginAttempt) { revoke(accepted); return; }
                        Session previous=session;
                        cancelCalls();
                        clearSelection();
                        session=accepted;
                        preference=null;
                        prefs.edit().remove("choosing").putString("grant",encrypted).apply();
                        if (previous!=null && !previous.token.equals(accepted.token)) revoke(previous);
                        cb.complete(result,null);
                    });
                } catch (Exception e) {
                    if (grant!=null) revoke(grant);
                    String error=grant!=null?"无法安全保存登录，请检查系统密钥库":
                        e instanceof Failure?e.getMessage():"无法登录，请检查网络及账号服务";
                    main.post(()->{ if (!closed && attempt==loginAttempt) cb.complete(null,error); });
                } finally { Arrays.fill(data,(byte)0); }
            });
        } catch (Exception e) { reject(cb,"请检查账号和密码格式"); }
    }

    CloudDevice preferredDevice() { return preference; }

    // Only a tap on a device card can create a preference. A sole device
    // chosen by the relay remains eligible for ordinary single-device startup.
    boolean enterWorkspace(String id,boolean explicit) {
        if (closed || username().isEmpty() || !validId(id)) return false;
        if (!explicit && preference!=null && !preference.id.equals(id)) return false;
        select(id);
        if (explicit) {
            preference=CloudDevice.MANUAL;
            pendingChoice=UUID.randomUUID().toString();
            // Invalidate the previous choice before starting a different probe.
            prefs.edit().putString("choosing",pendingChoice).apply();
        } else if (preference!=null) {
            expectedDevice=preference;
            initialOutput=null;
        }
        return true;
    }

    private void rememberDevice(String pin,boolean all) {
        String nonce=pendingChoice;
        pendingChoice=null;
        CloudDevice choice=CloudDevice.verified(device,pin,all);
        if (choice==CloudDevice.MANUAL) return;
        preference=choice;
        Session owner=session;
        io.execute(()->{
            try {
                String encrypted=seal(owner,choice);
                main.post(()->{
                    // A later choice, logout or new login supersedes this save.
                    if (nonce.equals(prefs.getString("choosing",null)) && prefs.contains("grant"))
                        prefs.edit().putString("grant",encrypted).remove("choosing").apply();
                });
            } catch (Exception ignored) { /* Keep manual selection on storage failure. */ }
        });
    }

    public void select(String deviceId) {
        if (closed) return;
        JSONObject candidate=offered;
        cancelCalls();
        workspacePaused=false;
        clearSelection();
        device=validId(deviceId)?deviceId:"";
        if (candidate!=null && !device.isEmpty() && device.equals(candidate.opt("deviceId")))
            initialOutput=candidate.optJSONObject("output");
    }

    void pauseWorkspace() {
        workspacePaused=true;
        snapshotRequired=true;
        cancelCalls();
    }

    void resumeWorkspace() { resumeWorkspace(false); }

    void resumeWorkspace(boolean requireView) {
        workspacePaused=false;
        awaitingView=requireView;
    }

    Object workspaceKey() { return workspaceKey; }

    long grantRemaining() {
        return session==null?0:Math.max(0,session.expiresAt-System.currentTimeMillis());
    }

    boolean canRetain(Object key,String page) {
        return key==workspaceKey && pinnedWorkspace() && pageId.equals(page) && grantRemaining()>0;
    }

    boolean holdVerifiedView(Object key,String page) {
        if (!canRetain(key,page) || snapshotRequired) return false;
        awaitingView=true; // Block all mutations and file reads until verifyView.
        return true;
    }

    boolean deliveryReady(Object key,String page) {
        return !closed && !workspacePaused && !recovering && !snapshotRequired && !awaitingView
            && key==workspaceKey && hasSelection() && pageId.equals(page) && grantRemaining()>0;
    }

    boolean verifyView(Object key,String page) {
        if (closed || workspacePaused || recovering || snapshotRequired || key!=workspaceKey
                || !hasSelection() || !pageId.equals(page) || grantRemaining()==0) return false;
        awaitingView=false;
        return true;
    }

    boolean hasSelection() { return !device.isEmpty(); }

    boolean pinnedWorkspace() {
        return !closed && !workspacePaused && !recovering && !device.isEmpty()
            && !pageId.isEmpty() && !connectionId.isEmpty();
    }

    JSONObject preview(JSONObject page,JSONObject node) {
        if (!pinnedWorkspace() || session==null || session.expiresAt<=System.currentTimeMillis()) return null;
        return previews.preview(page,node,android.os.SystemClock.elapsedRealtime());
    }

    // A user tap may supersede only a single read on the current grant.
    // Never cancel a write, a recovery probe, or an outstanding download.
    boolean supersedeOverview() {
        if (!pinnedWorkspace() || calls.size()!=1 || !calls.iterator().next().snapshot) return false;
        cancelTransport();
        return true;
    }

    private void clearSelection() {
        workspaceKey=new Object();
        snapshotRequired=awaitingView=false;
        expectedDevice=null;
        pendingChoice=null;
        device=pageId=connectionId="";
        canvasDirectory=null;
    }

    private static String projectedPage(JSONObject view) {
        JSONArray pages=view==null?null:view.optJSONArray("pages");
        JSONObject page=pages!=null && pages.length()==1?pages.optJSONObject(0):null;
        if (page==null || !(page.opt("id") instanceof String)) return "";
        String id=page.optString("id");
        return !id.trim().isEmpty() && id.equals(view.opt("activePageId"))?id:"";
    }

    // Commit the directory and pin together, only after validating the entire
    // snapshot. A fallback page for a deleted ID must not replace the selection.
    private boolean acceptSnapshot(JSONObject view,String expected) {
        String id=projectedPage(view);
        if (id.isEmpty() || (!expected.isEmpty() && !expected.equals(id))) return false;
        boolean first=pageId.isEmpty();
        boolean all=Boolean.TRUE.equals(view.opt("allPages"));
        boolean wasAll=canvasDirectory!=null;
        if (!first && all!=wasAll) return false;
        Object identity=view.opt("connectionId");
        String pin=identity instanceof String && ((String)identity).matches("[0-9a-f]{64}")?(String)identity:"";
        if (first && expectedDevice!=null && !expectedDevice.matches(device,pin,all)) return false;
        if ((!first && !connectionId.isEmpty() && !connectionId.equals(pin)) || (all && pin.isEmpty())) return false;
        CanvasDirectory directory=all?CanvasDirectory.read(view,id):null;
        if (all && directory==null) return false;
        if (!CanvasDirectory.project(view,directory,id,true)) return false;
        if (first) {
            connectionId=pin; // Legacy selections cannot acquire a pin later.
            expectedDevice=null;
            if (pendingChoice!=null) rememberDevice(pin,all);
        }
        canvasDirectory=directory;
        pageId=id;
        snapshotRequired=false;
        if (!pin.isEmpty()) previews.snapshot(view,android.os.SystemClock.elapsedRealtime());
        return true;
    }

    // Writes project one page. Only getSnapshot can grant, reorder or revoke tabs.
    private boolean retainDirectory(JSONObject view) {
        if (view==null || !pageId.equals(projectedPage(view)) ||
                (view.has("connectionId") && !connectionId.equals(view.opt("connectionId")))) return false;
        return CanvasDirectory.project(view,canvasDirectory,pageId,false);
    }

    public void switchCanvas(String target,LanClient.Callback<JSONObject> cb) {
        if (closed) return;
        if (workspacePaused || recovering || snapshotRequired || awaitingView || device.isEmpty() || canvasDirectory==null || !canvasDirectory.contains(target)) {
            reject(cb,"请从当前电脑的画布列表重新选择"); return;
        }
        for (Call call:calls) {
            if (call.writeOrDownload) {
                reject(cb,"正在提交操作或领取文件，请稍后切换画布"); return;
            }
        }
        cancelCalls();
        recovering=true;
        readCandidate(device,target,()->recover(()->true,target,cb),cb);
    }

    private static boolean validId(String id) {
        return id!=null && id.matches("[a-zA-Z0-9._~-]{1,256}");
    }

    public void devices(LanClient.Callback<JSONObject> cb) {
        listDevices(false,cb);
    }

    void cancelDirectory() {
        if (closed || recovering || !device.isEmpty()) return;
        calls.removeIf(call->{
            if (!"devices".equals(call.endpoint)) return false;
            cancel(call);
            return true;
        });
    }

    void listDevices(boolean autoEnter,LanClient.Callback<JSONObject> cb) {
        boolean initial=autoEnter && device.isEmpty() && !workspacePaused && !recovering;
        JSONObject body=new JSONObject();
        if (initial) {
            try { body.put("initialSnapshot",true); }
            catch (org.json.JSONException e) { reject(cb,INVALID); return; }
        }
        // submit verifies the exact session before dispatch. Do not retain
        // any output if navigation is skipped, delayed or superseded.
        submit("devices",body,false,false,(JSONObject result,String error)->{
            if (result!=null) offered=(JSONObject)result.remove("initialSnapshot");
            try { cb.complete(result,error); }
            finally { offered=initialOutput=null; }
        },raw->{
            JSONArray rows=((JSONObject)raw).getJSONArray("devices");
            JSONArray list=new JSONArray();
            Set<String> ids=new HashSet<>();
            for (int i=0;i<rows.length();i++) {
                JSONObject item=rows.getJSONObject(i);
                String id=string(item,"id");
                if (!validId(id) || !ids.add(id)) throw new IOException();
                list.put(new JSONObject().put("id",id).put("name",string(item,"name")).put("label",string(item,"label")));
            }
            JSONObject result=new JSONObject().put("ok",true).put("devices",list);
            if (initial && list.length()==1) {
                JSONObject bundle=((JSONObject)raw).optJSONObject("initialSnapshot");
                if (bundle!=null && list.getJSONObject(0).getString("id").equals(bundle.opt("deviceId")))
                    result.put("initialSnapshot",bundle);
            }
            return result;
        });
    }

    public void api(String name,JSONObject input,LanClient.Callback<JSONObject> cb) {
        api(name,input,()->true,cb);
    }

    void api(String name,JSONObject input,BooleanSupplier mask,LanClient.Callback<JSONObject> cb) {
        String op=name!=null && name.startsWith("mindflow.")?name:"mindflow."+name;
        if (WorkspaceProtocol.detailRead(input)) {
            String reason=input.has("imageId")?WorkspaceProtocol.IMAGE_ERROR:WorkspaceProtocol.HISTORY_ERROR;
            HistoryPreview.Detail detail="mindflow.readChat".equals(op)?previews.detail(input):null;
            if (detail==null || snapshotRequired || awaitingView || !pinnedWorkspace()) {
                reject(cb,reason); return;
            }
            request(op,detail.input,false,false,null,(JSONObject value,String error)->{
                if (error!=null || value==null || !detail.current() || !pinnedWorkspace())
                    cb.complete(null,reason);
                else cb.complete(value,null);
            },raw->WorkspaceProtocol.detailReply(detail.input,((JSONObject)raw).optJSONObject("output")));
            return;
        }
        if (!TurnSteer.valid(op,input) || (input!=null && input.has("steerToken") && !pinnedWorkspace())) {
            reject(cb,"请刷新核对当前轮次，插队未发送"); return;
        }
        boolean catalog="mindflow.executionCatalog".equals(op);
        boolean configure="mindflow.configureExecution".equals(op);
        boolean queue="mindflow.queue".equals(op);
        if (queue && (!pinnedWorkspace() || !QueueControls.valid(input))) {
            reject(cb,"请先核对当前会话和队列"); return;
        }
        boolean manage="mindflow.manageTask".equals(op);
        if (manage && (!pinnedWorkspace() || !TaskManagement.valid(input))) {
            reject(cb,"请核对任务名称和执行引擎"); return;
        }
        boolean write=manage || queue || configure || "mindflow.runNode".equals(op) || "mindflow.stopNode".equals(op);
        if ((catalog || configure) && (snapshotRequired || awaitingView || !pinnedWorkspace()
                || input==null || !WorkspaceProtocol.executionInput(input,configure))) {
            reject(cb,"请先核对当前任务和执行设备"); return;
        }
        if (!catalog && !write && !"mindflow.getSnapshot".equals(op) && !"mindflow.readChat".equals(op)) {
            reject(cb,"不支持的操作"); return;
        }
        boolean snapshot="mindflow.getSnapshot".equals(op);
        if (snapshot && initialOutput!=null && (input==null || input.length()==0)) {
            JSONObject view=initialOutput;
            initialOutput=null;
            if (pageId.isEmpty() && acceptSnapshot(view,"")) {
                // WorkspaceView is still being constructed. Match submit's
                // asynchronous lifecycle and expiry checks before rendering.
                Session owner=session;
                int selected=selection;
                main.post(()->{
                    if (closed || selection!=selected || session!=owner) return;
                    if (username().isEmpty()) cb.complete(null,LOGIN);
                    else cb.complete(view,null);
                });
                return;
            }
            // Invalid optional output falls back to the original bound read.
        }
        if (write) previews.clear();
        HistoryPreview.Read read="mindflow.readChat".equals(op)?previews.begin(input):null;
        boolean restoringDevice=snapshot && expectedDevice!=null;
        request(op,input,false,write,snapshot && !restoringDevice?()->recover(mask,pageId,cb):null,(JSONObject output,String error)->{
            if (restoringDevice && error!=null && !transientRead(error) && session!=null) {
                chooseAgain("无法核验上次选择的电脑",cb);
                return;
            }
            if (error==null && (snapshot || write)) {
                JSONObject view=manage || queue || "mindflow.stopNode".equals(op) || (configure && output.has("snapshot"))
                    ?output.optJSONObject("snapshot"):output;
                if (write && !retainDirectory(view)) {
                    if (!manage && !queue && !configure && !pageId.equals(projectedPage(view))) {
                        chooseAgain("共享画布已删除或发生变化",cb);
                        return;
                    }
                    cb.complete(null,UNKNOWN);
                    return;
                }
                if (snapshot && !acceptSnapshot(view,pageId)) {
                    chooseAgain("共享画布已删除或发生变化",cb);
                    return;
                }
            }
            if (read!=null) read.complete(error==null?output:null);
            cb.complete(output,error);
        },raw->((JSONObject)raw).getJSONObject("output"));
    }

    private void chooseAgain(String reason,LanClient.Callback<JSONObject> cb) {
        select("");
        cb.complete(null,reason+"，请返回电脑列表重新选择");
    }

    // Recover only a missing snapshot. The candidate receives a fresh read
    // with at most a page ID, never a previous action or its payload.
    private void recover(BooleanSupplier mask,String expected,LanClient.Callback<JSONObject> cb) {
        if (workspacePaused || closed || !mask.getAsBoolean()) return;
        if (connectionId.isEmpty()) {
            chooseAgain("无法核验原连接",cb);
            return;
        }
        previews.clear();
        recovering=true;
        devices((list,error)->{
            if (error!=null) { recovering=false; cb.complete(null,error); return; }
            JSONArray rows=list.optJSONArray("devices");
            if (rows.length()==0) {
                recovering=false;
                cb.complete(null,"等待原电脑上线");
                return;
            }
            if (rows.length()!=1) { chooseAgain("有多台电脑在线",cb); return; }
            String candidate=rows.optJSONObject(0).optString("id");
            readCandidate(candidate,expected,null,cb);
        });
    }

    private void readCandidate(String candidate,String expected,Runnable missing,LanClient.Callback<JSONObject> cb) {
        try {
            JSONObject input=new JSONObject();
            // Legacy shares keep the original empty probe. All-canvas shares
            // must request the selected page, not the Mac's preferred page.
            if (canvasDirectory!=null) input.put("pageId",expected);
            JSONObject probe=new JSONObject().put("name","mindflow.getSnapshot").put("input",input);
            JSONObject payload=new JSONObject().put("deviceId",candidate).put("body",probe);
            submit("request",payload,false,false,(JSONObject view,String problem)->{
                recovering=false;
                if (problem!=null) { cb.complete(null,problem); return; }
                if (!acceptSnapshot(view,expected)) {
                    chooseAgain("电脑已变化或画布已删除",cb);
                    return;
                }
                cancelTransport();
                device=candidate;
                cb.complete(view,null);
            },raw->((JSONObject)raw).optJSONObject("output"),missing);
        } catch (Exception invalid) { chooseAgain("无法核验原连接",cb); }
    }

    public void download(JSONObject input,LanClient.Callback<byte[]> cb) {
        request("mindflow.claimDelivery",input,true,false,null,cb,raw->(byte[])raw);
    }

    private interface Decode<T> { T read(Object raw) throws Exception; }

    private <T> void request(String op,JSONObject input,boolean file,boolean write,Runnable missing,LanClient.Callback<T> cb,Decode<T> decode) {
        if (workspacePaused || recovering || ((file || write) && (snapshotRequired || awaitingView))) {
            reject(cb,"正在核对连接，请稍后重试"); return;
        }
        if (device.isEmpty()) { reject(cb,"请先选择分享中的电脑"); return; }
        try {
            if ("mindflow.getSnapshot".equals(op)) {
                if (pageId.isEmpty() && input!=null && input.length()!=0) {
                    reject(cb,"请先读取共享画布"); return;
                }
                if (!pageId.isEmpty() && (input==null || input.length()==0))
                    input=new JSONObject().put("pageId",pageId);
            } else if (pageId.isEmpty()) {
                reject(cb,"请先读取共享画布"); return;
            }
            if (!pageId.isEmpty() && (input==null || !pageId.equals(input.opt("pageId")))) {
                reject(cb,"请重新核对共享画布"); return;
            }
            JSONObject body=new JSONObject().put("name",op).put("input",input==null?new JSONObject():input);
            submit("request",new JSONObject().put("deviceId",device).put("body",body),file,write,cb,decode,missing);
        } catch (Exception e) { reject(cb,"请求格式不正确"); }
    }

    private <T> void reject(LanClient.Callback<T> cb,String reason) {
        int attempt=loginAttempt;
        Session owner=session;
        int selected=selection;
        main.post(()->{
            if (!closed && attempt==loginAttempt && owner==session && selected==selection) cb.complete(null,reason);
        });
    }

    private <T> void submit(String endpoint,JSONObject body,boolean file,boolean write,LanClient.Callback<T> cb,Decode<T> decode) {
        submit(endpoint,body,file,write,cb,decode,null);
    }

    private <T> void submit(String endpoint,JSONObject body,boolean file,boolean write,LanClient.Callback<T> cb,Decode<T> decode,Runnable missing) {
        if (closed) return;
        if (username().isEmpty()) { reject(cb,LOGIN); return; }
        JSONObject operation=body.optJSONObject("body");
        boolean image=operation!=null && "mindflow.readChat".equals(operation.opt("name"))
            && WorkspaceProtocol.detailRead(operation.optJSONObject("input"));
        // Older relays reject the optional engine catalog. A failed capability
        // probe must not discard a working selection or retry a write.
        boolean engineProbe=operation!=null && "mindflow.executionCatalog".equals(operation.opt("name"))
            && operation.optJSONObject("input")!=null && operation.optJSONObject("input").has("agent");
        Set<Call> active=image?imageCalls:calls;
        if (active.size()>=4) { reject(cb,"请求处理中，请稍后重试"); return; }
        boolean photos=write && operation!=null && "mindflow.runNode".equals(operation.opt("name"))
            && operation.optJSONObject("input")!=null && operation.optJSONObject("input").optJSONArray("images")!=null;
        byte[] data;
        try { data=photos?null:encode(body); }
        catch (Exception e) { reject(cb,"请求格式无效或超过 1 MiB"); return; }
        Call call=new Call(endpoint,session);
        call.writeOrDownload=write || file;
        call.snapshot=operation!=null && "mindflow.getSnapshot".equals(operation.opt("name"));
        call.image=image;
        call.pollRead=call.snapshot || "devices".equals(endpoint) || (!image && operation!=null
            && "mindflow.readChat".equals(operation.opt("name")));
        active.add(call);
        (image?imageIo:io).execute(()->{
            T value=null;
            String error=null;
            int status=0;
            try {
                // Encoding several MiB of base64 must not stall the UI or the resume path.
                byte[] payload=photos?body.toString().getBytes(UTF_8):data;
                if (photos && payload.length>4*MIB) throw new IOException();
                value=decode.read(call.post(payload,file));
            }
            catch (Failure e) {
                status=e.status;
                if (status==401) error=LOGIN;
                else if (!write) error=e.getMessage();
                else if (status==409) error="状态已变化，请刷新核对";
                else if (status==403) error="Mac 未允许此操作，请核对连接";
                else if (status==429) error="请求过于频繁，请稍后重试";
                else error=UNKNOWN;
            } catch (java.net.SocketTimeoutException e) {
                error=write?UNKNOWN:call.pollRead?TRANSIENT:"连接超时，请重试";
            } catch (Exception e) { error=write?UNKNOWN:"连接失败，请检查网络和电脑分享状态"; }
            T result=value;
            String problem=error;
            int code=status;
            main.post(()->{
                if (closed || !active.remove(call) || session!=call.owner) return;
                if (code==401 || session.expiresAt<=System.currentTimeMillis()) {
                    forget();
                    cb.complete(null,LOGIN);
                } else if (code==403 && !engineProbe && !image && !file && !write && endpoint.equals("request")) {
                    select("");
                    cb.complete(null,"共享权限已变化，请重新选择电脑");
                } else if (code==404 && missing!=null) missing.run();
                else cb.complete(result,problem);
            });
        });
    }

    private void cancelCalls() {
        previews.clear();
        cancelTransport();
    }

    private void cancelTransport() {
        offered=initialOutput=null;
        selection++;
        recovering=false;
        for (Call call:calls) cancel(call);
        calls.clear();
        for (Call call:imageCalls) cancel(call);
        imageCalls.clear();
    }

    private void cancel(Call call) {
        call.cancelled=true;
        HttpsURLConnection conn=call.active;
        if (conn!=null) io.execute(conn::disconnect);
    }

    private void forget() {
        cancelCalls();
        session=null;
        clearSelection();
        preference=null;
        prefs.edit().remove("choosing").remove("grant").apply();
    }

    private static void revoke(Session grant) { revoke(grant,null); }

    private static void revoke(Session grant,LanClient.Callback<JSONObject> cb) {
        // Revocation must survive immediate activity destruction. Never replay it.
        new Thread(()->{
            try {
                JSONObject reply=(JSONObject)new Call("logout",grant).post("{}".getBytes(UTF_8),false);
                if (cb!=null) cb.complete(reply,null);
            } catch (Exception e) {
                if (cb!=null) cb.complete(null,"本机已退出，但服务端撤销未确认");
            }
        },"MindFlow-signout").start();
    }

    public void logout() { logout(null); }

    public void logout(LanClient.Callback<JSONObject> cb) {
        if (closed) return;
        int attempt=++loginAttempt;
        Session prior=session;
        forget();
        if (prior==null) {
            if (cb!=null) reject(cb,"本机已退出，没有可撤销的登录凭据");
            return;
        }
        revoke(prior,cb==null?null:(value,error)->main.post(()->{
            if (!closed && attempt==loginAttempt) cb.complete(value,error);
        }));
    }

    @Override public void close() {
        if (closed) return;
        closed=true;
        onReady=null;
        loginAttempt++;
        cancelCalls();
        session=null;
        clearSelection();
        io.shutdown();
        imageIo.shutdown();
    }

    private static String string(JSONObject json,String key) throws IOException {
        Object value=json.opt(key);
        if (!(value instanceof String)) throw new IOException();
        return (String)value;
    }

    private static byte[] encode(JSONObject body) throws IOException {
        byte[] data=body.toString().getBytes(UTF_8);
        if (data.length>MIB) throw new IOException();
        return data;
    }

    private static final class Failure extends IOException {
        final int status;
        Failure(int status,String message) { super(message); this.status=status; }
    }

    private static final class Call {
        final String endpoint;
        final Session owner;
        boolean snapshot,writeOrDownload,image,pollRead;
        volatile HttpsURLConnection active;
        volatile boolean cancelled;
        Call(String endpoint,Session owner) { this.endpoint=endpoint; this.owner=owner; }

        Object post(byte[] body,boolean file) throws Exception {
            if (cancelled || (owner!=null && owner.expiresAt<=System.currentTimeMillis())) throw new IOException();
            HttpsURLConnection conn=(HttpsURLConnection)new URL(BASE+endpoint).openConnection();
            active=conn;
            boolean consumed=false;
            try {
                if (cancelled) throw new IOException();
                conn.setInstanceFollowRedirects(false);
                conn.setUseCaches(false);
                conn.setConnectTimeout(10000);
                conn.setReadTimeout(endpoint.equals("request")?55000:15000);
                conn.setRequestMethod("POST");
                conn.setDoOutput(true);
                conn.setRequestProperty("Content-Type","application/json; charset=utf-8");
                conn.setRequestProperty("Accept","application/json");
                // Let Android negotiate transparent gzip for JSON. Limit decoded bytes below.
                if (file) conn.setRequestProperty("Accept-Encoding","identity");
                conn.setRequestProperty("Cache-Control","no-store");
                if (owner!=null) conn.setRequestProperty("Authorization","Bearer "+owner.token);
                // Stream once. Do not let the HTTP stack buffer a replayable write.
                conn.setFixedLengthStreamingMode(body.length);
                try (OutputStream out=conn.getOutputStream()) {
                    if (cancelled) throw new IOException();
                    out.write(body);
                }
                int status=conn.getResponseCode();
                // A proxy may return HTML, an empty body or JSON for the same outage.
                if (pollRead && (status==502 || status==503 || status==504)) throw new Failure(status,TRANSIENT);
                if (status>=300 && status<400) throw new Failure(status,"账号服务地址异常，已拒绝跳转");
                if (status==404 && endpoint.equals("request")) throw new Failure(status,"电脑未分享或已离线");
                if (status==401) throw new Failure(status,owner==null?"账号或密码不正确":LOGIN);
                if (status==403 && endpoint.equals("request")) throw new Failure(status,"Mac 未允许此操作，请核对连接");
                boolean ok=status>=200 && status<300;
                String type=conn.getContentType();
                if (type==null || !"application/json".equalsIgnoreCase(type.split(";",2)[0].trim()))
                    throw new IOException();
                int max=ok?(image?WorkspaceProtocol.IMAGE_REPLY_LIMIT:endpoint.equals("request")?48*MIB:MIB):16384;
                if (conn.getContentLengthLong()>max) throw new IOException();
                try (InputStream stream=ok?conn.getInputStream():conn.getErrorStream()) {
                    if (stream==null) throw new IOException();
                    InputStream bounded=new LimitedStream(stream,max);
                    if (ok && file) return downloadBody(bounded);
                    ByteArrayOutputStream bytes=new ByteArrayOutputStream();
                    byte[] buf=new byte[8192];
                    for (int count;(count=bounded.read(buf))!=-1;) bytes.write(buf,0,count);
                    consumed=true; // EOF reached. Closing the stream releases the pooled connection.
                    JSONObject json=new JSONObject(bytes.toString("UTF-8"));
                    if (!ok || !Boolean.TRUE.equals(json.opt("ok"))) {
                        String message=json.optString("error","");
                        if (message.length()>180 || !message.matches(".*[一-龥].*") ||
                                (owner!=null && message.contains(owner.token))) message=INVALID;
                        throw new Failure(status,message);
                    }
                    return json;
                }
            } finally {
                active=null;
                if (!consumed || cancelled) conn.disconnect();
            }
        }
    }

    // Avoid building a second JSON object and byte buffer for large delivery files.
    private static byte[] downloadBody(InputStream in) throws Exception {
        try (JsonReader reader=new JsonReader(new InputStreamReader(in,UTF_8))) {
            reader.beginObject();
            boolean ok=false;
            byte[] data=null;
            while (reader.hasNext()) {
                String key=reader.nextName();
                if ("ok".equals(key) && !ok) {
                    if (!reader.nextBoolean()) throw new IOException();
                    ok=true;
                } else if ("base64".equals(key) && data==null) {
                    if (reader.peek()!=android.util.JsonToken.STRING) throw new IOException();
                    String encoded=reader.nextString();
                    if (encoded.length()>4*((16*MIB+2)/3)) throw new IOException();
                    data=Base64.getDecoder().decode(encoded);
                    if (data.length>16*MIB) throw new IOException();
                } else throw new IOException();
            }
            reader.endObject();
            if (!ok || data==null || reader.peek()!=android.util.JsonToken.END_DOCUMENT) throw new IOException();
            return data;
        }
    }

    private static final class LimitedStream extends FilterInputStream {
        int remaining;
        LimitedStream(InputStream in,int limit) { super(in); remaining=limit; }
        @Override public int read() throws IOException {
            int b=in.read();
            if (b!=-1 && --remaining<0) throw new IOException();
            return b;
        }
        @Override public int read(byte[] buf,int off,int len) throws IOException {
            int n=in.read(buf,off,Math.min(remaining+1,len));
            if (n>0 && (remaining-=n)<0) throw new IOException();
            return n;
        }
    }
}
