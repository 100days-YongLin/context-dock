package app.mindflow.mobile;

import android.content.res.ColorStateList;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.InsetDrawable;
import android.view.ViewTreeObserver;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.ProgressBar;

import java.util.function.BooleanSupplier;

/** Reflect the existing stop control without gaining any ability to send requests. */
final class FeedProcessing extends LinearLayout implements ViewTreeObserver.OnPreDrawListener {
    private final Button source, action;
    private final BooleanSupplier current;

    FeedProcessing(WorkspaceWidgets w,Button source,BooleanSupplier current) {
        super(w.activity);
        this.source=source;
        this.current=current;
        setGravity(android.view.Gravity.CENTER_VERTICAL);
        setMinimumHeight(w.dp(44));
        ProgressBar spinner=new ProgressBar(w.activity,null,android.R.attr.progressBarStyleSmall);
        spinner.setIndeterminateTintList(ColorStateList.valueOf(w.muted));
        spinner.setImportantForAccessibility(IMPORTANT_FOR_ACCESSIBILITY_NO);
        addView(spinner,w.dp(16),w.dp(16));
        LayoutParams status=new LayoutParams(LayoutParams.WRAP_CONTENT,LayoutParams.WRAP_CONTENT);
        status.setMarginStart(w.dp(6));
        addView(w.text("正在处理…",12,w.muted,false),status);
        action=w.button("停止处理",false,()->{
            if (available() && source.isEnabled()) source.performClick();
        });
        action.setContentDescription("停止本轮处理，需确认");
        action.setTextSize(12);
        action.setTextColor(w.warning);
        GradientDrawable pill=w.pill(w.dark?0x2eef4444:0x1cdc2626,16);
        pill.setStroke(Math.max(1,w.dp(1)),w.dark?0x6bf87171:0x4ddc2626);
        action.setBackground(new InsetDrawable(pill,0,w.dp(7),0,w.dp(7)));
        w.pad(action,10,7);
        ActionIcon.leading(action,ActionIcon.Symbol.STOP,w.warning);
        LayoutParams params=new LayoutParams(LayoutParams.WRAP_CONTENT,LayoutParams.WRAP_CONTENT);
        params.setMarginStart(w.dp(8));
        addView(action,params);
        action.setVisibility(GONE);
    }

    private boolean available() {
        return source!=null && isAttachedToWindow() && source.isShown() && current.getAsBoolean();
    }

    @Override protected void onAttachedToWindow() {
        super.onAttachedToWindow();
        if (source!=null) getViewTreeObserver().addOnPreDrawListener(this);
    }

    @Override protected void onDetachedFromWindow() {
        if (source!=null) getViewTreeObserver().removeOnPreDrawListener(this);
        super.onDetachedFromWindow();
    }

    @Override public boolean onPreDraw() {
        boolean visible=available();
        action.setVisibility(visible?VISIBLE:GONE);
        if (visible && action.isEnabled()!=source.isEnabled()) WorkspaceWidgets.enable(action,source.isEnabled());
        return true;
    }
}
