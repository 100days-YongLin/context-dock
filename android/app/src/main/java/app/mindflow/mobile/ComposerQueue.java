package app.mindflow.mobile;

import android.app.AlertDialog;
import android.text.TextUtils;
import android.view.Gravity;
import android.view.View;
import android.widget.LinearLayout;
import android.widget.TextView;

import org.json.JSONArray;
import org.json.JSONObject;

import static app.mindflow.mobile.WorkspaceProtocol.array;

/** The mobile projection can omit private queue entries. Never infer indices or item IDs. */
final class ComposerQueue extends LinearLayout {
    private final WorkspaceWidgets w;
    private final TextView state,summary;
    private String detail="";
    private AlertDialog dialog;

    ComposerQueue(WorkspaceWidgets widgets) {
        super(widgets.activity);
        w=widgets;
        setGravity(Gravity.CENTER_VERTICAL);
        setBackground(w.outlined(w.surface,11));
        w.pad(this,7,5);
        setMinimumHeight(w.dp(44));
        state=w.line("",12,w.muted,true);
        w.pad(state,4,0);
        addView(state);
        summary=w.line("",13,w.fg,false);
        summary.setBackground(w.pill(w.recessed,7));
        w.pad(summary,7,4);
        addView(summary,WorkspaceWidgets.grow());
        TextView arrow=w.text("›",18,w.muted,false);
        w.pad(arrow,5,0);
        addView(arrow);
        setOnClickListener(v->show());
        setVisibility(GONE);
    }

    void bind(JSONObject node) {
        String label=node==null?"":WorkspaceWidgets.queueLabel(node);
        if (label.isEmpty()) {
            if (getVisibility()==GONE) return;
            dismiss();
            setVisibility(GONE);
            detail="";
            summary.setText("");
            state.setText("");
            return;
        }
        boolean issue=WorkspaceWidgets.queueIssue(node);
        int count=node.optInt("queueCount");
        JSONArray snippets=array(node,"queuePreview");
        StringBuilder body=new StringBuilder(issue?"请在执行电脑上核对并恢复队列。":"请在执行电脑上管理待发消息。");
        String first="";
        int shown=0;
        for (int i=0;i<Math.min(3,count) && i<snippets.length();i++) {
            if (!(snippets.opt(i) instanceof String)) continue;
            String text=snippets.optString(i).trim();
            if (text.isEmpty()) continue;
            if (shown++==0) {
                first=text;
                body.append("\n\n消息摘要");
            }
            body.append("\n\n•  ").append(text);
        }
        if (shown<count) body.append("\n\n仅显示可预览的内容。");
        String next=body.toString();
        if (!detail.equals(next) || !TextUtils.equals(state.getText(),label)) {
            dismiss();
            detail=next;
            state.setText(label);
            state.setTextColor(issue?w.warning:w.muted);
            summary.setText(first.isEmpty()?"查看队列详情":first);
        }
        setVisibility(VISIBLE);
    }

    private void show() {
        if (detail.isEmpty() || w.activity.isFinishing() || w.activity.isDestroyed()) return;
        dismiss();
        dialog=new AlertDialog.Builder(w.activity).setTitle(state.getText()).setMessage(detail)
            .setPositiveButton("知道了",null).show();
        dialog.setOnDismissListener(d->{ if (dialog==d) dialog=null; });
    }

    void dismiss() {
        if (dialog!=null) dialog.dismiss();
        dialog=null;
    }
}
