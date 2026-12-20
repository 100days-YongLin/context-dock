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
                        if (listing!=null) {
                            listing.countDown();
                            check(continueList.await(5,TimeUnit.SECONDS),"resume list");
                        }
                        org.json.JSONArray rows=new org.json.JSONArray();
                        for (String id:online.split(",")) if (!id.isEmpty())
                            rows.put(new JSONObject().put("id",id).put("name","Mac").put("label","demo"));
                        response=new JSONObject().put("ok",true).put("devices",rows).toString();
                    } else {
                        lastDevice=body.getString("deviceId");
                        check("request".equals(path) && ("mac".equals(lastDevice) || "replacement".equals(lastDevice)),"device binding");
                        op=body.getJSONObject("body").getString("name");
                        requestedPage=body.getJSONObject("body").getJSONObject("input").optString("pageId");
                        if (retired && "mac".equals(lastDevice)) return 404;
                        if (hold) {
                            entered.countDown();
                            check(release.await(5,TimeUnit.SECONDS),"release");
                        }
                        if (result==0) throw new IOException();
                        JSONObject snapshot=new JSONObject().put("connectionId",op.equals("mindflow.getSnapshot")?identity:null)
                            .put("activePageId",canvas)
                            .put("pages",new org.json.JSONArray().put(new JSONObject().put("id",canvas).put("title","demo")));
                        JSONObject out=new JSONObject().put("fixture",true);
                        if (op.equals("mindflow.stopNode")) out.put("snapshot",snapshot);
                        else if (!op.equals("mindflow.readChat")) out=snapshot.put("fixture",true);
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

    private void test() throws Exception {
        URL.setURLStreamHandlerFactory(protocol->!"https".equals(protocol)?null:new URLStreamHandler() {
            protected URLConnection openConnection(URL url) { return new Fake(url); }
        });
        Context ctx=getTargetContext();
        check(!ctx.getPackageName().equals("app.mindflow.mobile"),"standalone test package required");
        runOnMainSync(()->client=new CloudClient(ctx));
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
        runOnMainSync(()->{client.close(); client=new CloudClient(ctx);});
        check(client.username().equals("user.1"),"keystore restore");
        check(await(client::devices,true).getJSONArray("devices").length()==1,"device list");
        runOnMainSync(()->client.select("mac"));
        int before=total.get();
        this.<JSONObject>await(cb->client.api("unshare",null,cb),false);
        JSONObject large=new JSONObject().put("pageId","A").put("promptOverride",new String(new char[1048577]).replace('\0','a'));
        JSONObject target=new JSONObject().put("pageId","A");
        this.<JSONObject>await(cb->client.api("runNode",target,cb),false);
        check(total.get()==before,"no write before a verified snapshot");
        this.<JSONObject>await(cb->client.api("getSnapshot",null,cb),true);
        check(requestedPage.isEmpty(),"unbound initial snapshot");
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
        recovery(target);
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
        runOnMainSync(()->{client.close();client=new CloudClient(ctx);});
        check(client.username().isEmpty() && revoked.getCount()==1,"offline sign-out is local only");
        status=200;
        this.<JSONObject>await(cb->client.login("User.1",SECRET,cb),true);
        this.<JSONObject>await(cb->client.logout(cb),true);
        runOnMainSync(()->{client.close();client=new CloudClient(ctx);});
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
