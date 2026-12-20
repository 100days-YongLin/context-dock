package app.mindflow.mobile;

import android.app.Activity;
import android.app.Instrumentation;
import android.graphics.Rect;
import android.os.SystemClock;
import android.view.*;
import android.widget.*;
import java.util.concurrent.*;
import java.util.function.BiConsumer;

/** Activity start to a committed frame containing fresh text and a usable send button. */
final class Journey implements ViewTreeObserver.OnPreDrawListener {
    private static final String DRAFT="fixture draft";
    private final Instrumentation test;
    private final long start=now();
    private final CompletableFuture<Long> directory=new CompletableFuture<>(), workspace=new CompletableFuture<>(),
        row=new CompletableFuture<>(), input=new CompletableFuture<>(), fresh=new CompletableFuture<>(),
        ready=new CompletableFuture<>(), preview=new CompletableFuture<>();
    private View root;
    private long enter, click;
    private boolean typed;
    private String canvas,marker;
    private static long now() { return SystemClock.elapsedRealtime(); }
    Journey(Instrumentation test) { this.test=test; }

    private View find(View v,String name) {
        if (!v.isShown()) return null;
        if (name==null ? v instanceof EditText : v instanceof TextView t && name.contentEquals(t.getText())) {
            Rect rect=new Rect();
            if (v.getGlobalVisibleRect(rect) && rect.height()==v.getHeight() && rect.width()==v.getWidth()) return v;
        }
        if (v instanceof ViewGroup group) for(int i=0;i<group.getChildCount();i++) {
            View match=find(group.getChildAt(i),name);
            if (match!=null) return match;
        }
        return null;
    }
    private void mark(CompletableFuture<Long> point) {
        if (!point.isDone()) root.getViewTreeObserver().registerFrameCommitCallback(()->point.complete(now()));
    }
    @Override public boolean onPreDraw() {
        if (click==0) {
            if (find(root,"Second")!=null && find(root,"进入")!=null) mark(directory);
            if (find(root,canvas)!=null && find(root,"列表")!=null) mark(workspace);
            if (find(root,"A Task0")!=null) mark(row);
            return true;
        }
        if (find(root,"返回")==null) return true;
        if (find(root,"A Snapshot")!=null) mark(preview);
        boolean current=find(root,marker)!=null;
        if (current) mark(fresh);
        if (Relay.revision.equals("1") && find(root,"A Message 0")!=null)
            ready.completeExceptionally(new AssertionError("old history after restart"));
        EditText editor=(EditText)find(root,null);
        if (editor!=null && editor.isEnabled() && editor.isFocusable() && editor.getKeyListener()!=null) {
            if (!typed) mark(input);
            View send=find(root,"发送");
            if (!current && ((send!=null && send.isEnabled()) || enabledSyncButton()))
                ready.completeExceptionally(new AssertionError("send enabled before verification"));
            if (typed && DRAFT.contentEquals(editor.getText()) && send!=null && send.isEnabled() && send.isClickable()) {
                if (current) mark(ready);
            }
        }
        return true;
    }
    private boolean enabledSyncButton() {
        View syncing=find(root,"同步中");
        return syncing!=null && syncing.isEnabled();
    }
    private long waitFor(CompletableFuture<Long> event,String name) throws Exception {
        try {return event.get(12,TimeUnit.SECONDS);}
        catch(TimeoutException e) {throw new AssertionError("timeout "+name+" "+Relay.error+" "+counts());}
    }
    private String counts() {return Relay.devices.get()+","+Relay.snapshots.get()+","+Relay.chats.get();}
    String run(Activity activity,BiConsumer<String,Runnable> tap) throws Exception {
        canvas="Canvas A "+Relay.revision;
        marker="A Message "+Relay.revision;
        root=activity.getWindow().getDecorView();
        test.runOnMainSync(()->{
            root.getViewTreeObserver().addOnPreDrawListener(this);
            root.invalidate();
        });
        try {
            waitFor(CompletableFuture.anyOf(directory,workspace).thenApply(v->(Long)v),"directory or canvas");
            if (directory.isDone() && !workspace.isDone()) tap.accept("进入",()->enter=now());
            long opened=waitFor(workspace,"workspace");
            String before=counts();
            tap.accept("列表",()->{});
            waitFor(row,"task list");
            tap.accept("A Task0",()->click=now());
            long editable=waitFor(input,"editable");
            test.runOnMainSync(()->{
                EditText field=(EditText)find(root,null);
                if (field!=null && field.requestFocus()) {
                    typed=true;
                    field.setText(DRAFT);
                    root.invalidate();
                }
            });
            if (!typed) throw new AssertionError("cannot focus editor");
            long done=waitFor(ready,"draft + fresh history + enabled send");
            long body=waitFor(fresh,"fresh");
            boolean optimized=Relay.profile.equals("journeyNew");
            boolean restored=optimized && Relay.mode.equals("journeyMultiRestart");
            String expected=restored?"0,1,1":Relay.mode.equals("journeySingle")?"1,0,1":"1,1,1";
            if (restored && enter!=0) throw new AssertionError("unexpected device selection");
            if (optimized && Relay.delay>=900 && editable>=Relay.responded)
                throw new AssertionError("draft unavailable before history");
            if (Relay.responded==0 || body<Relay.responded || !expected.equals(counts()))
                throw new AssertionError("unexpected read "+counts());
            if (Relay.mode.equals("journeyMulti") && enter==0) throw new AssertionError("first multi auto-entered");
            return " delay="+Relay.delay+" devices="+(directory.getNow(start)-start)
                +" select="+(enter==0?0:opened-enter)+" workspace="+(opened-start)
                +" navigate="+(click-opened)+" preview="+(preview.getNow(click)-click)
                +" input="+(editable-click)+" fresh="+(body-click)+" ready="+(done-click)
                +" total="+(done-start)+" before="+before+" requests="+counts();
        } finally {
            test.runOnMainSync(()->root.getViewTreeObserver().removeOnPreDrawListener(this));
        }
    }
}
