package app.mindflow.mobile;

import android.app.AlertDialog;
import android.graphics.Bitmap;
import android.os.Handler;
import android.os.Looper;
import android.util.LruCache;
import android.view.Gravity;
import android.view.View;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.TextView;
import java.util.HashSet;
import java.util.LinkedHashSet;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.json.JSONArray;
import org.json.JSONObject;
import static app.mindflow.mobile.WorkspaceProtocol.*;

/** One verified chat at a time. Only attached rows create work. All binding,
 * cache and dialog state belongs to the main thread, not the decoder. */
final class ChatPictures {
    interface Reader { void read(String name,JSONObject input,LanClient.Callback<JSONObject> reply); }
    private final WorkspaceWidgets w;
    private final Handler main=new Handler(Looper.getMainLooper());
    private final ExecutorService decoder=Executors.newSingleThreadExecutor();
    private final Set<Tile> visible=new LinkedHashSet<>();
    private final Set<String> allowed=new HashSet<>(),failed=new HashSet<>();
    // Keep thumbnails across list recycling even when several 5 MiB originals
    // displace each other. Neither cache survives the verified conversation.
    private final LruCache<String,Bitmap> thumbs=new LruCache<>(4*1024*1024) {
        @Override protected int sizeOf(String id,Bitmap bitmap) { return bitmap.getAllocationByteCount(); }
    };
    private final LruCache<String,ChatPicture> cache=new LruCache<>(IMAGE_BYTES+1024*1024) {
        @Override protected int sizeOf(String id,ChatPicture picture) { return picture.size(); }
    };
    Reader reader;
    EarlierMessages history;
    private String owner="";
    private JSONObject page,node;
    private int generation;
    private Request pending;
    private AlertDialog dialog;
    private Tile expandAfterLoad;
    private String previewId="";
    int epoch;

    ChatPictures(WorkspaceWidgets w) { this.w=w; }

    void bind(String key,JSONObject page,JSONObject node,JSONObject chat,int token) {
        if (reader==null || chat==null || chat.optBoolean("unavailable") ||
                str(node,"orcaSessionId").isEmpty() ||
                !str(node,"orcaSessionId").equals(str(chat,"orcaSessionId"))) {
            if (this.node!=null) clear();
            return;
        }
        if (!key.equals(owner)) { clear(); epoch++; }
        owner=key;
        this.page=page;
        this.node=node;
        if (generation!=token) {
            generation=token;
            cancel();
        }
        Set<String> next=new HashSet<>();
        JSONArray entries=array(chat,"entries");
        for (int i=0;i<entries.length();i++) {
            JSONObject entry=entries.optJSONObject(i);
            if (entry==null || imageCount(entry)==0 ||
                    !("message".equals(str(entry,"kind")) || str(entry,"kind").isEmpty())) continue;
            JSONArray ids=imageIds(entry);
            for (int j=0;j<ids.length();j++) next.add(ids.optString(j));
        }
        if (!allowed.equals(next)) {
            if (pending!=null && !next.contains(pending.id)) cancel();
            if (!next.contains(previewId)) dismiss();
            if (expandAfterLoad!=null && !next.contains(expandAfterLoad.id)) expandAfterLoad=null;
            for (String id:allowed) if (!next.contains(id)) { cache.remove(id); thumbs.remove(id); }
            failed.retainAll(next);
            allowed.clear();
            allowed.addAll(next);
            for (Tile tile:visible) if (!next.contains(tile.id)) tile.blank();
        }
        if (!visible.isEmpty()) main.post(pump);
    }

    void clear() {
        if (node!=null) epoch++;
        expandAfterLoad=null;
        cancel();
        dismiss();
        for (Tile tile:visible) tile.blank();
        visible.clear();
        page=node=null;
        owner="";
        allowed.clear();
        failed.clear();
        cache.evictAll();
        thumbs.evictAll();
    }

