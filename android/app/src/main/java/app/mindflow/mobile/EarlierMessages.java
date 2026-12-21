package app.mindflow.mobile;

import android.app.AlertDialog;
import android.view.View;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;
import org.json.JSONException;
import org.json.JSONObject;
import static app.mindflow.mobile.WorkspaceProtocol.*;

/** A read-only window with its own scroll position, page grant and image cache. */
final class EarlierMessages {
    private final WorkspaceWidgets w;
    private final ChatPictures.Reader reader;
    private String owner="",head="";
    private JSONObject page,node;
    private int generation;
    private Window window;

    EarlierMessages(WorkspaceWidgets widgets,ChatPictures.Reader reader) {
        w=widgets;
        this.reader=reader;
    }

    boolean available() { return !head.isEmpty(); }

    void bind(String key,JSONObject page,JSONObject node,JSONObject chat,int generation) {
        String token=str(chat,"olderToken");
        if (!canPage(node) || !historyToken(token) || chat.optBoolean("unavailable")
                || !str(node,"orcaSessionId").equals(str(chat,"orcaSessionId"))) {
            clear();
            return;
        }
        // The live head can advance while the user reads a fixed older page.
        if (!owner.equals(key) || this.generation!=generation || !matches(node)) clear();
        owner=key;
        this.page=page;
        this.node=node;
        this.generation=generation;
        head=token;
    }

    boolean matches(JSONObject current) {
        return canPage(current) && str(node,"workerId").equals(str(current,"workerId"))
            && str(node,"orcaSessionId").equals(str(current,"orcaSessionId"));
    }

    void clear() {
        if (window!=null) window.close();
        page=node=null;
        owner=head="";
    }

    View entry() {
        return w.button("查看更早消息",false,()->{
            if (!available() || window!=null || w.activity.isDestroyed() || w.activity.isFinishing()) return;
            window=new Window();
            window.load();
        });
    }

    private final class Window {
        final WorkspaceFeed history=new WorkspaceFeed(w,ignored->{},ignored->{});
        final Button next=w.button("查看更早消息",false,this::load);
        final TextView status=w.text("",13,w.muted,false);
        final AlertDialog dialog;
        String cursor=head;
        boolean loading;
        int position;

        Window() {
            LinearLayout body=w.box(true);
            w.pad(body,10,4);
            body.addView(next,-1,-2);
            w.pad(status,6,4);
            body.addView(status,-1,-2);
            body.addView(history.list,new LinearLayout.LayoutParams(-1,0,1));
            dialog=new AlertDialog.Builder(w.activity).setTitle("更早消息 · 只读").setView(body)
                .setPositiveButton("返回当前对话",null).show();
            dialog.setOnDismissListener(d->close());
        }

        void close() {
            if (window!=this) return;
            window=null;
            history.pictures.close();
            dialog.dismiss();
        }

        boolean active() { return window==this && dialog.isShowing(); }

        void load() {
            if (!active() || loading || !historyToken(cursor)) return;
            final String requested=cursor;
            JSONObject input=target(page,node);
            try { input.put("historyToken",requested); }
            catch (JSONException invalid) { return; }
            loading=true;
            next.setEnabled(false);
            next.setText("正在读取…");
            status.setVisibility(View.GONE);
            reader.read("mindflow.readChat",input,(reply,error)->{
                if (!active() || !loading || !cursor.equals(requested)) return;
                loading=false;
                if (error!=null || detailReply(input,reply)==null) {
                    next.setText("重试读取");
                    next.setEnabled(true);
                    status.setText(HISTORY_ERROR);
                    status.setVisibility(View.VISIBLE);
                    return;
                }
                history.clear();
                int bound=++position;
                history.pictures.reader=(name,image,callback)->{
                    if (!active() || position!=bound) return;
                    try { image.put("historyToken",requested); }
                    catch (JSONException invalid) { callback.complete(null,IMAGE_ERROR); return; }
                    reader.read(name,image,callback);
                };
                // Never bind the next cursor to the images of this page.
                history.pictures.bind(owner,page,node,reply,bound);
                history.show(page,node,reply,true);
                cursor=str(reply,"olderToken");
                next.setEnabled(!cursor.isEmpty());
                next.setText(cursor.isEmpty()?"已到最早消息":"查看更早消息");
            });
        }
    }
}
