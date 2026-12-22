package app.mindflow.mobile;

import android.app.Instrumentation;
import android.content.Context;
import android.os.Bundle;
import android.os.Looper;
import org.json.JSONObject;

import java.io.*;
import java.net.*;
import java.security.cert.Certificate;
import java.util.concurrent.*;
import java.util.concurrent.atomic.AtomicInteger;
import javax.net.ssl.HttpsURLConnection;
import static java.nio.charset.StandardCharsets.UTF_8;

// Standalone instrumentation for a disposable test APK with no INTERNET permission.
// Never run in a user's app process: the URL handler and test grant are process-local.
public final class CloudClientTest extends Instrumentation {
    private static final String SECRET=" padded fixture ";
    private static volatile String expectedPassword=SECRET;
    private static final String TOKEN="fixture-token-never-written-in-clear";
    private static final String BASE="https://teuriwrjljmy.sealoshzh.site/mindflow/";
    private static final AtomicInteger total=new AtomicInteger();
    private static final CountDownLatch revoked=new CountDownLatch(1);
    private static final CountDownLatch entered=new CountDownLatch(1),release=new CountDownLatch(1);
    private static volatile int status=200;
    private static volatile boolean hold;
    private static volatile String op,canvas="A",requestedPage;
    private static final String PIN=new String(new char[64]).replace('\0','a');
    private static volatile String identity=PIN,online="mac",lastDevice="";
    private static volatile boolean retired;
    private static volatile String directory;
    private static volatile org.json.JSONArray groups;
    private static volatile JSONObject initial;
    private static volatile boolean requestedInitial;
    private static volatile int sampleDelay;
    private static final CountDownLatch oldChat=new CountDownLatch(1),finishChat=new CountDownLatch(1),
        chatSent=new CountDownLatch(1);
    private static volatile boolean delayChat,delayOverview;
    private static final CountDownLatch overviewStarted=new CountDownLatch(1),releaseOverview=new CountDownLatch(1);
    private static volatile CountDownLatch listing,continueList;
    private CloudClient client;

    private static void check(boolean value,String message) {
        if (!value) throw new AssertionError(message);
    }

