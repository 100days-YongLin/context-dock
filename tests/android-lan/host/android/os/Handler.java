package android.os;
import java.util.concurrent.*;
public class Handler {
  public static final BlockingQueue<Runnable> queue=new LinkedBlockingQueue<>();
  public Handler(Looper looper){}
  public void post(Runnable job){queue.add(job);}
  public void postDelayed(Runnable job,long ms){}
  public void removeCallbacks(Runnable r){queue.remove(r);}
}
