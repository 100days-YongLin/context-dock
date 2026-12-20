package app.mindflow.mobile;

import android.app.AlertDialog;
import android.text.TextUtils;
import android.view.Gravity;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;

import java.util.List;
import org.json.JSONObject;

import static app.mindflow.mobile.WorkspaceProtocol.queuePreviews;

/** The mobile projection can omit private queue entries. Never infer indices or item IDs. */
final class ComposerQueue extends LinearLayout {
    private final WorkspaceWidgets w;
    private final TextView state,summary;
    private final Button entry;
    private String detail="";
    private AlertDialog dialog;

    ComposerQueue(WorkspaceWidgets widgets,Button entry) {
        super(widgets.activity);
        w=widgets;
        this.entry=entry;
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

    void bind(JSONObject node,boolean queueMode) {
        if (node==null) {
            dismiss();
            setVisibility(GONE);
            detail="";
            entry.setContentDescription("发送队列，正在同步");
            entry.setTooltipText("正在同步发送队列");
            WorkspaceWidgets.enable(entry,false);
            return;
        }
        WorkspaceWidgets.enable(entry,true);
        boolean issue=WorkspaceWidgets.queueIssue(node);
        Object raw=node.opt("queueCount");
        int count=raw instanceof Integer && (Integer)raw>=0?(Integer)raw:-1;
        boolean accepts=queueMode && Boolean.TRUE.equals(node.opt("canQueue")) && !issue;
        String label=issue?WorkspaceWidgets.queueLabel(node):count>=0?"待发 "+count:"数量未知";
        if (issue && count==0) label+=" · 0";
        List<String> snippets=queuePreviews(node,count);
        String first=snippets.isEmpty()?"查看队列详情":snippets.get(0);
        StringBuilder body=new StringBuilder();
        if (count<0) body.append("服务器未提供待发数量。");
        if (issue) body.append("请在执行电脑上核对并恢复队列。");
        else {
            if (count==0) body.append("暂无待发消息。");
            if (accepts) body.append("输入普通消息，点右下角的叠层按钮加入队尾。当前轮结束后按顺序发送。");
            else if (count>0 || "working".equals(node.optString("liveState"))) body.append("暂不可继续排队。");
        }
        if (!snippets.isEmpty()) {
            body.append("\n\n待发摘要");
            for (String text:snippets) body.append("\n\n•  ").append(text);
        }
        if (snippets.size()<count) body.append("\n\n仅展示服务器提供的摘要。");
        String next=body.toString();
        if (detail.equals(next) && TextUtils.equals(state.getText(),label)) return;
        detail=next;
        state.setText(label);
        state.setTextColor(issue?w.warning:w.accent);
        summary.setText(first);
        setContentDescription("查看"+title()+"，"+first);
        entry.setTooltipText(title());
        entry.setContentDescription("查看"+title());
        setVisibility(issue || count>0?VISIBLE:GONE);
        // An open sheet follows verified polls without resetting the draft or
        // showing a retired queue after a session change.
        if (dialog!=null) {
            dialog.setTitle(title());
            dialog.setMessage(detail);
        }
    }

    private String title() {
        return "发送队列 · "+state.getText();
    }

    void show() {
        if (detail.isEmpty() || !entry.isShown() || w.activity.isFinishing() || w.activity.isDestroyed()) return;
        dismiss();
        dialog=new AlertDialog.Builder(w.activity).setTitle(title()).setMessage(detail)
            .setPositiveButton("知道了",null).show();
        dialog.setOnDismissListener(d->{ if (dialog==d) dialog=null; });
    }

    void dismiss() {
        if (dialog!=null) dialog.dismiss();
        dialog=null;
    }
}
