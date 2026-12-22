package app.mindflow.mobile;

import android.app.AlertDialog;
import android.graphics.Color;
import android.graphics.drawable.ColorDrawable;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.InsetDrawable;
import android.os.Build;
import android.os.Bundle;
import android.view.Gravity;
import android.view.View;
import android.view.Window;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.PopupMenu;
import android.widget.ScrollView;
import android.widget.TextView;
import org.json.JSONObject;

import java.util.List;
import java.util.function.Consumer;

import static android.view.ViewGroup.LayoutParams.*;
import static app.mindflow.mobile.WorkspaceWidgets.grow;

/** Bottom sheet with a fixed heading and separate whole-queue action. No dispatch authority. */
final class QueueSheet extends AlertDialog {
    private final WorkspaceWidgets w;
    final boolean dark;
    private final LinearLayout panel,body,footer;
    private final TextView countLabel;
    private final Button close;
    private final ScrollView scroll;
    private PopupMenu menu;

    QueueSheet(WorkspaceWidgets ui) {
        super(ui.activity,ui.dark?android.R.style.Theme_Material_NoActionBar:
            android.R.style.Theme_Material_Light_NoActionBar);
        w=ui;
        dark=ui.dark;
        panel=new LinearLayout(w.activity) {
            @Override protected void onMeasure(int width,int height) {
                int available=MeasureSpec.getSize(height);
                int limit=available-Math.min(w.dp(72),available/10);
                super.onMeasure(MeasureSpec.makeMeasureSpec(Math.min(MeasureSpec.getSize(width),w.dp(600)),MeasureSpec.EXACTLY),
                    MeasureSpec.makeMeasureSpec(limit,MeasureSpec.AT_MOST));
            }
        };
        panel.setOrientation(LinearLayout.VERTICAL);
        panel.setClickable(true);
        panel.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
        panel.setSaveFromParentEnabled(false);
        GradientDrawable surface=w.pill(w.surface,0);
        float r=w.dp(24);
        surface.setCornerRadii(new float[]{r,r,r,r,0,0,0,0});
        panel.setBackground(surface);
        LinearLayout header=w.box(false);
        header.setPadding(w.dp(20),w.dp(9),w.dp(8),w.dp(8));
        TextView heading=w.text("待发消息",19,w.fg,true);
        if (Build.VERSION.SDK_INT>=28) heading.setAccessibilityHeading(true);
        header.addView(heading);
        countLabel=w.line("",13,w.accent,true);
        countLabel.setMaxWidth(w.dp(76));
        countLabel.setGravity(Gravity.CENTER);
        countLabel.setMinWidth(w.dp(26));
        countLabel.setBackground(w.pill(w.soft,16));
        w.pad(countLabel,8,2);
        LinearLayout.LayoutParams countParams=new LinearLayout.LayoutParams(WRAP_CONTENT,WRAP_CONTENT);
        countParams.leftMargin=w.dp(9);
        header.addView(countLabel,countParams);
        header.addView(new View(w.activity),new LinearLayout.LayoutParams(0,0,1));
        close=icon("关闭","关闭待发消息",ActionIcon.Symbol.CLOSE,this::dismiss);
        close.setBackground(w.pill(w.recessed,24));
        header.addView(close,w.dp(48),w.dp(48));
        panel.addView(header,MATCH_PARENT,WRAP_CONTENT);
        divider(panel,0);
        body=w.box(true);
        body.setPadding(0,w.dp(4),0,w.dp(8));
        scroll=new ScrollView(w.activity);
        scroll.setOverScrollMode(View.OVER_SCROLL_IF_CONTENT_SCROLLS);
        scroll.addView(body,MATCH_PARENT,WRAP_CONTENT);
        panel.addView(scroll,new LinearLayout.LayoutParams(MATCH_PARENT,WRAP_CONTENT,1));
        footer=w.box(true);
        panel.addView(footer,MATCH_PARENT,WRAP_CONTENT);
    }

    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        Window window=getWindow();
        window.setBackgroundDrawable(new ColorDrawable(Color.TRANSPARENT));
        window.addFlags(WindowManager.LayoutParams.FLAG_DIM_BEHIND);
        window.setDimAmount(dark?.56f:.36f);
        window.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_STATE_ALWAYS_HIDDEN
            | WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE);
        FrameLayout root=new FrameLayout(w.activity);
        root.setOnClickListener(v->cancel());
        root.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
        root.addView(panel,new FrameLayout.LayoutParams(MATCH_PARENT,WRAP_CONTENT,Gravity.BOTTOM|Gravity.CENTER_HORIZONTAL));
        if (Build.VERSION.SDK_INT>=30) {
            window.setDecorFitsSystemWindows(false);
            window.setNavigationBarContrastEnforced(false);
            window.setNavigationBarColor(Color.TRANSPARENT);
            window.setStatusBarColor(Color.TRANSPARENT);
            root.setOnApplyWindowInsetsListener((v,insets)->{
                android.graphics.Insets safe=insets.getInsets(WindowInsets.Type.systemBars()
                    | WindowInsets.Type.displayCutout() | WindowInsets.Type.ime());
                root.setPadding(safe.left,safe.top,safe.right,0);
                panel.setPadding(0,0,0,safe.bottom);
                return WindowInsets.CONSUMED;
            });
            int mask=WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS;
            window.getInsetsController().setSystemBarsAppearance(dark?0:mask,mask);
        } else {
            root.setFitsSystemWindows(true);
            window.setNavigationBarColor(w.surface);
            window.getDecorView().setSystemUiVisibility(dark?0:View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR);
        }
        setContentView(root);
        window.setLayout(MATCH_PARENT,MATCH_PARENT);
    }

    @Override public Button getButton(int which) {
        return which==BUTTON_POSITIVE?close:super.getButton(which);
    }

    @Override public void dismiss() {
        closeMenu();
        super.dismiss();
    }

    private void closeMenu() {
        PopupMenu previous=menu;
        menu=null;
        if (previous!=null) previous.dismiss();
    }

    private void divider(LinearLayout parent,int start) {
        View line=new View(w.activity);
        line.setBackgroundColor(w.border);
        LinearLayout.LayoutParams lp=new LinearLayout.LayoutParams(MATCH_PARENT,Math.max(1,w.dp(1)/2));
        lp.setMarginStart(w.dp(start));
        parent.addView(line,lp);
    }

    private Button icon(String name,String description,ActionIcon.Symbol symbol,Runnable click) {
        Button button=w.button(name,false,click);
        button.setBackgroundColor(Color.TRANSPARENT);
        button.setTextColor(w.muted);
        return ActionIcon.apply(button,symbol,description);
    }

    private Button action(QueueControls.Change change,Consumer<QueueControls.Change> select) {
        Button button=w.button(change.label,false,()->select.accept(change));
        button.setMinHeight(w.dp(48));
        button.setMinWidth(w.dp(48));
        button.setTextSize(14);
        button.setTypeface(android.graphics.Typeface.DEFAULT_BOLD);
        button.setBackground(new InsetDrawable(w.pill(w.soft,12),0,w.dp(6),0,w.dp(6)));
        w.pad(button,11,7);
        return button;
    }

    void render(int count,int images,boolean accepts,JSONObject node,QueueControls controls,
                List<String> snippets,Consumer<QueueControls.Change> select) {
        closeMenu();
        body.removeAllViews();
        footer.removeAllViews();
        countLabel.setText(count<0?"?":String.valueOf(count));
        countLabel.setContentDescription(count<0?"数量未知":count+" 条待发消息");
        boolean full=controls!=null && !controls.items.isEmpty();
        boolean issue=WorkspaceWidgets.queueIssue(node);
        if (issue) warning(node,controls==null?null:controls.resume,select);
        String meta=images>0?"图片 "+images+" 张":"";
        if (!full && count>0) {
            if (!meta.isEmpty()) meta+="  ·  ";
            meta+=snippets.isEmpty()?"暂无可用预览":"待发摘要"+(snippets.size()<count?"  ·  仅显示 "+snippets.size()+" 条":"");
        }
        if (!meta.isEmpty()) {
            TextView note=w.text(meta,13,w.muted,true);
            w.pad(note,20,9);
            body.addView(note);
        }
        if (count<=0) {
            TextView message=w.text(count<0?"暂时无法获取待发数量":"暂无待发消息",16,w.fg,true);
            message.setGravity(Gravity.CENTER);
            message.setPadding(w.dp(16),w.dp(26),w.dp(16),w.dp(8));
            body.addView(message);
        }
        int size=full?controls.items.size():snippets.size();
        for (int i=0;i<size;i++) {
            if (i>0) divider(body,48);
            QueueControls.Item item=full?controls.items.get(i):null;
            row(i+1,item==null?snippets.get(i):item.text,item,select);
        }
        if (!issue && (count<=0 || !accepts && "working".equals(node.opt("liveState")))) {
            String hint=count<0?"请刷新后重试":accepts?"排队发送的消息会在当前轮结束后依次发送":
                "working".equals(node.opt("liveState"))?"暂不可继续排队":"";
            if (!hint.isEmpty()) {
                TextView text=w.text(hint,14,w.muted,false);
                if (count<=0) text.setGravity(Gravity.CENTER);
                w.pad(text,20,10);
                body.addView(text);
            }
        }
        if (controls!=null && controls.merge!=null) {
            divider(footer,0);
            Button merge=action(controls.merge,select);
            merge.setBackground(w.pill(w.soft,14));
            merge.setContentDescription("合并待发，按顺序合为一条，保留附件，不立即发送");
            LinearLayout.LayoutParams lp=new LinearLayout.LayoutParams(MATCH_PARENT,WRAP_CONTENT);
            lp.setMargins(w.dp(16),w.dp(12),w.dp(16),w.dp(12));
            footer.addView(merge,lp);
        }
        footer.setVisibility(footer.getChildCount()>0?View.VISIBLE:View.GONE);
    }

    private void warning(JSONObject node,QueueControls.Change resume,Consumer<QueueControls.Change> select) {
        boolean failed=node.optBoolean("queueFailed");
        LinearLayout box=w.box(true);
        w.pad(box,14,10);
        box.setBackground(w.pill(failed?0x18de5555:0x21d9a429,14));
        int ink=failed?w.warning:dark?0xffffcf79:0xff875400;
        box.addView(w.text(failed?"队列发送失败":"队列已暂停",15,ink,true));
        if (resume!=null) {
            Button restore=action(resume,select);
            box.addView(restore,WRAP_CONTENT,WRAP_CONTENT);
        } else {
            TextView reason=w.text("请在执行电脑上核对并恢复队列",14,w.fg,false);
            reason.setPadding(0,w.dp(4),0,0);
            box.addView(reason);
        }
        LinearLayout.LayoutParams lp=new LinearLayout.LayoutParams(MATCH_PARENT,WRAP_CONTENT);
        lp.setMargins(w.dp(16),w.dp(10),w.dp(16),w.dp(6));
        body.addView(box,lp);
    }

    private void row(int number,String text,QueueControls.Item item,Consumer<QueueControls.Change> select) {
        LinearLayout row=w.box(false);
        row.setPadding(w.dp(12),w.dp(6),w.dp(8),w.dp(6));
        TextView index=w.text(item==null?"•":String.valueOf(number),13,w.muted,true);
        index.setGravity(Gravity.CENTER);
        index.setMinWidth(w.dp(28));
        index.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
        row.addView(index);
        TextView message=w.text(text,16,w.fg,false);
        message.setContentDescription((item==null?"摘要":"第 "+number+" 条")+"，"+text);
        message.setLineSpacing(w.dp(2),1.05f);
        message.setPadding(w.dp(8),w.dp(9),w.dp(8),w.dp(9));
        LinearLayout actions=w.box(false);
        if (item!=null) {
            QueueControls.Change primary=item.primary();
            if (primary!=null) {
                Button button=action(primary,select);
                button.setContentDescription(primary.label+"，第 "+number+" 条");
                actions.addView(button,WRAP_CONTENT,WRAP_CONTENT);
            }
            if (item.actions.size()>(primary==null?0:1)) {
                Button more=icon("更多","第 "+number+" 条，更多操作",ActionIcon.Symbol.MORE,
                    ()->more(actions,item,primary,select));
                actions.addView(more,w.dp(48),w.dp(48));
            }
        }
        if (actions.getChildCount()==0) row.addView(message,grow());
        else row.addView(new MessageLine(message,actions),grow());
        body.addView(row,MATCH_PARENT,WRAP_CONTENT);
    }

    // Let large type and long previews use the row width instead of squeezing
    // the message between its number and a fixed bank of controls.
    private final class MessageLine extends LinearLayout {
        final TextView message;
        final LinearLayout actions;
        MessageLine(TextView message,LinearLayout actions) {
            super(w.activity);
            this.message=message;
            this.actions=actions;
            setGravity(Gravity.CENTER_VERTICAL);
            addView(message,grow());
            addView(actions,WRAP_CONTENT,WRAP_CONTENT);
        }

        @Override protected void onMeasure(int width,int height) {
            int free=MeasureSpec.getSize(width);
            actions.measure(MeasureSpec.makeMeasureSpec(free,MeasureSpec.AT_MOST),
                MeasureSpec.makeMeasureSpec(0,MeasureSpec.UNSPECIFIED));
            float available=free-actions.getMeasuredWidth()-message.getPaddingLeft()-message.getPaddingRight();
            boolean stack=available<message.getTextSize()*8 ||
                message.getPaint().measureText(message.getText().toString())>4*available;
            int direction=stack?VERTICAL:HORIZONTAL;
            if (getOrientation()!=direction) {
                setOrientation(direction);
                LayoutParams copy=(LayoutParams)message.getLayoutParams();
                copy.width=stack?MATCH_PARENT:0;
                copy.weight=stack?0:1;
                ((LayoutParams)actions.getLayoutParams()).gravity=stack?Gravity.END:Gravity.CENTER_VERTICAL;
            }
            super.onMeasure(width,height);
        }
    }

    private void more(View anchor,QueueControls.Item item,QueueControls.Change primary,
                      Consumer<QueueControls.Change> select) {
        if (!isShowing() || !anchor.isShown() || menu!=null) return;
        PopupMenu popup=new PopupMenu(getContext(),anchor,Gravity.END);
        menu=popup;
        for (QueueControls.Change change:item.actions) {
            if (change==primary) continue;
            popup.getMenu().add(change.label).setOnMenuItemClickListener(option->{
                if (menu==popup) select.accept(change);
                return true;
            });
        }
        popup.setOnDismissListener(d->{ if (menu==d) menu=null; });
        popup.show();
    }
}
