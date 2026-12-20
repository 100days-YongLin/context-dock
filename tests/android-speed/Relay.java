package app.mindflow.mobile;

import java.io.*;
import java.net.URL;
import java.security.cert.Certificate;
import java.util.concurrent.*;
import java.util.concurrent.atomic.AtomicInteger;
import javax.net.ssl.HttpsURLConnection;
import org.json.*;
import static java.nio.charset.StandardCharsets.UTF_8;

/** In-process transport, never opens a socket. Only fixture login and read operations. */
final class Relay extends HttpsURLConnection {
    static int delay;
    static volatile int historyDelay;
    static volatile long requested,responded;
    static String profile,mode;
    static final AtomicInteger devices=new AtomicInteger(),snapshots=new AtomicInteger(),chats=new AtomicInteger();
    static volatile boolean hold, changed;
    static final CountDownLatch entered=new CountDownLatch(1),release=new CountDownLatch(1),late=new CountDownLatch(1);
    static volatile String error="";
    static volatile String revision="0";
    static boolean seeding,summary;
    private final ByteArrayOutputStream sent=new ByteArrayOutputStream();
    private byte[] response;
    private static final ConcurrentMap<String,byte[]> samples=new ConcurrentHashMap<>();

    static void prepare() throws Exception {
        JSONArray index=new JSONArray();
        for(int i=0;i<24;i++) {
            String key=i==0?"A":i==1?"B":"Extra"+i;
            index.put(new JSONObject().put("id",key).put("title","Canvas "+key));
        }
        for(String page:new String[]{"A","B"}) {
            JSONArray nodes=new JSONArray();
            for(int i=0;i<300;i++) nodes.put(new JSONObject().put("id","n"+i).put("title",page+" Task"+i)
                .put("runtime","direct").put("agent","codex").put("liveState","done")
                .put("parentId",i==0?"":"n"+((i-1)/4)).put("orcaSessionId",page+"-s"+i));
            if (summary) nodes.getJSONObject(0).put("lastAssistantMessage",page+" Snapshot");
            for(String version:new String[]{"0","1","2","3","late"}) {
                JSONObject canvas=new JSONObject().put("id",page).put("title","Canvas "+page+" "+version).put("nodes",nodes);
                JSONObject snap=new JSONObject().put("allPages",true).put("canvasIndex",index).put("activePageId",page)
                    .put("connectionId",new String(new char[64]).replace('\0','a')).put("pages",new JSONArray().put(canvas));
                samples.put(page+version,output(snap));
                if (page.equals("A")) {
                    JSONObject offer=new JSONObject().put("deviceId",mode.equals("wrongDevice")?"other":"mac")
                        .put("output",mode.equals("malformed")?new JSONObject().put("pages",new JSONArray()):snap);
                    samples.put("initial"+version,directory(false).put("initialSnapshot",offer).toString().getBytes(UTF_8));
                }
                if (page.equals("A") && version.equals("late")) {
                    JSONObject replacement=new JSONObject(snap.toString());
                    replacement.getJSONArray("pages").getJSONObject(0).getJSONArray("nodes")
                        .getJSONObject(0).put("orcaSessionId","replacement");
                    samples.put("replacement",output(replacement));
                }
                JSONArray entries=new JSONArray();
                for(int i=0;i<40;i++) entries.put(new JSONObject().put("ordinal",i+1).put("role","assistant")
                    .put("text",i==39?page+" Message "+version:"Fixture "+i));
                samples.put("chat"+page+version,output(new JSONObject().put("orcaSessionId",page+"-s0").put("entries",entries)));
            }
        }
    }
    private static byte[] output(JSONObject out) throws Exception {
        return new JSONObject().put("ok",true).put("output",out).toString().getBytes(UTF_8);
    }
    private static JSONObject directory(boolean multiple) throws Exception {
        JSONArray rows=new JSONArray().put(new JSONObject().put("id","mac").put("name","Demo").put("label","Fixture"));
        if (multiple) rows.put(new JSONObject().put("id","other").put("name","Second").put("label","Fixture 2"));
        return new JSONObject().put("ok",true).put("devices",rows);
    }
    private byte[] list(JSONObject body) throws Exception {
        boolean auto=devices.incrementAndGet()==1 && !profile.equals("baseline");
        if (auto ? body.length()!=1 || !Boolean.TRUE.equals(body.opt("initialSnapshot")) : body.length()!=0)
            throw new IOException("wrong devices request");
        boolean multiple=mode.equals("multiple") || mode.startsWith("journeyMulti");
        if (auto && (profile.equals("bundled") || profile.equals("journeyNew")) && !multiple && !mode.equals("fallback"))
            return samples.get("initial"+revision);
        return directory(multiple).toString().getBytes(UTF_8);
    }
    Relay(URL url) {super(url);}
    public void connect() {}
    public void disconnect() {}
    public boolean usingProxy() {return false;}
    public Certificate[] getLocalCertificates() {return null;}
    public Certificate[] getServerCertificates() {return null;}
    public String getCipherSuite() {return "fixture";}
    public OutputStream getOutputStream() {return sent;}
    public String getContentType() {return "application/json";}
    public long getContentLengthLong() {return -1;}
    public InputStream getInputStream() {return new ByteArrayInputStream(response);}
    public int getResponseCode() throws IOException {
        try {
            boolean history=false;
            String endpoint=url.getPath();
            JSONObject body=new JSONObject(sent.toString("UTF-8"));
            JSONObject reply=new JSONObject().put("ok",true);
            if (seeding && endpoint.endsWith("/login")) {
                reply.put("username","fixture").put("token","speed-only").put("expiresAt",System.currentTimeMillis()+3600000);
            } else {
                if (!"Bearer speed-only".equals(getRequestProperty("Authorization"))) throw new IOException("grant");
                if (endpoint.endsWith("/devices")) {
                    if (!"POST".equals(getRequestMethod())) throw new IOException("expected POST");
                    response=list(body);
                } else if (endpoint.endsWith("/request") && body.getString("deviceId").equals("mac")) {
                    JSONObject op=body.getJSONObject("body"),in=op.getJSONObject("input");
                    String page=in.optString("pageId","A"),version=revision;
                    switch(op.getString("name")) {
                        case "mindflow.getSnapshot":
                            snapshots.incrementAndGet();
                            if (hold && page.equals("A")) {
                                hold=false;
                                entered.countDown();
                                if (!release.await(8,TimeUnit.SECONDS)) throw new IOException("release timeout");
                                version="late";
                            }
                            response=samples.get(changed && page.equals("A")?"replacement":page+version);
                            break;
                        case "mindflow.readChat":
                            history=true;
                            requested=android.os.SystemClock.elapsedRealtime();
                            chats.incrementAndGet();
                            if (!in.getString("pageId").equals(page) || !in.getString("nodeId").equals("n0")
                                || !in.getString("expectedSessionId").equals(page+"-s0")) throw new IOException("wrong binding");
                            response=mode.equals("mismatch") && chats.get()==1
                                ? samples.get("chatB0") : samples.get("chat"+page+version);
                            break;
                        default: throw new IOException("unexpected action");
                    }
                    if (response==null) throw new IOException("wrong canvas");
                } else throw new IOException("unexpected endpoint");
            }
            android.os.SystemClock.sleep(history?historyDelay:delay);
            if (history) responded=android.os.SystemClock.elapsedRealtime();
            if (response==null) response=reply.toString().getBytes(UTF_8);
            if (response==samples.get("Alate") && response!=null) late.countDown();
            return 200;
        } catch (Exception e) {
            error=e.toString();
            throw new IOException(e);
        }
    }
}
