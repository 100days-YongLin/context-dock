package app.mindflow.mobile;

import android.app.Activity;
import android.app.Dialog;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import org.json.JSONException;
import org.json.JSONObject;
import java.io.File;
import java.io.IOException;
import java.io.OutputStream;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.UUID;

/** One workspace lifetime. Never restore a picker, preview or key from saved state. */
final class WorkspaceDeliveries {
    private static final int SAVE=0x4d46;
    private final String domain=UUID.randomUUID().toString();
    private final WorkspaceView host;
    private final WorkspaceWidgets w;
    private final Context app;
    private final Handler main=new Handler(Looper.getMainLooper());
    // Hub grants omit size. Retain only verified lengths, never names or bytes.
    private final LinkedHashMap<String,Long> lengths=new LinkedHashMap<>();
    private DeliveryGrant pending,visible;
    private Uri destination;
    private boolean picking;
    private Dialog dialog;
    private volatile int epoch;

    WorkspaceDeliveries(WorkspaceView host,WorkspaceWidgets w) {
        this.host=host;
        this.w=w;
        app=w.activity.getApplicationContext();
    }

    boolean pending() { return pending!=null; }

    void choose(JSONObject row,boolean preview) {
        DeliveryGrant grant=DeliveryGrant.from(domain,host.fileOwner(),host.fileConnection(),row);
        if (grant==null) {
            host.fileNotice("文件信息无效或超过 16 MB，请到执行电脑领取。");
            return;
        }
        if (preview && FilePreview.supports(grant.name)) {
            if (!available(grant)) return;
            pending=grant;
            host.verifyFile();
        } else save(grant);
    }

    private boolean available(DeliveryGrant grant) {
        if (pending!=null || !host.fileAvailable()) {
            host.fileNotice("正在同步或处理其他操作，请稍后再试。");
            return false;
        }
        if (host.fileMatches(domain,grant)) return true;
        host.fileNotice("交付或授权已变化，请刷新后重新选择。");
        return false;
    }

    private void save(DeliveryGrant grant) {
        if (!available(grant)) return;
        pending=grant;
        picking=true;
        String name=grant.name.startsWith(".")?"MindFlow-"+grant.name:grant.name;
        try {
            Intent create=new Intent(Intent.ACTION_CREATE_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
                .setType("application/octet-stream").putExtra(Intent.EXTRA_TITLE,name);
            w.activity.startActivityForResult(create,SAVE);
        } catch (RuntimeException e) {
            clear();
            host.fileNotice("无法打开系统文件选择器。");
        }
    }

    void result(int request,int code,Intent data) {
        if (request!=SAVE || !picking || pending==null) return;
        Uri uri=data==null?null:data.getData();
        if (code!=Activity.RESULT_OK || uri==null || !"content".equals(uri.getScheme())) {
            clear();
            return;
        }
        picking=false;
        destination=uri;
        host.verifyFile();
    }

    void clear() {
        epoch++;
        pending=null;
        destination=null;
        picking=false;
        dismiss();
    }

    void dismiss() {
        visible=null;
        if (dialog!=null) dialog.dismiss();
        dialog=null;
    }

    void interrupted() {
        if (pending!=null && !picking) {
            clear();
            host.fileNotice("交付核对中断，请重新选择文件。");
        }
    }

    void pause() {
        if (picking) dismiss();
        else clear();
    }

    // Called only after a verified snapshot + matching non-preview history.
    void verified(JSONObject target) {
        if (visible!=null && (!dialog.isShowing() || !host.fileMatches(domain,visible))) dismiss();
        if (pending==null || picking) return;
        DeliveryGrant grant=pending;
        Uri uri=destination;
        clear();
        if (!host.fileMatches(domain,grant)) {
            lengths.remove(grant.key);
            host.fileEnd("交付已变化，请重新选择文件。");
            return;
        }
        try { target.put("fileId",grant.id); }
        catch (JSONException e) { host.fileEnd("无法核对文件，请刷新重试。"); return; }
        int token=epoch;
        host.fileStart();
        long length=grant.size>=0?grant.size:lengths.getOrDefault(grant.key,-1L);
        if (uri!=null || length<0) {
            download(token,grant,target,uri);
            return;
        }
        host.fileNotice("正在检查本地预览…");
        new Thread(()->{
            File hit=null;
            try { hit=PreviewCache.get(app,grant.key,length); }
            catch (IOException | RuntimeException ignored) { /* Refetch from the authorized channel. */ }
            File cached=hit;
            main.post(()->{
                if (!live(token,grant)) return;
                if (cached==null) download(token,grant,target,null);
                else show(token,grant,cached);
            });
        },"MindFlow-preview-read").start();
    }

    private boolean live(int token,DeliveryGrant grant) {
        if (token!=epoch) return false;
        if (host.fileMatches(domain,grant)) return true;
        host.fileEnd("交付授权已变化，请重新选择。");
        return false;
    }

    private void download(int token,DeliveryGrant grant,JSONObject target,Uri uri) {
        host.fileNotice("正在下载交付文件…");
        host.fetchFile(target,(bytes,error)->{
            boolean current=live(token,grant);
            if (!current || error!=null || bytes==null || !grant.accepts(bytes.length)) {
                if (bytes!=null) Arrays.fill(bytes,(byte)0);
                if (current)
                    host.fileEnd("下载失败，请刷新重试，或到执行电脑核对文件与 16 MB 限制。");
                return;
            }
            host.fileNotice(uri==null?"正在准备本地预览…":"正在保存文件…");
            new Thread(()->store(token,grant,uri,bytes),"MindFlow-delivery").start();
        });
    }

    private void store(int token,DeliveryGrant grant,Uri uri,byte[] bytes) {
        File cached=null;
        boolean ok=false;
        int length=bytes.length;
        try {
            if (epoch!=token) return;
            if (uri==null) cached=PreviewCache.put(app,grant.key,length,bytes);
            else try (OutputStream out=app.getContentResolver().openOutputStream(uri,"wt")) {
                if (out==null) throw new IOException();
                if (epoch!=token) return;
                out.write(bytes);
            }
            ok=true;
        } catch (IOException | RuntimeException ignored) {
            // Do not expose paths or provider exceptions.
        } finally { Arrays.fill(bytes,(byte)0); }
        boolean saved=ok;
        File file=cached;
        main.post(()->{
            if (!live(token,grant)) return;
            if (uri!=null) host.fileEnd(saved?"交付已保存。":"保存失败，请检查空间或更换位置重试。");
            else if (file==null) host.fileEnd("无法缓存预览，请检查存储空间或选择另存为。");
            else {
                if (grant.size<0) {
                    lengths.put(grant.key,(long)length);
                    if (lengths.size()>128) lengths.remove(lengths.keySet().iterator().next());
                }
                show(token,grant,file);
            }
        });
    }

    private void show(int token,DeliveryGrant grant,File file) {
        host.fileEnd("");
        try {
            dialog=FilePreview.show(w,grant.name,file,()->{
                if (token==epoch && visible==grant) {
                    dismiss();
                    save(grant);
                }
            });
            visible=grant;
        } catch (RuntimeException e) {
            dismiss();
            host.fileNotice("无法打开预览，请选择另存为。");
        }
    }
}
