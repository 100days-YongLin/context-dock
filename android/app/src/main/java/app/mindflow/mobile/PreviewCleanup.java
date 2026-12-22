package app.mindflow.mobile;

import android.content.Context;
import android.os.Handler;
import android.os.Looper;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.TimeUnit;

/** No persistent worker or alarm. Expiry is also enforced on cache lookup. */
final class PreviewCleanup implements Runnable {
    private static final AtomicBoolean running=new AtomicBoolean();
    private final Handler main=new Handler(Looper.getMainLooper());
    private final Context app;

    PreviewCleanup(Context context) { app=context.getApplicationContext(); }

    @Override public void run() {
        main.removeCallbacks(this);
        sweep();
        main.postDelayed(this,TimeUnit.HOURS.toMillis(6));
    }

    void stop() {
        main.removeCallbacks(this);
        sweep();
    }

    void sweep() {
        if (!running.compareAndSet(false,true)) return;
        new Thread(()->{
            try { PreviewCache.clean(app); }
            catch (RuntimeException ignored) { /* Best effort on unavailable storage. */ }
            finally { running.set(false); }
        },"MindFlow-preview-clean").start();
    }
}
