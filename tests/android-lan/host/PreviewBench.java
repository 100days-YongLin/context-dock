package app.mindflow.mobile;

import android.os.SystemClock;
import org.json.JSONObject;
import java.lang.reflect.Method;

/** Compare message availability at the UI boundary, without screen rendering or sockets. */
public final class PreviewBench extends LanBench {
    private JSONObject page,node,history;
    private boolean pollDelivered;

    @Override public void onState(String state,String msg,String code,String fp,long ms) {
        if (!state.equals("ready")) return;
        client.api("getSnapshot",new JSONObject(),(snap,error)->{
            page=snap.optJSONArray("pages").optJSONObject(0);
            node=page.optJSONArray("nodes").optJSONObject(0);
        });
    }

    private void read() {
        client.api("readChat",WorkspaceProtocol.target(page,node),(out,error)->history=out);
    }

    private void measure(boolean current,boolean polling,int delay) throws Exception {
        LanTransport.delay=delay;
        LanTransport.count=LanTransport.reads=0;
        set("target",new LanClient.Peer("demo","fixture",new LanDiscovery.Link(),null,1,false));
        set("session","fixture");
        set("deadline",SystemClock.elapsedRealtime()+60000);
        Method preview=current?LanClient.class.getDeclaredMethod("preview",JSONObject.class,JSONObject.class):null;
        Method supersede=current?LanClient.class.getDeclaredMethod("supersedeOverview"):null;
        try {
            client.start();
            while (page==null) drain();
            if (polling) client.api("getSnapshot",new JSONObject(),(out,error)->{
                pollDelivered=true;
                read();
            });
            long start=System.nanoTime();
            if (current) {
                if (polling && !(boolean)supersede.invoke(client)) throw new AssertionError("poll not replaced");
                JSONObject data=(JSONObject)preview.invoke(client,page,node);
                if (data==null || !data.toString().contains("snapshot text")) throw new AssertionError("preview");
            }
            long first=System.nanoTime();
            if (current || !polling) read();
            int callbacks=0;
            while (history==null) { drain(); callbacks++; }
            long end=System.nanoTime();
            if (!current) first=end;
            // The transport deliberately ignores cancellation. Process the losing
            // poll even if it arrives after history, outside the timing window.
            if (current && polling && callbacks==1) drain();
            if (!history.toString().contains("fresh text") || LanTransport.reads!=1 || (current && pollDelivered))
                throw new AssertionError("read was lost or duplicated");
            if (current) {
                JSONObject back=(JSONObject)preview.invoke(client,page,node);
                if (back==null || !back.toString().contains("fresh text")) throw new AssertionError("reopen");
                client.stop();
                if (preview.invoke(client,page,node)!=null) throw new AssertionError("stopped grant");
            }
            System.out.printf("current=%s polling=%s delay=%d firstMs=%.2f freshMs=%.2f reads=%d%n",
                current,polling,delay,(first-start)/1e6,(end-start)/1e6,LanTransport.reads);
        } finally { client.close(); }
    }

    public static void main(String[] args) throws Exception {
        new PreviewBench().measure(Boolean.parseBoolean(args[0]),Boolean.parseBoolean(args[1]),Integer.parseInt(args[2]));
    }
}