    void close() { clear(); decoder.shutdownNow(); }

    private void cancel() {
        main.removeCallbacks(pump);
        if (pending!=null) main.removeCallbacks(pending);
        pending=null;
    }

    private final Runnable pump=()->{
        if (pending!=null || node==null) return;
        if (expandAfterLoad!=null && expandAfterLoad.valid()) {
            pending=new Request(expandAfterLoad.id);
            pending.start();
            return;
        }
        for (Tile tile:visible) {
            if (!tile.valid() || tile.loaded || failed.contains(tile.id)) continue;
            Bitmap hit=thumbnail(tile.id);
            if (hit!=null) { tile.show(hit); continue; }
            pending=new Request(tile.id);
            pending.start();
            return;
        }
    };

    private Bitmap thumbnail(String id) {
        Bitmap thumb=thumbs.get(id);
        if (thumb!=null) return thumb;
        ChatPicture picture=cache.get(id);
        return picture==null?null:picture.thumbnail;
    }

    private final class Request implements Runnable {
        final String id;
        Request(String id) { this.id=id; }
        @Override public void run() { finish(null); }
        void start() {
            JSONObject input=imageRequest(page,node,id);
            if (input==null) { finish(null); return; }
            String grant=history==null?null:history.grant(id);
            if (grant!=null) try { input.put("historyToken",grant); }
            catch (org.json.JSONException invalid) { finish(null); return; }
            main.postDelayed(this,70000);
            reader.read("mindflow.readChat",input,(reply,error)->{
                if (pending!=this) return;
                if (error!=null || reply==null || !id.equals(reply.opt("imageId")) ||
                        !input.opt("pageId").equals(reply.opt("pageId")) ||
                        !input.opt("nodeId").equals(reply.opt("nodeId")) ||
                        !input.opt("expectedSessionId").equals(reply.opt("orcaSessionId"))) {
                    finish(null);
                    return;
                }
                String url=str(reply,"dataUrl");
                decoder.execute(()->{
                    ChatPicture picture=ChatPicture.read(url);
                    main.post(()->finish(picture));
                });
            });
        }

        void finish(ChatPicture picture) {
            if (pending!=this) return;
            main.removeCallbacks(this);
            pending=null;
            if (picture==null) {
                failed.add(id);
                thumbs.remove(id);
            } else {
                cache.put(id,picture);
                thumbs.put(id,picture.thumbnail);
            }
            for (Tile tile:visible) if (tile.id.equals(id)) tile.show(picture==null?null:picture.thumbnail);
            if (expandAfterLoad!=null && id.equals(expandAfterLoad.id)) {
                Tile tile=expandAfterLoad;
                expandAfterLoad=null;
                if (picture!=null && tile.valid()) open(picture,id,tile.label);
            }
            main.post(pump);
        }
    }

    View strip(JSONObject item,boolean user) {
        int count=imageCount(item);
        JSONArray ids=imageIds(item);
        LinearLayout strip=w.box(true);
        strip.setGravity(user?Gravity.END:Gravity.START);
        strip.setPadding(0,w.dp(2),0,w.dp(2));
        String label="图片 "+count+" 张";
        if (ids.length()<count) label+=ids.length()>0?" · 部分图片不可用":" · 无查看权限或图片已失效";
        else if (node==null) label+=" · 等待同步";
        strip.addView(w.text(label,12,w.muted,false),-2,-2);
        if (node!=null && ids.length()>0) {
            int columns=ids.length()==4?4:3;
            int size=ids.length()==1?100:ids.length()==2?88:columns==4?48:60;
            LinearLayout row=null;
            for (int i=0;i<ids.length();i++) {
                if (i%columns==0) {
                    row=w.box(false);
                    row.setPadding(0,w.dp(5),0,0);
                    strip.addView(row,-2,-2);
                }
                Tile tile=new Tile(ids.optString(i),i+1,count);
                LinearLayout.LayoutParams p=new LinearLayout.LayoutParams(w.dp(size),w.dp(Math.max(48,size*3/4)));
                if (i%columns!=0) p.setMarginStart(w.dp(4));
                row.addView(tile,p);
            }
        }
        return strip;
    }

