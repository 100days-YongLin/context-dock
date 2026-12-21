package app.mindflow.mobile;

import android.os.SystemClock;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import org.json.JSONObject;
import static app.mindflow.mobile.WorkspaceProtocol.*;

/** Host-only LAN transport. Hold the image pool full while polling history and the snapshot. */
public final class ImageBench extends LanBench {
    private JSONObject page,node;
    private int images,failures;
    private boolean fresh,older,photo;
    private static final String TOKEN="older-page_12345";
    private final CountDownLatch entered=new CountDownLatch(2), release=new CountDownLatch(1);
    private static final String ID="ab".repeat(32);
    private static final String PIXEL="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

    @Override public void onState(String state,String msg,String code,String fp,long ms) {
        if (state.equals("ready")) snapshot();
    }

    private void snapshot() {
        client.api("getSnapshot",new JSONObject(),(snap,error)->{
            if (error!=null) throw new AssertionError("snapshot blocked");
            page=array(snap,"pages").optJSONObject(0);
            node=array(page,"nodes").optJSONObject(0);
        });
    }

    private LanTransport.Reply fetch(JSONObject in) {
        try {
            if (in.length()!=4 || !ID.equals(in.opt("imageId")) || !"p".equals(in.opt("pageId"))
                || !"s".equals(in.opt("expectedSessionId")) || !"n".equals(in.opt("nodeId")))
                throw new AssertionError("incorrect image binding");
            entered.countDown();
            if (!release.await(5,TimeUnit.SECONDS)) throw new AssertionError("refresh blocked");
            LanTransport.Reply reply=new LanTransport.Reply();
            reply.body=new JSONObject().put("remainingMs",55000).put("output",new JSONObject()
                .put("pageId","p").put("nodeId","n").put("orcaSessionId","s").put("imageId",ID).put("dataUrl",PIXEL));
            return reply;
        } catch (Exception invalid) { throw new AssertionError(invalid); }
    }

    private void verify() throws Exception {
        LanTransport.delay=20;
        LanTransport.imageReply=this::fetch;
        set("target",new LanClient.Peer("demo","fixture",new LanDiscovery.Link(),null,1,false));
        set("session","fixture");
        set("deadline",SystemClock.elapsedRealtime()+60000);
        try {
            client.start();
            while (page==null) drain();
            JSONObject first=page;
            for (int i=0;i<4;i++) {
                JSONObject input=imageRequest(page,node,ID);
                client.api("readChat",input,(out,error)->{
                    if (error!=null || !PIXEL.equals(str(out,"dataUrl"))) throw new AssertionError("missing image");
                    images++;
                });
                input.put("imageId","different");
            }
            if (!entered.await(3,TimeUnit.SECONDS)) throw new AssertionError("no concurrent images");
            snapshot();
            while (first==page) drain();
            client.api("mindflow.readChat",target(page,node),(out,error)->{
                if (error!=null || out==null) throw new AssertionError("history blocked");
                fresh=true;
            });
            while (!fresh) drain();
            if (images!=0) throw new AssertionError("unexpected early reply");
            release.countDown();
            while (images<4) drain();
            LanTransport.imageReply=in->{
                try {
                    boolean picture=in.has("imageId");
                    if (!TOKEN.equals(in.opt("historyToken")) || in.length()!=(picture?5:4)) throw new AssertionError("wrong token");
                    JSONObject output=new JSONObject().put("orcaSessionId","s");
                    if (picture) output.put("nodeId","n").put("pageId","p").put("imageId",ID).put("dataUrl",PIXEL);
                    else output.put("entries",new org.json.JSONArray().put(new JSONObject().put("role","user").put("text","older")));
                    LanTransport.Reply reply=new LanTransport.Reply();
                    reply.body=new JSONObject().put("remainingMs",55000).put("output",output);
                    return reply;
                } catch (Exception e) { throw new AssertionError(e); }
            };
            client.api("readChat",target(page,node).put("historyToken",TOKEN),(out,error)->{
                if (error!=null || !out.has("entries")) throw new AssertionError("older page failed");
                older=true;
            });
            while (!older) drain();
            client.api("readChat",imageRequest(page,node,ID).put("historyToken",TOKEN),(out,error)->{
                if (error!=null || !PIXEL.equals(str(out,"dataUrl"))) throw new AssertionError("older photo failed");
                photo=true;
            });
            while (!photo) drain();
            JSONObject preview=client.preview(page,node);
            if (preview==null || !preview.toString().contains("fresh text") || preview.toString().contains("dataUrl"))
                throw new AssertionError("image polluted history");
            for (String op:new String[]{"readChat","runNode","getSnapshot"})
                client.api(op,imageRequest(page,node,ID).put("expectedSessionId","foreign"),(out,error)->{
                    if (out!=null || error==null) throw new AssertionError("unexpected dispatch");
                    failures++;
                });
            if (failures!=3) throw new AssertionError("invalid input not rejected locally");
            System.out.println("ImageBench passed: older page and scoped photo, 4 image reads, independent poll and history, 3 rejected inputs");
        } finally { release.countDown(); client.close(); }
    }

    public static void main(String[] args) throws Exception { new ImageBench().verify(); }
}
