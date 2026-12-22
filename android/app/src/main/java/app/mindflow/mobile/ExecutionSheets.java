package app.mindflow.mobile;

import android.app.AlertDialog;
import android.graphics.drawable.ColorDrawable;
import android.graphics.drawable.InsetDrawable;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.ArrayAdapter;
import android.widget.LinearLayout;
import android.widget.ListView;
import android.widget.TextView;

import java.util.function.BiConsumer;
import app.mindflow.mobile.ComposerExecution.Group;

/** Present only verified labels. The composer retains the IDs and owns the live selection. */
final class ExecutionSheets {
    private ExecutionSheets() {}

    static WorkspaceSheet options(WorkspaceWidgets w,String title,Group group,boolean mounting,
                                  BiConsumer<WorkspaceSheet,Integer> choose) {
        WorkspaceSheet sheet=new WorkspaceSheet(w,title);
        ListView list=new ListView(w.activity);
        list.setSaveEnabled(false);
        list.setDivider(new InsetDrawable(new ColorDrawable(w.border),w.dp(6),0,w.dp(6),0));
        list.setDividerHeight(Math.max(1,w.dp(1)/2));
        list.setPadding(w.dp(14),w.dp(6),w.dp(14),w.dp(12));
        // A single-task catalog omits the current value from actionable choices.
        if (!mounting && !group.ids.contains(group.selected)) {
            LinearLayout intro=w.box(true);
            w.pad(intro,6,12);
            intro.addView(w.text("当前",13,w.muted,true));
            boolean unknown=group.current.isEmpty();
            TextView value=w.text(unknown?"当前值未确认":group.current,16,unknown?w.warning:w.accent,true);
            value.setPadding(0,w.dp(4),0,w.dp(14));
            intro.addView(value);
            intro.addView(w.text("可选项",13,w.muted,true));
            list.addHeaderView(intro,group.current,false);
        }
        list.setAdapter(new ArrayAdapter<String>(w.activity,android.R.layout.simple_list_item_1,group.labels) {
            @Override public View getView(int i,View recycled,ViewGroup parent) {
                Choice row=recycled instanceof Choice c?c:new Choice(w);
                row.bind(w,group.labels.get(i),group.ids.get(i).equals(group.selected));
                return row;
            }
        });
        list.setOnItemClickListener((parent,row,position,id)->{
            int index=position-list.getHeaderViewsCount();
            if (sheet.isShowing() && index>=0 && index<group.ids.size()) choose.accept(sheet,index);
        });
        sheet.content(list);
        sheet.action(AlertDialog.BUTTON_NEGATIVE,"取消",sheet::cancel);
        return sheet;
    }

    private static final class Choice extends LinearLayout {
        final TextView label,end;
        Choice(WorkspaceWidgets w) {
            super(w.activity);
            setGravity(Gravity.CENTER_VERTICAL);
            setMinimumHeight(w.dp(58));
            w.pad(this,8,13);
            label=w.text("",16,w.fg,false);
            label.setLineSpacing(w.dp(2),1);
            addView(label,WorkspaceWidgets.grow());
            end=w.text("",13,w.accent,true);
            LayoutParams lp=new LayoutParams(-2,-2);
            lp.setMarginStart(w.dp(12));
            addView(end,lp);
        }

        void bind(WorkspaceWidgets w,String name,boolean current) {
            label.setText(name);
            label.setTextColor(current?w.accent:w.fg);
            end.setText(current?"当前":"›");
            end.setTextSize(current?13:22);
            end.setTextColor(current?w.accent:w.muted);
            end.setBackground(current?w.pill(w.soft,12):null);
            w.pad(end,current?10:4,current?5:0);
            setContentDescription(current?name+"，当前，可应用到子任务":name);
        }
    }

    static WorkspaceSheet confirmation(WorkspaceWidgets w,String title,Group group,int i,
                                       BiConsumer<WorkspaceSheet,Boolean> apply) {
        String label=group.labels.get(i);
        boolean children=group.allowsChildren(i),same=group.selected.equals(group.ids.get(i));
        WorkspaceSheet sheet=new WorkspaceSheet(w,"确认"+title);
        LinearLayout content=w.box(true);
        w.pad(content,18,16);
        if (!same) {
            TextView previous=w.text("当前 · "+(group.current.isEmpty()?"未确认":group.current),14,w.muted,false);
            previous.setPadding(w.dp(4),0,w.dp(4),w.dp(12));
            content.addView(previous);
        }
        TextView target=w.text(label,17,w.accent,true);
        target.setBackground(w.pill(w.soft,14));
        w.pad(target,14,13);
        content.addView(target,-1,-2);
        String hint=same?"当前任务已使用此设置。继续将同步到子任务。":
            children?"选择应用范围。包含子任务会同时更改它们的设置。":"仅应用于当前任务";
        if (group.ids.get(i).contains("::"))
            hint+="。保留原对话，下次确认发送普通消息后由新引擎接手。";
        TextView note=w.text(hint,14,w.muted,false);
        note.setPadding(w.dp(4),w.dp(12),w.dp(4),0);
        content.addView(note);
        sheet.content(content);
        sheet.action(AlertDialog.BUTTON_NEGATIVE,"取消",sheet::cancel);
        if (children) sheet.action(AlertDialog.BUTTON_NEUTRAL,"包含子任务",()->apply.accept(sheet,true));
        if (!same) sheet.action(AlertDialog.BUTTON_POSITIVE,"仅当前任务",()->apply.accept(sheet,false));
        return sheet;
    }
}