    private static final class Fake extends HttpsURLConnection {
        final ByteArrayOutputStream sent=new ByteArrayOutputStream();
        final String path;
        final int result;
        String response="{\"ok\":true}";
        Fake(URL url) {
            super(url);
            check(url.toString().startsWith(BASE),"fixed origin");
            path=url.toString().substring(BASE.length());
            result=status;
        }
        public void connect() {}
        public void disconnect() {}
        public boolean usingProxy() { return false; }
        public Certificate[] getLocalCertificates() { return null; }
        public Certificate[] getServerCertificates() { return null; }
        public String getCipherSuite() { return "fixture"; }
        public OutputStream getOutputStream() { return sent; }
        public int getResponseCode() throws IOException {
            total.incrementAndGet();
            check(!getInstanceFollowRedirects() && !getUseCaches() && "POST".equals(getRequestMethod()),"POST policy");
            check(fixedContentLength==sent.size(),"fixed request length");
            check(getRequestProperty("Content-Type").startsWith("application/json"),"JSON");
            String auth=getRequestProperty("Authorization");
            try {
                if (sampleDelay>0) Thread.sleep(sampleDelay);
                JSONObject body=new JSONObject(sent.toString("UTF-8"));
                if ("login".equals(path)) {
                    check(auth==null && body.getString("password").equals(expectedPassword),"password unchanged");
                    response=new JSONObject().put("ok",true).put("username","user.1").put("token",TOKEN)
                        .put("expiresAt",System.currentTimeMillis()+600000).toString();
                } else {
                    check(("Bearer "+TOKEN).equals(auth),"bearer");
                    if ("logout".equals(path)) {
                        if (result==0) throw new IOException();
                        revoked.countDown();
                    }
                    else if ("devices".equals(path)) {
                        requestedInitial=Boolean.TRUE.equals(body.opt("initialSnapshot"));
                        check(body.length()==(requestedInitial?1:0),"only a boolean opt-in");
                        check(getReadTimeout()>=15000,"allow relay snapshot deadline");
                        if (listing!=null) {
                            listing.countDown();
                            check(continueList.await(5,TimeUnit.SECONDS),"resume list");
                        }
                        org.json.JSONArray rows=new org.json.JSONArray();
                        for (String id:online.split(",")) if (!id.isEmpty())
                            rows.put(new JSONObject().put("id",id).put("name","Mac").put("label","demo"));
                        response=new JSONObject().put("ok",true).put("devices",rows)
                            .put("initialSnapshot",initial).toString();
                    } else {
                        lastDevice=body.getString("deviceId");
                        check("request".equals(path) && ("mac".equals(lastDevice) || "replacement".equals(lastDevice)),"device binding");
                        op=body.getJSONObject("body").getString("name");
                        requestedPage=body.getJSONObject("body").getJSONObject("input").optString("pageId");
                        if (retired && "mac".equals(lastDevice)) return 404;
                        if (delayOverview && op.equals("mindflow.getSnapshot")) {
                            overviewStarted.countDown();
                            check(releaseOverview.await(5,TimeUnit.SECONDS),"release poll");
                            return 401;
                        }
                        if (delayChat && op.equals("mindflow.readChat")) {
                            oldChat.countDown();
                            check(finishChat.await(5,TimeUnit.SECONDS),"release old page");
                            chatSent.countDown();
                            return 401;
                        }
                        if (hold) {
                            entered.countDown();
                            check(release.await(5,TimeUnit.SECONDS),"release");
                        }
                        if (result==0) throw new IOException();
                        JSONObject snapshot=new JSONObject();
                        String active=canvas;
                        if (directory!=null) {
                            String[] ids=directory.split(",");
                            active=ids[0];
                            org.json.JSONArray index=new org.json.JSONArray();
                            for (String id:ids) {
                                index.put(new JSONObject().put("id",id).put("title","same"));
                                if (requestedPage.equals(id)) active=id;
                            }
                            if (op.equals("mindflow.getSnapshot"))
                                snapshot.put("allPages",true).put("canvasIndex",index).put("canvasGroups",groups);
                            else if (op.equals("mindflow.stopNode"))
                                snapshot.put("allPages",true).put("canvasIndex",new org.json.JSONArray()
                                    .put(new JSONObject().put("id","foreign").put("title","other")))
                                    .put("canvasGroups",new org.json.JSONArray());
                        }
                        JSONObject task=new JSONObject().put("id","n").put("orcaSessionId","s")
                            .put("runtime","direct").put("lastAssistantMessage","fixture-"+active);
                        snapshot.put("connectionId",op.equals("mindflow.getSnapshot")?identity:null)
                            .put("activePageId",active)
                            .put("pages",new org.json.JSONArray().put(new JSONObject().put("id",active).put("title","demo")
                                .put("nodes",new org.json.JSONArray().put(task))));
                        JSONObject out=new JSONObject().put("fixture",true);
                        if (op.equals("mindflow.stopNode")) out.put("snapshot",snapshot);
                        else if (!op.equals("mindflow.readChat")) out=snapshot.put("fixture",true);
                        else out.put("orcaSessionId","s").put("entries",new org.json.JSONArray()
                            .put(new JSONObject().put("role","assistant").put("text","fresh fixture")));
                        response=op.equals("mindflow.claimDelivery")?"{\"ok\":true,\"base64\":\"YWJj\"}":
                            new JSONObject().put("ok",true).put("output",out).toString();
                    }
                }
            } catch (Exception e) { throw new IOException(); }
            return result;
        }
        public String getContentType() { return "application/json"; }
        public long getContentLengthLong() { return -1; }
        public InputStream getInputStream() { return new ByteArrayInputStream(response.getBytes(UTF_8)); }
    }

    private interface Invoke<T> { void run(LanClient.Callback<T> cb); }
    private <T> T await(Invoke<T> action,boolean success) throws Exception {
        CompletableFuture<T> result=new CompletableFuture<>();
        runOnMainSync(()->action.run((value,error)->{
            if (Looper.myLooper()!=Looper.getMainLooper() || (error==null)!=success)
                result.completeExceptionally(new AssertionError("unexpected callback"));
            else result.complete(value);
        }));
        return result.get(8,TimeUnit.SECONDS);
    }

    private void snapshot(boolean success) throws Exception {
        this.<JSONObject>await(cb->client.api("getSnapshot",null,cb),success);
    }

    private void firstRead(boolean auto,String selected,boolean reuse) throws Exception {
        int before=total.get();
        JSONObject output=this.<JSONObject>await(cb->{
            client.select("");
            client.listDevices(auto,(list,error)->{
                check(error==null && !list.has("initialSnapshot"),"directory must not expose a snapshot");
                client.select(selected);
                client.api("getSnapshot",new JSONObject(),cb);
            });
        },true);
        check(requestedInitial==auto && output.optBoolean("bundled")==reuse,"wrong initial response");
        check(total.get()==before+(reuse?1:2),"unexpected startup round trip");
    }

