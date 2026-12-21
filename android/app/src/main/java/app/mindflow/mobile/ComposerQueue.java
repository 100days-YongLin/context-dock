package app.mindflow.mobile;

import android.app.AlertDialog;
import android.text.TextUtils;
import android.view.Gravity;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.ScrollView;

import java.util.List;
import org.json.JSONObject;

import static app.mindflow.mobile.WorkspaceProtocol.queuePreviews;

/** The mobile projection can omit private queue entries. Never infer indices or item IDs. */
final class ComposerQueue extends LinearLayout {
    private final WorkspaceWidgets w;
    private final TextView state,summary,arrow;
    private final Button entry;
    private String detail="";
    interface Handler { void apply(QueueControls.Change change); }
    Handler handler;
    java.util.function.BooleanSupplier canWithdraw;
    private QueueControls controls;
    private JSONObject bound;
    private boolean boundMode;
    private AlertDialog dialog,confirmation;
    private LinearLayout rows;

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
        arrow=w.text("›",18,w.muted,false);
        w.pad(arrow,5,0);
        addView(arrow);
        setOnClickListener(v->show());
        setVisibility(GONE);
    }

    void refreshTheme() {
        setBackground(w.outlined(w.surface,11));
        state.setTextColor(bound!=null && WorkspaceWidgets.queueIssue(bound)?w.warning:w.accent);
        summary.setTextColor(w.fg);
        summary.setBackground(w.pill(w.recessed,7));
        arrow.setTextColor(w.muted);
    }

    static String labelWithImages(JSONObject node) {
        String label=WorkspaceWidgets.queueLabel(node);
        int count=WorkspaceProtocol.queuedImageCount(node);
        return count==0?label:(label.isEmpty()?"待发":label)+" · 图片 "+count+" 张";
    }

    void bind(JSONObject node,boolean queueMode) {
        // Snapshot rows are replaced on refresh. Typing rebinds the same row on each keystroke.
        if (node!=null && node==bound && queueMode==boundMode) return;
        bound=node;
        boundMode=queueMode;
        if (node==null) {
            dismiss();
            setVisibility(GONE);
            detail="";
            controls=null;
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
        int images=WorkspaceProtocol.queuedImageCount(node);
        if (images>0) label=labelWithImages(node);
        List<String> snippets=queuePreviews(node,count);
        QueueControls current=handler==null?null:QueueControls.read(node);
        boolean hasRows=current!=null && !current.items.isEmpty();
        String first=hasRows?current.items.get(0).preview:
            snippets.isEmpty()?"查看队列详情":snippets.get(0);
        StringBuilder body=new StringBuilder();
        if (count<0) body.append("服务器未提供待发数量。");
        if (issue) body.append(current!=null && current.resume!=null
            ?"请核对待发消息，恢复后将继续按顺序发送。":"请在执行电脑上核对并恢复队列。");
        else {
            if (count==0) body.append("暂无待发消息。");
            if (accepts) body.append("输入普通消息，点右下角的叠层按钮加入队尾。当前轮结束后按顺序发送。");
            else if (count>0 || "working".equals(node.optString("liveState"))) body.append("暂不可继续排队。");
        }
        if (!hasRows && !snippets.isEmpty()) {
            body.append("\n\n待发摘要");
            for (String text:snippets) body.append("\n\n•  ").append(text);
        }
        if (!hasRows && snippets.size()<count) body.append("\n\n仅展示服务器提供的摘要。");
        String next=body.toString();
        if (detail.equals(next) && TextUtils.equals(state.getText(),label)
                && java.util.Objects.equals(current,controls)) return;
        controls=current;
        detail=next;
        state.setText(label);
        state.setTextColor(issue?w.warning:w.accent);
        summary.setText(first);
        setContentDescription("查看"+title()+"，"+first);
        entry.setTooltipText(title());
        entry.setContentDescription("查看"+title());
        setVisibility(issue || count>0 || images>0?VISIBLE:GONE);
        // An open sheet follows verified polls without resetting the draft or
        // showing a retired queue after a session change.
        if (dialog!=null) {
            dialog.setTitle(title());
            if (confirmation!=null) {
                confirmation.dismiss();
                android.widget.Toast.makeText(w.activity,"队列已更新，请重新核对。",android.widget.Toast.LENGTH_SHORT).show();
            }
            render();
        }
    }

    private String title() {
        return "发送队列 · "+state.getText();
    }

    void show() {
        if (detail.isEmpty() || !entry.isShown() || w.activity.isFinishing() || w.activity.isDestroyed()) return;
        dismiss();
        ScrollView scroll=new ScrollView(w.activity);
        rows=w.box(true);
        w.pad(rows,16,8);
        scroll.addView(rows);
        render();
        dialog=new AlertDialog.Builder(w.activity).setTitle(title()).setView(scroll)
            .setPositiveButton("关闭",null).show();
        dialog.setOnDismissListener(d->{ if (dialog==d) dismiss(); });
    }

    private void render() {
        rows.removeAllViews();
        if (!detail.isEmpty()) rows.addView(w.text(detail,14,w.muted,false));
        if (controls==null) return;
        if (controls.resume!=null) rows.addView(action(controls.resume),-1,-2);
        for (QueueControls.Item item:controls.items) {
            TextView preview=w.text(item.preview,15,w.fg,false);
            w.pad(preview,4,8);
            rows.addView(preview);
            LinearLayout buttons=w.box(false);
            for (QueueControls.Change change:item.actions) {
                if (buttons.getChildCount()==2) buttons=w.box(false);
                if (buttons.getChildCount()==0) rows.addView(buttons,-1,-2);
                buttons.addView(action(change),new LinearLayout.LayoutParams(0,-2,1));
            }
        }
        if (controls.merge!=null) rows.addView(action(controls.merge),-1,-2);
    }

    private Button action(QueueControls.Change change) {
        QueueControls displayed=controls;
        LinearLayout sheet=rows;
        Button button=w.button(change.label,false,()->{
            if (dialog==null || rows!=sheet || displayed!=controls || confirmation!=null) return;
            if (change.withdraws() && (canWithdraw==null || !canWithdraw.getAsBoolean())) {
                android.widget.Toast.makeText(w.activity,"请先清空输入框并移除附件，再撤回修改。",android.widget.Toast.LENGTH_LONG).show();
                return;
            }
            Runnable submit=()->{
                if (dialog==null || rows!=sheet || displayed!=controls) return;
                dismiss();
                handler.apply(change);
            };
            if (change.prompt.isEmpty()) { submit.run(); return; }
            confirmation=new AlertDialog.Builder(w.activity).setTitle(change.label)
                .setMessage(change.prompt).setNegativeButton("取消",null)
                .setPositiveButton(change.label,(d,i)->{ if (confirmation==d) submit.run(); }).show();
            confirmation.setOnDismissListener(d->{ if (confirmation==d) confirmation=null; });
        });
        w.pad(button,5,6);
        return button;
    }

    void dismiss() {
        if (confirmation!=null) confirmation.dismiss();
        confirmation=null;
        if (dialog!=null) dialog.dismiss();
        dialog=null;
        rows=null;
    }
}
