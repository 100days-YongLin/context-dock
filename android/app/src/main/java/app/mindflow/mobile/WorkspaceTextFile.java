package app.mindflow.mobile;

import android.app.Activity;
import android.content.ContentResolver;
import android.content.Intent;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;

import org.json.JSONObject;

import java.io.IOException;
import java.io.InputStream;
import java.nio.ByteBuffer;
import java.nio.charset.CharacterCodingException;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.Future;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.SynchronousQueue;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.function.Consumer;

import static app.mindflow.mobile.WorkspaceProtocol.str;

/** One temporary document grant. Only the main thread owns picker and editor state. */
final class WorkspaceTextFile {
    static final int REQUEST=0x4d54;
    private static final int LIMIT=12000;
    // A provider can stall even in openInputStream. Never queue more reads behind it.
    private static final ThreadPoolExecutor IO=new ThreadPoolExecutor(0,1,15,TimeUnit.SECONDS,
        new SynchronousQueue<>(),r->new Thread(r,"workspace-text-file"));
    private final Handler main=new Handler(Looper.getMainLooper());
    private Consumer<String> status,ready;
    private final String pageId,nodeId,session,runtime;
    private String draft;
    private Uri uri;
    private Future<?> job;
    private boolean finished;
    private final Runnable timeout=()->fail("读取超时，请检查文件后重试。");

    WorkspaceTextFile(JSONObject page,JSONObject node,String draft,Consumer<String> status) {
        pageId=str(page,"id");
        nodeId=str(node,"id");
        session=str(node,"orcaSessionId");
        runtime=str(node,"runtime");
        this.draft=draft;
        this.status=status;
    }

    void pick(Activity activity) {
        // Code and Markdown are often advertised as application/octet-stream.
        Intent intent=new Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
            .setType("*/*").addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
        try {
            activity.startActivityForResult(intent,REQUEST);
        } catch (RuntimeException unavailable) {
            fail("无法打开系统文件选择器。");
        }
    }

    boolean receive(int result,Intent data) {
        if (finished || uri!=null) return false;
        if (result!=Activity.RESULT_OK) { cancel(); return false; }
        Uri selected=data==null?null:data.getData();
        if (selected==null || !"content".equals(selected.getScheme()) || selected.getAuthority()==null) {
            fail("请选择可读取的 UTF-8 文本文件。");
            return false;
        }
        uri=selected;
        return true;
    }

    boolean waitingForGrant() { return !finished && uri!=null && job==null; }
    boolean awaitingPicker() { return uri==null && !finished; }
    boolean active() { return !finished; }

    boolean matches(JSONObject page,JSONObject node,CharSequence current) {
        return !finished && !pageId.isEmpty() && !nodeId.isEmpty() && pageId.equals(str(page,"id"))
            && nodeId.equals(str(node,"id")) && session.equals(str(node,"orcaSessionId"))
            && runtime.equals(str(node,"runtime")) && draft.contentEquals(current);
    }

    void read(ContentResolver resolver,Consumer<String> onReady) {
        if (!waitingForGrant()) return;
        Uri selected=uri;
        String original=draft;
        ready=onReady;
        status.accept("正在读取文本文件…");
        try {
            job=IO.submit(()->{
                try {
                    String text;
                    try (InputStream stream=resolver.openInputStream(selected)) {
                        if (stream==null) throw new IOException();
                        text=append(stream,original);
                    }
                    main.post(()->{
                        if (finished) return;
                        ready.accept(text);
                        cancel();
                    });
                } catch (InvalidFile bad) {
                    main.post(()->fail(bad.getMessage()));
                } catch (IOException | RuntimeException error) {
                    main.post(()->fail("无法读取文件，请检查文件和访问权限。"));
                }
            });
            main.postDelayed(timeout,15000);
        } catch (RejectedExecutionException busy) {
            fail("上次文件读取尚未结束，请稍后再试。");
        }
    }

    private void fail(String reason) {
        if (finished) return;
        Consumer<String> report=status;
        cancel();
        report.accept(reason);
    }

    void cancel() {
        finished=true;
        // A stuck provider must not retain the Activity via either callback.
        status=ready=null;
        draft=null;
        main.removeCallbacks(timeout);
        if (job!=null) job.cancel(true);
        uri=null;
    }

    private static final class InvalidFile extends IOException {
        InvalidFile(String reason) { super(reason); }
    }

    static String append(InputStream stream,String draft) throws IOException {
        String separator=draft.isEmpty() || draft.endsWith("\n")?"":"\n";
        int remaining=LIMIT-draft.length()-separator.length();
        String tooLong="文件内容与草稿合计不能超过 12000 字，未导入。";
        if (remaining<1) throw new InvalidFile(tooLong);
        // EditText counts UTF-16 units. Allow three UTF-8 bytes per unit, a BOM
        // and one overflow byte. Never trust a provider's size or truncate text.
        byte[] bytes=new byte[remaining*3+4];
        int size=0;
        while (size<bytes.length) {
            if (Thread.currentThread().isInterrupted()) throw new IOException();
            int count=stream.read(bytes,size,bytes.length-size);
            if (count<0) break;
            if (count==0) throw new IOException();
            size+=count;
        }
        if (size==bytes.length) throw new InvalidFile(tooLong);
        String invalid="仅支持 UTF-8 文本文件，请勿选择二进制文件。";
        String text;
        try {
            text=StandardCharsets.UTF_8.newDecoder().decode(ByteBuffer.wrap(bytes,0,size)).toString();
        } catch (CharacterCodingException malformed) {
            throw new InvalidFile(invalid);
        }
        if (text.startsWith("\ufeff")) text=text.substring(1);
        if (text.length()>remaining) throw new InvalidFile(tooLong);
        for (int i=0;i<text.length();i++) {
            char c=text.charAt(i);
            if (Character.isISOControl(c) && c!='\t' && c!='\n' && c!='\r') throw new InvalidFile(invalid);
        }
        if (text.trim().isEmpty()) throw new InvalidFile("文件没有可引用的文本。");
        return draft+separator+text;
    }
}