    private void initialSnapshots() throws Exception {
        JSONObject page=new JSONObject().put("id","A").put("title","mock");
        JSONObject view=new JSONObject().put("bundled",true).put("connectionId",PIN)
            .put("activePageId","A").put("pages",new org.json.JSONArray().put(page))
            .put("allPages",true).put("canvasIndex",new org.json.JSONArray().put(page));
        initial=new JSONObject().put("deviceId","mac").put("output",view);
        firstRead(true,"mac",true);
        check(client.pinnedWorkspace(),"initial snapshot pins connection");
        directory="A,B";
        snapshot(true);
        check("A".equals(requestedPage),"next snapshot goes to the server with the bound page");
        directory=null;
        firstRead(false,"mac",false);
        firstRead(true,"replacement",false);
        online="mac,replacement";
        firstRead(true,"mac",false);
        online="mac";
        initial.put("deviceId","replacement");
        firstRead(true,"mac",false);
        initial.put("deviceId","mac");
        view.put("activePageId","B");
        firstRead(true,"mac",false);
        view.put("activePageId","A").put("connectionId","invalid");
        firstRead(true,"mac",false);
        view.put("connectionId",PIN);
        runOnMainSync(()->client.select(""));
        this.<JSONObject>await(cb->client.listDevices(true,cb),true);
        int before=total.get();
        runOnMainSync(()->client.select("mac"));
        snapshot(true);
        check(total.get()==before+1,"cannot use an offer after its callback");
        AtomicInteger stale=new AtomicInteger();
        this.<JSONObject>await(cb->{
            client.select("");
            client.listDevices(true,(list,error)->{
                client.select("mac");
                client.api("getSnapshot",null,(v,e)->stale.incrementAndGet());
                client.pauseWorkspace();
                client.select("");
                cb.complete(list,error);
            });
        },true);
        firstRead(true,"mac",true);
        check(stale.get()==0,"paused workspace received old initial snapshot");
        initial=null;
        firstRead(true,"mac",false); // Older relay or optional read timed out.
        runOnMainSync(()->client.select(""));
    }

