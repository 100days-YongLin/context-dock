package app.mindflow.mobile;

import android.os.Handler;
import android.os.Looper;

/** One deadline per outage. A hung retry cannot extend visibility of stale content. */
final class WorkspaceRetry {
    private final Handler main=new Handler(Looper.getMainLooper());
    private Runnable deadline;
    private int attempts;

    long next(Runnable mask) {
        if (deadline==null) {
            deadline=mask;
            main.postDelayed(deadline,12000);
        }
        return ++attempts==1?900:attempts==2?1800:3500;
    }

    void cancel() {
        if (deadline!=null) main.removeCallbacks(deadline);
        deadline=null;
        attempts=0;
    }
}
