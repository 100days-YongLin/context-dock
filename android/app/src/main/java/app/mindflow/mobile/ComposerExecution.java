package app.mindflow.mobile;

import android.app.AlertDialog;
import android.graphics.drawable.InsetDrawable;
import android.text.TextUtils;
import android.view.Gravity;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.RadioButton;
import android.widget.RadioGroup;
import android.widget.TextView;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.HashSet;
import java.util.regex.Pattern;

import static app.mindflow.mobile.WorkspaceProtocol.*;

/** Displays the verified catalog. Selection is a request, never a local change of executor. */
final class ComposerExecution extends LinearLayout {
    private static final Pattern CONTROL=Pattern.compile("\\p{C}");
    private static final String[] FIELDS={"model","effort","host","browser"};
    private static final String[] TITLES={"模型","推理强度","运行设备","后台浏览器"};
    private final WorkspaceWidgets w;
    private final Button[] controls=new Button[FIELDS.length];
    private final Group[] groups=new Group[FIELDS.length];
    private Group context;
    private WorkspaceComposer.Execution actions;
    private boolean enabled,attachments;
    private AlertDialog dialog;

    /** Shared by the shield and the full execution form. Never offers a device grant. */
    static final class TaskAccess extends LinearLayout {
        private final TextView ceiling;
        private final RadioButton limited,inherit;
        private final String original;

        TaskAccess(WorkspaceWidgets w,JSONObject catalog) {
            super(w.activity);
            original=taskLimit(catalog);
            setOrientation(VERTICAL);
            addView(w.text("任务权限",14,w.fg,true));
            ceiling=w.text("",13,w.muted,false);
            addView(ceiling);
            RadioGroup choices=new RadioGroup(w.activity);
            limited=choice(w,choices,"仅使用默认权限");
            inherit=choice(w,choices,"遵循执行机本机授权");
            choices.check(("default".equals(original)?limited:inherit).getId());
            addView(choices);
            addView(w.text("下轮生效。遵循本机授权时仍受 Hub 限制，手机不能开启设备的完全访问权限。",13,w.muted,false));
        }

        private RadioButton choice(WorkspaceWidgets w,RadioGroup group,String label) {
            RadioButton b=new RadioButton(w.activity);
            b.setId(generateViewId());
            b.setText(label);
            b.setTextSize(14);
            b.setTextColor(w.fg);
            b.setMinHeight(w.dp(44));
            group.addView(b,-1,-2);
            return b;
        }

        void worker(JSONObject row) {
            ceiling.setText(str(row,"label")+" · "+deviceLimit(row));
        }

        JSONObject apply(JSONObject input,JSONObject catalog) {
            String selected=limited.isChecked()?"default":inherit.isChecked()?"inherit":original;
            // A change of model alone must not reset restrictions on descendants.
            return original.equals(selected)?input:withTaskLimit(input,catalog,selected);
        }
    }

    ComposerExecution(WorkspaceWidgets widgets) {
        super(widgets.activity);
        w=widgets;
        setGravity(Gravity.CENTER_VERTICAL);
        setVisibility(GONE);
        for (int i=0;i<FIELDS.length;i++) {
            final int index=i;
            Button b=w.button(TITLES[i],false,()->choose(index));
            b.setSingleLine();
            b.setEllipsize(TextUtils.TruncateAt.END);
            b.setTextSize(12);
            addView(b,new LayoutParams(0,w.dp(44),i==0?1.32f:i==3?1.3f:1f));
            controls[i]=b;
        }
        refreshTheme();
    }

    void refreshTheme() {
        for (int i=0;i<controls.length;i++) {
            Button b=controls[i];
            b.setTextColor(i==1 || i==3?w.accent:w.fg);
            b.setBackground(i==3?new InsetDrawable(w.pill(w.soft,8),0,w.dp(7),0,w.dp(7)):null);
            w.pad(b,3,0);
        }
    }

    private static final class Group {
        final ArrayList<String> ids=new ArrayList<>(), labels=new ArrayList<>();
        final boolean children;
        String current="";
        final String selected;
        Group(JSONObject source,boolean allowChildren) {
            selected=str(source,"current");
            children=allowChildren && Boolean.TRUE.equals(source.opt("includeChildren"));
            JSONArray rows=array(source,"options");
            if (rows.length()>256) return;
            HashSet<String> seen=new HashSet<>();
            for (int i=0;i<rows.length();i++) {
                JSONObject item=rows.optJSONObject(i);
                String id=str(item,"id"),label=str(item,"label").trim();
                if (id.isEmpty() || id.length()>256 || label.isEmpty() || label.length()>128
                        || CONTROL.matcher(label).find() || CONTROL.matcher(id).find()) continue;
                if (!seen.add(id)) {
                    ids.clear();
                    labels.clear();
                    current="";
                    return;
                }
                if (id.equals(selected)) {
                    current=label;
                    if (!children) continue;
                }
                if (item.has("disabled") && !Boolean.FALSE.equals(item.opt("disabled"))) continue;
                ids.add(id);
                labels.add(label);
            }
        }
        boolean same(Group other) {
            return other!=null && children==other.children && selected.equals(other.selected) && current.equals(other.current)
                && ids.equals(other.ids) && labels.equals(other.labels);
        }
    }