    private void preferredStartup(Context ctx) throws Exception {
        android.content.SharedPreferences prefs=ctx.getSharedPreferences("app.mindflow.mobile.cloud.v1",0);
        check(client.preferredDevice()==null,"automatic entry must not authorize future multi-device selection");
        online="replacement,mac";
        sampleDelay=180;
        int before=total.get();
        long start=System.nanoTime();
        JSONObject list=this.<JSONObject>await(cb->client.listDevices(true,cb),true);
        check(list.getJSONArray("devices").length()==2,"old relay directory");
        runOnMainSync(()->check(client.enterWorkspace("mac",true),"manual choice"));
        snapshot(true);
        long first=System.nanoTime()-start;
        check(total.get()==before+2,"first selection uses directory plus snapshot");
        JSONObject target=new JSONObject().put("pageId","A").put("nodeId","n").put("expectedSessionId","s");
        this.<JSONObject>await(cb->client.api("readChat",target,cb),true);
        long firstChat=System.nanoTime()-start;
        check(total.get()==before+3,"one fresh history after explicit entry");
        long end=System.nanoTime()+TimeUnit.SECONDS.toNanos(5);
        while (prefs.contains("choosing") && System.nanoTime()<end) Thread.sleep(10);
        String stored=prefs.getString("grant","");
        check(!stored.isEmpty() && !stored.contains(PIN) && !stored.contains("fixture-A") &&
            !stored.contains(TOKEN) && !prefs.contains("choosing"),"encrypted choice");
        reopen(ctx);
        before=total.get();
        start=System.nanoTime();
        runOnMainSync(()->{
            CloudDevice last=client.preferredDevice();
            check(last!=null && last.id.equals("mac"),"restore exact ID");
            check(!client.enterWorkspace("replacement",false),"no other device on resume");
            check(client.enterWorkspace(last.id,false),"start preferred");
        });
        snapshot(true);
        long restored=System.nanoTime()-start;
        check(total.get()==before+1 && lastDevice.equals("mac") && requestedPage.isEmpty()
            && "mindflow.getSnapshot".equals(op) && client.pinnedWorkspace(),"only one verified probe");
        JSONObject chat=this.<JSONObject>await(cb->client.api("readChat",target,cb),true);
        long restoredChat=System.nanoTime()-start;
        sampleDelay=0;
        check(total.get()==before+2 && chat.getString("orcaSessionId").equals("s")
            && chat.getJSONArray("entries").getJSONObject(0).getString("text").equals("fresh fixture"),
            "verified startup then exactly one fresh read");
        System.out.println("directory+snapshot ms="+first/1e6+" preferred ms="+restored/1e6+
            " with chat ms="+firstChat/1e6+" preferred with chat ms="+restoredChat/1e6);
        runOnMainSync(()->client.select(""));
        await(client::devices,true);
        check(!requestedInitial && !client.hasSelection(),"back stays in device list");
        // No read failure may authorize a new device or trigger an implicit write.
        for (int temporary:new int[]{502,503,504}) {
            runOnMainSync(()->check(client.enterWorkspace("mac",false),"restore preference"));
            before=total.get();
            status=temporary;
            snapshot(false);
            check(client.hasSelection() && !client.pinnedWorkspace() && total.get()==before+1
                && "mac".equals(lastDevice),"transient restore retained only the unverified choice");
            status=200;
            snapshot(true);
            check(client.pinnedWorkspace() && "mac".equals(lastDevice),"verify original device on retry");
            Object key=client.workspaceKey();
            runOnMainSync(()->check(client.holdVerifiedView(key,"A"),"read-only grace"));
            before=total.get();
            this.<JSONObject>await(cb->client.api("runNode",target,cb),false);
            this.<byte[]>await(cb->client.download(target,cb),false);
            check(total.get()==before,"no sends or claims during grace");
            snapshot(true);
            this.<JSONObject>await(cb->client.api("runNode",target,cb),false);
            check(total.get()==before+1,"snapshot alone cannot unblock");
            runOnMainSync(()->check(client.verifyView(key,"A"),"verified screen"));
            runOnMainSync(()->client.select(""));
        }
        directory="A,B";
        runOnMainSync(()->check(client.enterWorkspace("mac",false),"scope probe"));
        snapshot(false);
        check(!client.hasSelection(),"matching ID and pin cannot expand the scope");
        directory=null;
        for (String changed:new String[]{PIN.replace('a','b'),null,PIN}) {
            identity=changed;
            retired=PIN.equals(changed);
            online="replacement";
            before=total.get();
            runOnMainSync(()->check(client.enterWorkspace("mac",false),"read original share only"));
            snapshot(false);
            check(!client.hasSelection() && total.get()==before+1 && lastDevice.equals("mac"),
                "missing, replaced or offline device cannot fall through to a different device");
        }
        retired=false;
        online="mac";
        identity=null;
        runOnMainSync(()->check(client.enterWorkspace("replacement",true),"new explicit choice"));
        snapshot(true);
        reopen(ctx);
        check(client.preferredDevice()==CloudDevice.MANUAL,"legacy device supersedes prior preference safely");
        identity=PIN;
        this.<JSONObject>await(cb->client.login("User.1",SECRET,cb),true);
        reopen(ctx);
        check(client.preferredDevice()==null,"new login clears previous choice");
    }

    private void bindOriginal(String pin) throws Exception {
        identity=pin;
        retired=false;
        canvas="A";
        runOnMainSync(()->client.select("mac"));
        snapshot(true);
        retired=true;
        online="replacement";
    }