    private final class Tile extends FrameLayout {
        final String id,label;
        final int binding=epoch;
        final TextView hint;
        final ImageView image;
        boolean loaded;

        Tile(String id,int index,int count) {
            super(w.activity);
            this.id=id;
            label="图片 "+index+" / "+count;
            setBackground(w.outlined(w.recessed,9));
            setClipToOutline(true);
            image=new ImageView(w.activity);
            image.setScaleType(ImageView.ScaleType.FIT_CENTER);
            addView(image,-1,-1);
            hint=w.text("",12,w.muted,false);
            hint.setGravity(Gravity.CENTER);
            addView(hint,-1,-1);
            setOnClickListener(v->{
                if (!valid()) return;
                ChatPicture picture=cache.get(id);
                expandAfterLoad=null;
                if (picture!=null) { open(picture,id,label); return; }
                // A still-visible thumbnail can outlive its compressed LRU entry.
                if (loaded) expandAfterLoad=this;
                failed.remove(id);
                for (Tile tile:visible) if (tile.id.equals(id)) tile.show(null);
                main.post(pump);
            });
        }

        boolean valid() { return binding==epoch && allowed.contains(id) && isShown() && isAttachedToWindow(); }
        @Override protected void onAttachedToWindow() {
            super.onAttachedToWindow();
            if (binding!=epoch || !allowed.contains(id)) return;
            visible.add(this);
            show(thumbnail(id));
            main.post(pump);
        }
        @Override protected void onDetachedFromWindow() {
            visible.remove(this);
            if (expandAfterLoad==this) expandAfterLoad=null;
            blank();
            super.onDetachedFromWindow();
        }
        void blank() {
            loaded=false;
            image.setImageDrawable(null);
            hint.setText("等待同步");
            hint.setVisibility(VISIBLE);
            setEnabled(false);
        }
        void show(Bitmap picture) {
            loaded=picture!=null;
            boolean retry=!loaded && failed.contains(id);
            if (loaded) image.setImageBitmap(picture);
            else image.setImageDrawable(null);
            hint.setVisibility(loaded?GONE:VISIBLE);
            hint.setTextColor(retry?w.accent:w.muted);
            hint.setText(retry?"加载失败\n点按重试":"加载中");
            setContentDescription(label+(loaded?"，查看大图":retry?"，加载失败，点击重试":"，加载中"));
            setEnabled(loaded || retry);
        }
    }

    private void dismiss() {
        if (dialog!=null) dialog.dismiss();
        dialog=null;
        previewId="";
    }

    private void open(ChatPicture picture,String id,String label) {
        if (w.activity.isFinishing() || w.activity.isDestroyed()) return;
        dismiss();
        ImageView large=new ImageView(w.activity);
        large.setContentDescription(label);
        large.setAdjustViewBounds(true);
        large.setScaleType(ImageView.ScaleType.FIT_CENTER);
        large.setBackgroundColor(w.surface);
        large.setImageBitmap(picture.thumbnail);
        AlertDialog opened=new AlertDialog.Builder(w.activity).setTitle(label).setView(large)
            .setPositiveButton("关闭",null).show();
        dialog=opened;
        previewId=id;
        opened.setOnDismissListener(d->{ large.setImageDrawable(null); if (dialog==opened) dialog=null; });
        decoder.execute(()->{
            Bitmap bitmap=picture.preview();
            main.post(()->{
                if (dialog!=opened || !opened.isShowing()) return;
                if (bitmap!=null) large.setImageBitmap(bitmap);
                else opened.setTitle("大图加载失败，关闭后重试");
            });
        });
    }
}
