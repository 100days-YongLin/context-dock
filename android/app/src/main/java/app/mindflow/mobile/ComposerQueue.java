package app.mindflow.mobile;

import android.app.AlertDialog;
import android.text.TextUtils;
import android.view.Gravity;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;

import java.util.List;
import org.json.JSONObject;

import static app.mindflow.mobile.WorkspaceProtocol.queuePreviews;

/** The mobile projection can omit private queue entries. Never infer indices or item IDs. */
final class ComposerQueue extends LinearLayout {
    private final WorkspaceWidgets w;
    private final TextView state,summary,arrow;
    private final Button entry;
    private List<String> snippets=java.util.Collections.emptyList();
    private int count,images;
    private boolean accepts;
    interface Handler { void apply(QueueControls.Change change); }
    Handler handler;
    java.util.function.BooleanSupplier canWithdraw;
    private QueueControls controls;
    private JSONObject bound;
    private boolean boundMode;
    private QueueSheet dialog;
    private AlertDialog confirmation;
    // A menu or confirmation may outlive its views. Invalidate callbacks on
    // dismissal and every changed projection, even if the next labels match.
    private int generation;

    ComposerQueue(WorkspaceWidgets widgets,Button entry) {
        super(widgets.activity);
        w=widgets;
        this.entry=entry;
        setGravity(Gravity.CENTER_VERTICAL);
        setBackground(w.outlined(w.surface,11));
        w.pad(this,7,5);
        setMinimumHeight(w.dp(48));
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
        if (dialog!=null && dialog.dark!=w.dark) show();
    }

    static String labelWithImages(JSONObject node) {
        String label=WorkspaceWidgets.queueLabel(node);
        int count=WorkspaceProtocol.queuedImageCount(node);
        return count==0?label:(label.isEmpty()?"待发":label)+" · 图片 "+count+" 张";
    }

    void bind(JSONObject node,boolean queueMode) {
        // Snapshot rows are replaced on refresh. Typing rebinds the same row on each keystroke.
        if (node!=null && node==bound && queueMode==boundMode) return;
        boolean wasWorking=bound!=null && "working".equals(bound.opt("liveState"));
        bound=node;
        boundMode=queueMode;
        if (node==null) {
            dismiss();
            setVisibility(GONE);
            state.setText("");
            summary.setText("");
            snippets=java.util.Collections.emptyList();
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
        if (wasWorking=="working".equals(node.opt("liveState"))
                && TextUtils.equals(state.getText(),label) && this.count==count && this.images==images
                && this.accepts==accepts && this.snippets.equals(snippets)
                && java.util.Objects.equals(current,controls)) return;
        this.count=count;
        this.images=images;
        this.accepts=accepts;
        this.snippets=snippets;
        controls=current;
        state.setText(label);
        state.setTextColor(issue?w.warning:w.accent);
        summary.setText(first);
        setContentDescription("查看"+title()+"，"+first);
        entry.setTooltipText(title());
        entry.setContentDescription("查看"+title());
        setVisibility(issue || count>0 || images>0?VISIBLE:GONE);
        if (dialog!=null) {
            if (confirmation!=null) {
                confirmation.dismiss();
                confirmation=null;
                Toast.makeText(w.activity,"队列已更新，请重新核对。",Toast.LENGTH_SHORT).show();
            }
            render();
        }
    }

    private String title() {
        return "发送队列 · "+state.getText();
    }

    void show() {
        if (bound==null || !entry.isShown() || w.activity.isFinishing() || w.activity.isDestroyed()) return;
        dismiss();
        dialog=new QueueSheet(w);
        dialog.setOnDismissListener(d->{ if (dialog==d) dismiss(); });
        dialog.show();
        render();
    }

    private void render() {
        int version=++generation;
        dialog.render(count,images,accepts,bound,controls,snippets,change->action(version,change));
    }

    private boolean valid(int version) {
        return version==generation && dialog!=null && dialog.isShowing() && handler!=null;
    }

    private void action(int version,QueueControls.Change change) {
        if (!valid(version) || confirmation!=null) return;
        if (change.withdraws() && (canWithdraw==null || !canWithdraw.getAsBoolean())) {
            Toast.makeText(w.activity,"请先清空输入框并移除附件，再撤回修改。",Toast.LENGTH_LONG).show();
            return;
        }
        Runnable submit=()->{
            if (!valid(version)) return;
            dismiss();
            handler.apply(change);
        };
        if (change.prompt.isEmpty()) { submit.run(); return; }
        confirmation=new AlertDialog.Builder(w.activity).setTitle(change.label)
            .setMessage(change.prompt).setNegativeButton("取消",null)
            .setPositiveButton(change.label,(d,i)->{ if (confirmation==d) submit.run(); }).show();
        confirmation.setOnDismissListener(d->{ if (confirmation==d) confirmation=null; });
    }

    void dismiss() {
        generation++;
        if (confirmation!=null) confirmation.dismiss();
        confirmation=null;
        if (dialog!=null) dialog.dismiss();
        dialog=null;
    }
}