    private void recovery(JSONObject target) throws Exception {
        bindOriginal(PIN);
        int before=total.get();
        this.<JSONObject>await(cb->client.api("runNode",target,cb),false);
        check(total.get()==before+1 && op.equals("mindflow.runNode"),"no automatic write retry");
        CountDownLatch superseded=new CountDownLatch(1);
        runOnMainSync(()->client.api("getSnapshot",null,()->{
            superseded.countDown();
            return false;
        },(x,e)->{ throw new AssertionError("superseded callback"); }));
        check(superseded.await(5,TimeUnit.SECONDS),"superseded read ended");
        runOnMainSync(()->{});
        check(total.get()==before+2,"stale snapshot cannot start migration");
        online="";
        snapshot(false);
        check(client.hasSelection(),"no candidates keeps masked selection");
        online="replacement";
        before=total.get();
        snapshot(true);
        check(total.get()==before+3 && lastDevice.equals("replacement") && requestedPage.isEmpty()
            && op.equals("mindflow.getSnapshot"),"one read-only probe without old page data");
        this.<JSONObject>await(cb->client.api("readChat",target,cb),true);
        check(lastDevice.equals("replacement") && requestedPage.equals("A"),"read on verified replacement");

        bindOriginal(PIN);
        online="one,two";
        before=total.get();
        snapshot(false);
        check(total.get()==before+2 && !client.hasSelection(),"never probe multiple computers");
        for (String wrong:new String[]{null,PIN.toUpperCase(),PIN.substring(1),"b"+PIN.substring(1)}) {
            bindOriginal(PIN);
            identity=wrong;
            snapshot(false);
            check(!client.hasSelection(),"reject missing or different identity");
        }
        bindOriginal(PIN);
        canvas="B";
        snapshot(false);
        check(!client.hasSelection(),"same identity cannot change page");
        bindOriginal(null);
        identity=PIN;
        before=total.get();
        snapshot(false);
        check(total.get()==before+1 && !client.hasSelection(),"legacy never migrates");

        bindOriginal(PIN);
        listing=new CountDownLatch(1);
        continueList=new CountDownLatch(1);
        AtomicInteger stale=new AtomicInteger();
        runOnMainSync(()->client.api("getSnapshot",null,(x,e)->stale.incrementAndGet()));
        check(listing.await(5,TimeUnit.SECONDS),"recovery device refresh started");
        runOnMainSync(client::pauseWorkspace);
        before=total.get();
        continueList.countDown();
        snapshot(false);
        this.<JSONObject>await(cb->client.api("stopNode",target,cb),false);
        check(total.get()==before && stale.get()==0,"no candidate or actions while paused");
        listing=null;
        runOnMainSync(client::resumeWorkspace);
        snapshot(true);
        check(lastDevice.equals("replacement") && stale.get()==0,"foreground revalidates from scratch");
        bindOriginal(PIN);
        retired=false;
        online="mac";
    }

