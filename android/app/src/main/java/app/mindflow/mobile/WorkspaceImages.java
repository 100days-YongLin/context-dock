package app.mindflow.mobile;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.ClipData;
import android.content.ContentResolver;
import android.content.Intent;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.provider.MediaStore;
import android.util.Base64;
import android.view.View;
import android.widget.*;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.util.*;
import java.util.concurrent.*;
import java.util.function.Consumer;

/** Per-workspace, memory-only image drafts. URI grants are consumed only after revalidation. */
final class WorkspaceImages {
    static final int REQUEST=0x4d49;
    private final WorkspaceWidgets w;
    private final Runnable changed;
    private final Consumer<String> status;
    private final Map<String,List<WorkspaceImage>> drafts=new HashMap<>();
    private final Handler main=new Handler(Looper.getMainLooper());
    private final ExecutorService io=Executors.newSingleThreadExecutor();
    private final LinearLayout tray;
    private final LinearLayout row;
    private final TextView warning;
    private String owner="",selection;
    private List<Uri> waiting;
    private boolean editable,closed;
    private int generation;
    private Future<?> job;
    private AlertDialog preview;

    WorkspaceImages(WorkspaceWidgets w,Runnable changed,Consumer<String> status) {
        this.w=w;
        this.changed=changed;
        this.status=status;
        tray=w.box(true);
        tray.setSaveEnabled(false);
        tray.setVisibility(View.GONE);
        row=w.box(false);
        HorizontalScrollView strip=new HorizontalScrollView(w.activity);
        strip.setSaveEnabled(false);
        strip.addView(row);
        warning=w.text("",12,w.warning,false);
        warning.setVisibility(View.GONE);
        w.pad(warning,5,0);
        tray.addView(warning,-1,-2);
        tray.addView(strip,-1,-2);
    }

    View tray() { return tray; }

    void warning(String message) {
        if (message.contentEquals(warning.getText())) return;
        warning.setText(message);
        warning.setVisibility(message.isEmpty()?View.GONE:View.VISIBLE);
    }
    int revision() { return generation; }
    boolean busy() { return selection!=null; }
    private List<WorkspaceImage> items() { return drafts.getOrDefault(owner,Collections.emptyList()); }
    boolean any() { return !items().isEmpty(); }
    boolean room() { return !busy() && items().size()<WorkspaceImage.COUNT; }
    String prompt(String text) { return text.isEmpty() && any()?"请查看图片":text; }

    boolean append(JSONObject input) {
        if (!any() || busy() || items().size()>WorkspaceImage.COUNT) return false;
        try {
            int total=0;
            JSONArray photos=new JSONArray();
            for (WorkspaceImage photo:items()) {
                if (photo.bytes>WorkspaceImage.EACH || (total+=photo.bytes)>WorkspaceImage.TOTAL) return false;
                photos.put(photo.wire(photos.length()+1));
            }
            input.put("images",photos);
            return true;
        } catch (JSONException e) { return false; }
    }

    void bind(String next,boolean allowEditing) {
        if (!owner.equals(next)) {
            dismiss();
            owner=next;
            if (busy()) cancel("会话已变化，未添加图片。");
            generation++;
            render();
        }
        editable=allowEditing;
        for (int i=0;i<row.getChildCount();i++) row.getChildAt(i).setEnabled(editable && !busy());
    }

    // Called only for a locally selected same-worker target verified by fresh snapshot.
    boolean moveDraft(String from,String to) {
        if (from.equals(to)) return true;
        if (busy() || drafts.containsKey(to)) return false;
        List<WorkspaceImage> photos=drafts.remove(from);
        if (photos!=null) drafts.put(to,photos);
        return true;
    }

    void discard() {
        if (drafts.remove(owner)!=null) { generation++; render(); }
    }

    void prune(String prefix) { drafts.keySet().removeIf(key->key.startsWith(prefix)); }

    void pick() {
        if (!editable || !room() || closed) return;
        int left=WorkspaceImage.COUNT-items().size();
        Intent intent;
        if (Build.VERSION.SDK_INT>=33) {
            intent=new Intent(MediaStore.ACTION_PICK_IMAGES).setType("image/*");
            if (left>1) intent.putExtra(MediaStore.EXTRA_PICK_IMAGES_MAX,left);
        } else intent=documents(left);
        selection=owner;
        try { w.activity.startActivityForResult(intent,REQUEST); }
        catch (android.content.ActivityNotFoundException missing) {
            try { w.activity.startActivityForResult(documents(left),REQUEST); }
            catch (RuntimeException e) { cancel("无法打开系统图片选择器。"); }
        } catch (RuntimeException e) { cancel("无法打开系统图片选择器。"); }
        changed.run();
    }

    private static Intent documents(int left) {
        return new Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
            .setType("image/*").putExtra(Intent.EXTRA_MIME_TYPES,new String[]{"image/png","image/jpeg"})
            .putExtra(Intent.EXTRA_ALLOW_MULTIPLE,left>1);
    }