    void bind(JSONObject catalog,boolean available,WorkspaceComposer.Execution handler) {
        boolean active=available && handler!=null && catalog!=null;
        if (!active) dismiss();
        actions=handler;
        enabled=active;
        attachments=active && Boolean.TRUE.equals(catalog.opt("canAttach"));
        JSONObject inputs=catalog==null || handler==null?null:catalog.optJSONObject("context");
        Group next=inputs==null?null:new Group(inputs,false);
        if (next==null?context!=null:!next.same(context)) {
            dismiss();
            context=next;
        }
        int visible=0;
        for (int i=0;i<controls.length;i++) {
            JSONObject source=catalog==null || handler==null?null:catalog.optJSONObject(FIELDS[i]);
            Button b=controls[i];
            if (source==null) {
                if (groups[i]!=null) dismiss();
                groups[i]=null;
                b.setVisibility(GONE);
                continue;
            }
            Group group=new Group(source,!catalog.optBoolean("singleEngineTask"));
            if (!group.same(groups[i])) {
                dismiss();
                groups[i]=group;
                String caption=group.current.isEmpty()?TITLES[i]:group.current;
                String description=TITLES[i]+(group.current.isEmpty()?"，当前值未确认":"，"+group.current);
                b.setText(i==3?TITLES[i]:caption);
                b.setContentDescription(description);
                b.setTooltipText(description);
            }
            WorkspaceWidgets.enable(b,active && !group.ids.isEmpty());
            b.setVisibility(VISIBLE);
            visible++;
        }
        setVisibility(visible==0?GONE:VISIBLE);
    }

    boolean canMount() { return enabled && context!=null && !context.ids.isEmpty(); }

    void mount() {
        if (!canMount() || !isAttachedToWindow() || w.activity.isFinishing() || w.activity.isDestroyed()) return;
        dismiss();
        Group items=context;
        dialog=new AlertDialog.Builder(w.activity).setTitle("添加上下文资料到当前任务")
            .setItems(items.labels.toArray(new String[0]),(source,position)->{
                if (source!=dialog || !canMount() || items!=context) return;
                dialog=null;
                actions.apply("context",items.ids.get(position),false);
            }).setNegativeButton("取消",null).show();
        watchDismiss();
    }

    boolean canAttach() { return attachments; }

    void attach() {
        if (attachments && actions!=null) actions.attach();
    }

    private boolean ready(int index,Group group) {
        return enabled && actions!=null && group!=null && groups[index]==group
            && controls[index].isShown() && controls[index].isEnabled()
            && !w.activity.isFinishing() && !w.activity.isDestroyed();
    }

    private void choose(int index) {
        Group group=groups[index];
        if (!ready(index,group)) return;
        dismiss();
        String title=TITLES[index]+(group.current.isEmpty()?"":" · "+group.current);
        dialog=new AlertDialog.Builder(w.activity).setTitle(title)
            .setItems(group.labels.toArray(new String[0]),(source,position)->{
                if (source!=dialog || !ready(index,group)) return;
                confirm(index,group,position);
            }).setNegativeButton("取消",null).show();
        watchDismiss();
    }

    private void confirm(int index,Group group,int position) {
        String label=group.labels.get(position);
        boolean children=group.children && !group.ids.get(position).contains("::");
        AlertDialog.Builder builder=new AlertDialog.Builder(w.activity)
            .setTitle(TITLES[index]+" · "+label)
            .setMessage(children?"选择应用范围":"仅应用于当前任务")
            .setNegativeButton("取消",null);
        if (!group.selected.equals(group.ids.get(position)))
            builder.setPositiveButton("仅当前任务",(source,which)->apply(source,index,group,position,false));
        if (children) builder.setNeutralButton("包含子任务",(source,which)->apply(source,index,group,position,true));
        dialog=builder.show();
        watchDismiss();
    }

    private void apply(Object source,int index,Group group,int position,boolean children) {
        if (source!=dialog || !ready(index,group) || children && !group.children) return;
        dialog=null;
        actions.apply(FIELDS[index],group.ids.get(position),children);
    }

    private void watchDismiss() {
        dialog.setOnDismissListener(source->{ if (source==dialog) dialog=null; });
    }

    void dismiss() {
        if (dialog!=null) dialog.dismiss();
        dialog=null;
    }
}