    private void allCanvases(JSONObject a) throws Exception {
        int before=total.get();
        this.<JSONObject>await(cb->client.switchCanvas("B",cb),false);
        check(total.get()==before,"single canvas cannot switch");
        directory="A,B";
        snapshot(false);
        check(!client.hasSelection(),"old session cannot expand its scope");
        runOnMainSync(()->client.select("mac"));
        JSONObject initialPage=this.<JSONObject>await(cb->client.api("getSnapshot",null,cb),true)
            .getJSONArray("pages").getJSONObject(0);
        JSONObject initialTask=initialPage.getJSONArray("nodes").getJSONObject(0);
        check("demo".equals(initialPage.getString("title")),"legacy flat index must preserve the page title");
        check(requestedPage.isEmpty(),"initial snapshot uses desktop preference");
        before=total.get();
        runOnMainSync(()->check(client.preview(initialPage,initialTask)!=null,"verified snapshot preview"));
        this.<JSONObject>await(cb->client.switchCanvas("unknown",cb),false);
        JSONObject b=new JSONObject().put("pageId","B");
        this.<JSONObject>await(cb->client.api("getSnapshot",b,cb),false);
        check(total.get()==before,"only known IDs through switchCanvas");

        runOnMainSync(client::pauseWorkspace);
        runOnMainSync(()->check(client.preview(initialPage,initialTask)==null,"no preview after pause"));
        this.<JSONObject>await(cb->client.switchCanvas("B",cb),false);
        check(total.get()==before,"no switching while paused");
        runOnMainSync(client::resumeWorkspace);
        status=0;
        this.<JSONObject>await(cb->client.switchCanvas("B",cb),false);
        status=200;
        snapshot(true);
        check(requestedPage.equals("A"),"failed switch keeps the old pin");

        AtomicInteger stale=new AtomicInteger();
        delayChat=true;
        runOnMainSync(()->client.api("readChat",a,(v,e)->stale.incrementAndGet()));
        check(oldChat.await(5,TimeUnit.SECONDS),"old chat started");
        runOnMainSync(()->check(!client.supersedeOverview(),"cannot cancel a chat as an overview"));
        groups=new org.json.JSONArray()
            .put(new JSONObject().put("id","g1").put("title","组一").put("pageIds",new org.json.JSONArray().put("A")))
            .put(new JSONObject().put("id","g2").put("title","组二").put("pageIds",new org.json.JSONArray().put("B")));
        JSONObject switched=this.<JSONObject>await(cb->client.switchCanvas("B",cb),true);
        check(groups.toString().equals(switched.getJSONArray("canvasGroups").toString()),"group order on switch");
        JSONObject replacement=switched.getJSONArray("pages").getJSONObject(0);
        runOnMainSync(()->{
            check(client.preview(initialPage,initialTask)==null,"old page rejected even with matching node/session IDs");
            JSONObject preview=client.preview(replacement,replacement.optJSONArray("nodes").optJSONObject(0));
            check(preview!=null && preview.toString().contains("fixture-B"),"preview from selected canvas only");
        });
        check(switched.getString("activePageId").equals("B") && requestedPage.equals("B"),"same-title switch");
        delayChat=false;
        finishChat.countDown();
        check(chatSent.await(5,TimeUnit.SECONDS),"late reply");
        snapshot(true);
        check(requestedPage.equals("B") && stale.get()==0 && !client.username().isEmpty(),"ignore old 401");
        before=total.get();
        for (String op:new String[]{"readChat","runNode","stopNode"})
            this.<JSONObject>await(cb->client.api(op,a,cb),false);
        this.<byte[]>await(cb->client.download(a,cb),false);
        check(total.get()==before,"old canvas cannot send, stop, read or claim files");
        String pinned=switched.getJSONArray("canvasIndex").toString();
        org.json.JSONArray tabs=CanvasDirectory.tabs(switched.getJSONArray("canvasIndex"),switched.getJSONArray("canvasGroups"));
        check("g2".equals(tabs.getJSONObject(1).getString("groupId"))
            && "组二".equals(tabs.getJSONObject(1).getString("groupTitle"))
            && "B".equals(tabs.getJSONObject(1).getString("id"))
            && switched.getJSONArray("canvasIndex").getJSONObject(1).length()==2,"separate tab projection");
        AtomicInteger protectedCalls=new AtomicInteger();
        JSONObject receipt=this.<JSONObject>await(cb->{
            client.api("runNode",b,cb);
            client.switchCanvas("A",(v,e)->{ if (v==null && e!=null) protectedCalls.incrementAndGet(); });
        },true);
        check(!receipt.has("allPages") && !receipt.has("canvasIndex") && !receipt.has("canvasGroups")
            && "same".equals(receipt.getJSONArray("pages").getJSONObject(0).getString("title")),"write keeps aliases");
        JSONObject stopped=this.<JSONObject>await(cb->client.api("stopNode",b,cb),true).getJSONObject("snapshot");
        check(!stopped.has("allPages") && !stopped.has("canvasIndex") && !stopped.has("canvasGroups")
            && pinned.equals(switched.getJSONArray("canvasIndex").toString())
            && groups.toString().equals(switched.getJSONArray("canvasGroups").toString()),
            "nested receipt cannot replace the verified directory");
        this.<byte[]>await(cb->{
            client.download(b,cb);
            client.switchCanvas("A",(v,e)->{ if (v==null && e!=null) protectedCalls.incrementAndGet(); });
        },true);
        waitForIdleSync();
        check(protectedCalls.get()==2 && requestedPage.equals("B"),"switch cannot cancel write or download");
        this.<JSONObject>await(cb->client.switchCanvas("foreign",cb),false);
        for (String bad:new String[]{"foreign","A",""}) {
            groups.getJSONObject(1).put("pageIds",bad.isEmpty()?new org.json.JSONArray():new org.json.JSONArray().put(bad));
            JSONObject flat=this.<JSONObject>await(cb->client.api("getSnapshot",null,cb),true);
            check(!flat.has("canvasGroups") && pinned.equals(flat.getJSONArray("canvasIndex").toString())
                && "demo".equals(flat.getJSONArray("pages").getJSONObject(0).getString("title")),
                "invalid partition must fall back to the authorized index");
        }
        groups=null;
        JSONObject legacy=this.<JSONObject>await(cb->client.api("stopNode",b,cb),true).getJSONObject("snapshot");
        check(!legacy.has("canvasGroups") && "demo".equals(legacy.getJSONArray("pages").getJSONObject(0).getString("title")),
            "flat receipt must preserve its title and cannot resurrect obsolete groups");

        retired=true;
        online="replacement";
        snapshot(true);
        check(lastDevice.equals("replacement") && requestedPage.equals("B"),"reconnect to B, not preferred A");
        directory="A,B,C";
        snapshot(true);
        this.<JSONObject>await(cb->client.switchCanvas("C",cb),true);
        check(requestedPage.equals("C"),"new canvas available after refresh");
        directory="A,B";
        snapshot(false);
        check(!client.hasSelection(),"deleted page cannot fall back to A");

        retired=false;
        runOnMainSync(()->client.select("mac"));
        snapshot(true);
        directory="A";
        this.<JSONObject>await(cb->client.switchCanvas("B",cb),false);
        check(!client.hasSelection(),"deleted switch target requires re-entry");
        directory="A,B";
        runOnMainSync(()->client.select("mac"));
        snapshot(true);
        retired=true;
        this.<JSONObject>await(cb->client.switchCanvas("B",cb),true);
        check(lastDevice.equals("replacement") && requestedPage.equals("B"),"rotation during switch");
        identity="b"+PIN.substring(1);
        this.<JSONObject>await(cb->client.switchCanvas("A",cb),false);
        check(!client.hasSelection(),"connection identity cannot change on switch");
        identity=PIN;
        retired=false;
        runOnMainSync(()->client.select("mac"));
        directory="A,B,B";
        snapshot(false);
        check(!client.hasSelection(),"duplicate IDs rejected");
        directory=null;
        retired=false;
        online="mac";
        runOnMainSync(()->client.select("mac"));
        snapshot(true);
    }

