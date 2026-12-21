package app.mindflow.mobile;
import android.os.*;
import android.content.Context;
import java.net.*;
import java.lang.reflect.*;
import java.util.*;
import java.util.concurrent.*;
import java.util.function.BiConsumer;
import org.json.*;
// Host-only doubles. Neither discovery nor the transport can open a socket.
class LanDiscovery implements Runnable {
  LanDiscovery(Context ctx,String phone,String name,BiConsumer<List<LanClient.Peer>,String> listener){}
  static class Link {
    Network network=new Network();
    boolean same(Link l){return true;}
    boolean accepts(InetAddress addr){return true;}
  }
  static class Network { Object getSocketFactory(){return null;} }
  static Link current(Context c){return new Link();}
  public void run(){}
  void stop(){}
  boolean probe(String x){return false;}
}
class LanTransport {
  boolean image;
  static java.util.function.Function<JSONObject,Reply> imageReply;
  static int delay,reads;
  static class Denied extends Exception {int status;}
  static class Reply {String cookie; byte[] bytes;JSONObject body;}
  static int count;
  static String hex(byte[] b){return "fixture";}
  void cancel(){}
  void cancelAsync(ScheduledThreadPoolExecutor t){}
  Reply post(Object f,InetAddress ip,int port,String fp,String op,String cookie,byte[] body,int timeout) throws Exception {
    if (image) {
      if (!"mindflow.readChat".equals(op) || !"fixture".equals(cookie)) throw new AssertionError("wrong image route");
      return imageReply.apply(new JSONObject(new String(body,java.nio.charset.StandardCharsets.UTF_8)).getJSONObject("input"));
    }
    if (delay>0 && "fixture".equals(cookie)) {
      boolean chat=op.equals("mindflow.readChat");
      if (!chat && !op.equals("mindflow.getSnapshot")) throw new AssertionError(op);
      if (chat) reads++;
      if (chat || count++>0) Thread.sleep(delay);
      JSONObject task=new JSONObject().put("id","n").put("orcaSessionId","s").put("runtime","direct")
          .put("lastAssistantMessage","snapshot text");
      JSONObject page=new JSONObject().put("id","p").put("nodes",new JSONArray().put(task));
      JSONObject out=chat?new JSONObject().put("orcaSessionId","s").put("entries",new JSONArray()
          .put(new JSONObject().put("role","assistant").put("text","fresh text"))):
          new JSONObject().put("activePageId","p").put("pages",new JSONArray().put(page));
      Reply r=new Reply();
      r.body=new JSONObject().put("remainingMs",60000).put("output",out);
      return r;
    }
    if (!op.equals("mindflow.getSnapshot") || !"fixture".equals(cookie)) throw new AssertionError(op);
    count++;
    Thread.sleep(180);
    Reply r=new Reply();
    r.body=new JSONObject().put("remainingMs",60000).put("output",new JSONObject().put("sequence",count));
    return r;
  }
}
public class LanBench implements LanClient.Listener {
  LanClient client=new LanClient(new Context(),this);
  boolean delivered, stopOnReady;
  public void onPeers(List<LanClient.Peer> list){}
  public void onState(String state,String msg,String code,String fp,long ms) {
    if (!state.equals("ready")) return;
    client.api("mindflow.getSnapshot",new JSONObject(),(snap,error)->{
      if(error!=null || snap.optInt("sequence")!=LanTransport.count) throw new AssertionError();
      delivered=true;
    });
    if (stopOnReady) client.stop();
  }
  void set(String field,Object value)throws Exception{
    Field f=LanClient.class.getDeclaredField(field); f.setAccessible(true); f.set(client,value);
  }
  void drain() throws Exception {
    Runnable task=Handler.queue.poll(10,TimeUnit.SECONDS);
    if (task==null) throw new AssertionError("no callback");
    task.run();
  }
  void run(int expected,boolean pause)throws Exception{
    try {
      stopOnReady=pause;
      LanTransport.count=0;
      set("target",new LanClient.Peer("demo","fixture",new LanDiscovery.Link(),null,1,false));
      set("session","fixture");
      set("deadline",SystemClock.elapsedRealtime()+60000);
      long start=SystemClock.elapsedRealtime();
      client.start();
      if (pause) {
        drain(); // Initial tick.
        drain(); // Revalidation and synchronous listener.
        drain(); // Posted delivery must observe stop().
        if (delivered || LanTransport.count!=1) throw new AssertionError("late grant");
        return;
      }
      while(!delivered) drain();
      System.out.println("readyMs="+(SystemClock.elapsedRealtime()-start)+" snapshots="+LanTransport.count);
      int initial=LanTransport.count;
      if(initial!=expected) throw new AssertionError("unexpected snapshot count");
      delivered=false;
      client.api("mindflow.getSnapshot",new JSONObject(),(snap,error)->delivered=true);
      while(!delivered) drain();
      if (LanTransport.count!=initial+1) throw new AssertionError("stale snapshot reused");
    } finally {client.close();}
  }
  public static void main(String[] args)throws Exception {
    int expected=Integer.parseInt(args[0]);
    for(int i=0;i<5;i++) new LanBench().run(expected,false);
    if(expected==1) new LanBench().run(expected,true);
  }
}
