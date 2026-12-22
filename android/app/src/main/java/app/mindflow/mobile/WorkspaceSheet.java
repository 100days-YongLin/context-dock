package app.mindflow.mobile;

import android.app.AlertDialog;
import android.graphics.Color;
import android.graphics.drawable.ColorDrawable;
import android.graphics.drawable.GradientDrawable;
import android.os.Build;
import android.os.Bundle;
import android.view.Gravity;
import android.view.View;
import android.view.Window;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.view.inputmethod.InputMethodManager;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ListView;
import android.widget.ScrollView;
import android.widget.TextView;

import static android.view.ViewGroup.LayoutParams.MATCH_PARENT;
import static android.view.ViewGroup.LayoutParams.WRAP_CONTENT;

/** Fixed heading and actions, one independently scrolling body. Callers own submission and dismissal. */
final class WorkspaceSheet extends AlertDialog {
    private final WorkspaceWidgets w;
    private final LinearLayout panel;
    private final TextView heading;
    private final Button close;
    private final Button[] buttons=new Button[3];
    private LinearLayout actions;
    private ListView list;
    private EditText input;
    private boolean cancelable=true;

    WorkspaceSheet(WorkspaceWidgets ui,String title) {
        super(ui.activity,ui.dark?android.R.style.Theme_Material_NoActionBar:
            android.R.style.Theme_Material_Light_NoActionBar);
        w=ui;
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
        heading=w.text(title,19,w.fg,true);
        if (Build.VERSION.SDK_INT>=28) heading.setAccessibilityHeading(true);
        header.addView(heading,WorkspaceWidgets.grow());
        close=w.button("关闭",false,this::cancel);
        close.setTextColor(w.muted);
        close.setBackground(w.pill(w.recessed,24));
        ActionIcon.apply(close,ActionIcon.Symbol.CLOSE);
        header.addView(close,w.dp(48),w.dp(48));
        panel.addView(header,MATCH_PARENT,WRAP_CONTENT);
        divider();
        setTitle(title);
    }

    @Override public void setTitle(CharSequence value) {
        super.setTitle(value);
        if (heading!=null) heading.setText(value);
    }

    private void divider() {
        View divider=new View(w.activity);
        divider.setBackgroundColor(w.border);
        panel.addView(divider,MATCH_PARENT,Math.max(1,w.dp(1)/2));
    }

    void content(View view) {
        if (view instanceof ListView rows) list=rows;
        else if (!(view instanceof ScrollView)) {
            ScrollView scroll=new ScrollView(w.activity);
            scroll.setOverScrollMode(View.OVER_SCROLL_IF_CONTENT_SCROLLS);
            scroll.addView(view,MATCH_PARENT,WRAP_CONTENT);
            view=scroll;
        }
        panel.addView(view,2,new LinearLayout.LayoutParams(MATCH_PARENT,WRAP_CONTENT,1));
    }

    void footer(View view) {
        divider();
        LinearLayout.LayoutParams lp=new LinearLayout.LayoutParams(MATCH_PARENT,WRAP_CONTENT);
        lp.setMargins(w.dp(16),w.dp(10),w.dp(16),w.dp(10));
        panel.addView(view,lp);
    }

    Button action(int which,String label,Runnable run) {
        if (actions==null) {
            actions=w.box(false);
            actions.setBaselineAligned(false);
            footer(actions);
        }
        Button button=w.button(label,which==BUTTON_POSITIVE,()->{
            if (isShowing() && run!=null) run.run();
        });
        button.setMinHeight(w.dp(48));
        w.pad(button,6,6);
        if (which==BUTTON_NEUTRAL) button.setBackground(w.pill(w.soft,12));
        LinearLayout.LayoutParams lp=WorkspaceWidgets.grow();
        if (actions.getChildCount()>0) lp.setMarginStart(w.dp(10));
        actions.addView(button,lp);
        buttons[-which-1]=button;
        return button;
    }

    void editor(EditText field) { input=field; }

    @Override public ListView getListView() { return list; }

    @Override public Button getButton(int which) {
        if (which<=BUTTON_POSITIVE && which>=BUTTON_NEUTRAL && buttons[-which-1]!=null)
            return buttons[-which-1];
        // AlertDialog supplies a hidden button for any omitted scope.
        return super.getButton(which);
    }

    @Override public void setCancelable(boolean allow) {
        super.setCancelable(allow);
        cancelable=allow;
        if (close!=null) WorkspaceWidgets.enable(close,allow);
    }

    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        Window window=getWindow();
        window.setBackgroundDrawable(new ColorDrawable(Color.TRANSPARENT));
        window.addFlags(WindowManager.LayoutParams.FLAG_DIM_BEHIND);
        window.setDimAmount(w.dark?.56f:.36f);
        if (input!=null) window.clearFlags(WindowManager.LayoutParams.FLAG_ALT_FOCUSABLE_IM);
        window.setSoftInputMode((input==null?WindowManager.LayoutParams.SOFT_INPUT_STATE_ALWAYS_HIDDEN:
            WindowManager.LayoutParams.SOFT_INPUT_STATE_ALWAYS_VISIBLE)|WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE);
        FrameLayout root=new FrameLayout(w.activity);
        root.setOnClickListener(v->{ if (cancelable) cancel(); });
        root.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
        root.addView(panel,new FrameLayout.LayoutParams(MATCH_PARENT,WRAP_CONTENT,Gravity.BOTTOM|Gravity.CENTER_HORIZONTAL));
        if (Build.VERSION.SDK_INT>=30) {
            window.setDecorFitsSystemWindows(false);
            window.setNavigationBarContrastEnforced(false);
            window.setNavigationBarColor(Color.TRANSPARENT);
            window.setStatusBarColor(Color.TRANSPARENT);
            root.setOnApplyWindowInsetsListener((v,insets)->{
                android.graphics.Insets safe=insets.getInsets(WindowInsets.Type.systemBars()|WindowInsets.Type.displayCutout());
                int keyboard=insets.getInsets(WindowInsets.Type.ime()).bottom;
                root.setPadding(safe.left,safe.top,safe.right,keyboard);
                panel.setPadding(0,0,0,Math.max(0,safe.bottom-keyboard));
                return WindowInsets.CONSUMED;
            });
            int mask=WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS;
            window.getInsetsController().setSystemBarsAppearance(w.dark?0:mask,mask);
        } else {
            root.setFitsSystemWindows(true);
            window.setNavigationBarColor(w.surface);
            window.getDecorView().setSystemUiVisibility(w.dark?0:View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR);
        }
        setContentView(root);
        window.setLayout(MATCH_PARENT,MATCH_PARENT);
        if (input!=null) {
            input.requestFocus();
            input.post(()->{
                if (isShowing() && input.isEnabled() && input.hasFocus())
                    input.getContext().getSystemService(InputMethodManager.class).showSoftInput(input,InputMethodManager.SHOW_IMPLICIT);
            });
        }
    }
}