    private void reopen(Context ctx) throws Exception {
        CountDownLatch ready=new CountDownLatch(1);
        runOnMainSync(()->{
            if (client!=null) client.close();
            client=new CloudClient(ctx);
            check(client.awaitingRestore(ready::countDown),"restore must yield the main thread");
        });
        check(ready.await(5,TimeUnit.SECONDS),"restore callback");
    }

    private void test() throws Exception {
        URL.setURLStreamHandlerFactory(protocol->!"https".equals(protocol)?null:new URLStreamHandler() {
            protected URLConnection openConnection(URL url) { return new Fake(url); }
        });
        org.json.JSONArray rows=new org.json.JSONArray("[{\"id\":1,\"text\":\"hello\"}]");
        org.json.JSONArray copy=new org.json.JSONArray(rows.toString());
        check(WorkspaceProtocol.sameRows(rows,copy),"equal projection");
        copy.getJSONObject(0).put("text","new");
        check(!WorkspaceProtocol.sameRows(rows,copy),"updated message");
        check(!WorkspaceProtocol.sameRows(rows,new org.json.JSONArray()),"removed row");
        Context ctx=getTargetContext();
        check(!ctx.getPackageName().equals("app.mindflow.mobile"),"standalone test package required");
        reopen(ctx);
        this.<JSONObject>await(cb->client.register("User.1",SECRET,cb),false);
        this.<JSONObject>await(cb->client.login("x",SECRET,cb),false);
        check(total.get()==0,"Mac-only registration and input validation");
        StringBuilder max=new StringBuilder();
        for (int i=0;i<128;i++) max.appendCodePoint(0x1F642);
        for (String invalid:new String[]{"12345","1234🙂",max+"🙂"}) {
            this.<JSONObject>await(cb->client.login("User.1",invalid,cb),false);
            check(total.get()==0,"invalid password rejected before transport");
        }
        for (String valid:new String[]{"123456","12345🙂"," 1234 ",max.toString()}) {
            expectedPassword=valid;
            int prior=total.get();
            this.<JSONObject>await(cb->client.login("User.1",valid,cb),true);
            check(total.get()==prior+1,"valid password sent once");
        }
        expectedPassword=SECRET;
        JSONObject info=this.<JSONObject>await(cb->client.login("User.1",SECRET,cb),true);
        check(!info.has("token") && info.getString("username").equals("user.1"),"redacted login");
        String saved=ctx.getSharedPreferences("app.mindflow.mobile.cloud.v1",0).getString("grant","");
        check(!saved.isEmpty() && !saved.contains(TOKEN) && !saved.contains(SECRET) && !saved.contains("user.1"),"encrypted");
        reopen(ctx);
        check(client.username().equals("user.1"),"keystore restore");
        check(await(client::devices,true).getJSONArray("devices").length()==1 && !requestedInitial,"device list");
        initialSnapshots();
        preferredStartup(ctx);
        runOnMainSync(()->client.select("mac"));
        int before=total.get();
        this.<JSONObject>await(cb->client.api("unshare",null,cb),false);
        JSONObject large=new JSONObject().put("pageId","A").put("promptOverride",new String(new char[1048577]).replace('\0','a'));
        JSONObject target=new JSONObject().put("pageId","A");
        this.<JSONObject>await(cb->client.api("runNode",target,cb),false);
        check(total.get()==before,"no write before a verified snapshot");
        this.<JSONObject>await(cb->client.api("getSnapshot",null,cb),true);
        check(requestedPage.isEmpty(),"unbound initial snapshot");
        AtomicInteger ignored=new AtomicInteger();
        delayOverview=true;
        runOnMainSync(()->client.api("getSnapshot",null,(v,e)->ignored.incrementAndGet()));
        check(overviewStarted.await(5,TimeUnit.SECONDS),"overview in flight");
        runOnMainSync(()->check(client.supersedeOverview() && !client.supersedeOverview(),"only one pending snapshot"));
        delayOverview=false;
        try { this.<JSONObject>await(cb->client.api("readChat",target,cb),true); }
        finally { releaseOverview.countDown(); }
        snapshot(true);
        check(ignored.get()==0 && client.hasSelection(),"superseded poll ignored without losing selection");
        before=total.get();
        this.<JSONObject>await(cb->client.api("runNode",large,cb),false);
        check(total.get()==before,"allowlist and size limit");
        for (String name:new String[]{"getSnapshot","readChat","runNode","stopNode"}) {
            JSONObject output=this.<JSONObject>await(cb->client.api(name,name.equals("getSnapshot")?new JSONObject():target,cb),true);
            check(output.getBoolean("fixture") && op.equals("mindflow."+name),"projection");
        }
        byte[] file=this.<byte[]>await(cb->client.download(target,cb),true);
        check("abc".equals(new String(file,UTF_8)),"download");
        before=total.get();
        status=307;
        this.<JSONObject>await(cb->client.api("runNode",target,cb),false);
        check(total.get()==before+1,"redirect not followed and write not replayed");
        status=0;
        this.<JSONObject>await(cb->client.api("getSnapshot",null,cb),false);
        check(requestedPage.equals("A") && client.hasSelection(),"outage keeps original canvas");
        status=200;
        this.<JSONObject>await(cb->client.api("getSnapshot",null,cb),true);
        check(requestedPage.equals("A"),"same canvas reconnect");
        JSONObject wrong=new JSONObject().put("pageId","B");
        before=total.get();
        for (String name:new String[]{"getSnapshot","readChat","runNode","stopNode"})
            this.<JSONObject>await(cb->client.api(name,wrong,cb),false);
        this.<byte[]>await(cb->client.download(wrong,cb),false);
        check(total.get()==before,"foreign page blocked locally");
        before=total.get();
        this.<JSONObject>await(cb->{
            client.api("runNode",target,cb);
            check(!client.supersedeOverview(),"never cancel a write");
        },true);
        check(total.get()==before+1,"one write");
        recovery(target);
        allCanvases(target);
        canvas="B";
        this.<JSONObject>await(cb->client.api("getSnapshot",null,cb),false);
        check(!client.hasSelection() && requestedPage.equals("A"),"same label and device cannot replace page");
        before=total.get();
        this.<JSONObject>await(cb->client.api("runNode",target,cb),false);
        this.<byte[]>await(cb->client.download(target,cb),false);
        check(total.get()==before,"old drafts and files cannot follow a changed page");
        runOnMainSync(()->client.select("mac"));
        this.<JSONObject>await(cb->client.api("getSnapshot",null,cb),true);
        check(requestedPage.isEmpty() && client.hasSelection(),"explicit reselection allows a different canvas");
        status=401;
        hold=true;
        AtomicInteger stale=new AtomicInteger();
        runOnMainSync(()->client.api("getSnapshot",null,(x,e)->stale.incrementAndGet()));
        check(entered.await(5,TimeUnit.SECONDS),"request started");
        runOnMainSync(()->client.select("other"));
        hold=false;
        release.countDown();
        status=200;
        await(client::devices,true);
        check(stale.get()==0 && !client.username().isEmpty(),"stale 401 discarded");
        status=401;
        await(client::devices,false);
        check(client.username().isEmpty(),"401 cleared");
        status=200;
        this.<JSONObject>await(cb->client.login("User.1",SECRET,cb),true);
        status=0;
        this.<JSONObject>await(cb->client.logout(cb),false);
        reopen(ctx);
        check(client.username().isEmpty() && revoked.getCount()==1,"offline sign-out is local only");
        status=200;
        this.<JSONObject>await(cb->client.login("User.1",SECRET,cb),true);
        this.<JSONObject>await(cb->client.logout(cb),true);
        reopen(ctx);
        check(revoked.await(5,TimeUnit.SECONDS) && client.username().isEmpty(),"logout revoked and removed");
    }

    @Override public void onCreate(Bundle args) { super.onCreate(args); start(); }
    @Override public void onStart() {
        Bundle result=new Bundle();
        int code=0;
        try { test();result.putString("result","CloudClientTest passed");code=-1; }
        catch (Throwable t) {
            result.putString("result","Failed "+t.getClass().getSimpleName()+" at "+t.getStackTrace()[0]);
        } finally {
            runOnMainSync(()->{if (client!=null) client.close();});
            finish(code,result);
        }
    }
}