    void receive(int result,Intent data) {
        if (!busy() || closed || waiting!=null || job!=null) return;
        if (result!=Activity.RESULT_OK) { cancel(""); return; }
        ClipData clip=data==null?null:data.getClipData();
        int count=clip==null?1:clip.getItemCount();
        if (data==null || count==0 || count+items().size()>WorkspaceImage.COUNT) {
            cancel("每条消息最多 4 张图片，本次选择未添加。"); return;
        }
        List<Uri> batch=new ArrayList<>();
        for (int i=0;i<count;i++) {
            Uri uri=clip==null?data.getData():clip.getItemAt(i).getUri();
            if (uri==null || !"content".equals(uri.getScheme()) || uri.getAuthority()==null) {
                cancel("请选择相册中的 PNG 或 JPEG 图片，本次选择未添加。"); return;
            }
            batch.add(uri);
        }
        waiting=batch;
    }

    void verified(boolean allowed) {
        if (waiting==null || closed) return;
        if (!allowed || !owner.equals(selection)) { cancel("当前任务无法添加图片，本次选择未添加。"); return; }
        int token=++generation;
        ContentResolver resolver=w.activity.getApplicationContext().getContentResolver();
        List<Uri> batch=waiting;
        waiting=null;
        job=io.submit(()->{
            List<WorkspaceImage> photos=new ArrayList<>();
            try {
                for (Uri uri:batch) {
                    if (Thread.currentThread().isInterrupted()) return;
                    photos.add(WorkspaceImage.read(resolver,uri));
                }
            } catch (Exception | OutOfMemoryError e) { photos.clear(); }
            main.post(()->{
                if (closed || token!=generation || !owner.equals(selection)) return;
                if (photos.size()!=batch.size()) { cancel("图片无法读取或压缩，请选择 PNG 或 JPEG。本次未添加。"); return; }
                int held=drafts.values().stream().mapToInt(List::size).sum();
                if (held+photos.size()>16) { cancel("图片草稿已满，请先发送或移除其他草稿中的图片。"); return; }
                drafts.computeIfAbsent(owner,key->new ArrayList<>()).addAll(photos);
                cancel("");
            });
        });
        main.postDelayed(timeout,30000);
        render();
    }

    private final Runnable timeout=()->cancel("处理图片超时，本次未添加。");

    private void cancel(String reason) {
        generation++;
        main.removeCallbacks(timeout);
        if (job!=null) job.cancel(true);
        job=null;
        selection=null;
        waiting=null;
        render();
        if (!reason.isEmpty()) {
            status.accept(reason);
            Toast.makeText(w.activity,reason,Toast.LENGTH_SHORT).show();
        }
        if (!closed) changed.run();
    }

    void refreshTheme() {
        warning.setTextColor(w.warning);
        render();
    }

    private void render() {
        row.removeAllViews();
        int i=0;
        for (WorkspaceImage photo:items()) {
            int index=++i;
            ImageView thumb=new ImageView(w.activity);
            thumb.setImageBitmap(photo.thumbnail);
            thumb.setContentDescription("预览图片 "+index);
            thumb.setScaleType(ImageView.ScaleType.FIT_CENTER);
            thumb.setBackground(w.pill(w.recessed,8));
            thumb.setClipToOutline(true);
            thumb.setOnClickListener(v->{ if (editable && !busy() && items().contains(photo)) show(photo,index); });
            row.addView(thumb,w.dp(64),w.dp(48));
            Button remove=w.button("×",false,()->{
                if (!editable || busy() || !items().contains(photo)) return;
                items().remove(photo);
                if (!any()) drafts.remove(owner);
                generation++;
                render();
                changed.run();
            });
            remove.setContentDescription("移除图片 "+index);
            w.pad(remove,0,0);
            row.addView(remove,w.dp(38),w.dp(44));
        }
        if (busy()) row.addView(w.text("正在添加图片…",13,w.muted,false));
        tray.setVisibility(any() || busy()?View.VISIBLE:View.GONE);
    }

    private void show(WorkspaceImage photo,int index) {
        dismiss();
        ImageView image=new ImageView(w.activity);
        image.setImageBitmap(photo.thumbnail);
        image.setAdjustViewBounds(true);
        image.setScaleType(ImageView.ScaleType.FIT_CENTER);
        preview=new AlertDialog.Builder(w.activity).setTitle("图片 "+index+" / "+items().size())
            .setView(image).setPositiveButton("关闭",null).show();
        AlertDialog opened=preview;
        opened.setOnDismissListener(d->{ if (preview==opened) preview=null; });
        io.execute(()->{
            byte[] bytes=Base64.decode(photo.url.substring(photo.url.indexOf(',')+1),Base64.DEFAULT);
            Bitmap bitmap=BitmapFactory.decodeByteArray(bytes,0,bytes.length);
            main.post(()->{ if (!closed && preview==opened && bitmap!=null) image.setImageBitmap(bitmap); });
        });
    }

    void dismiss() { if (preview!=null) preview.dismiss(); preview=null; }

    void close() {
        closed=true;
        dismiss();
        drafts.clear();
        cancel("");
        io.shutdownNow();
    }
}
