package app.mindflow.mobile;

import android.animation.ValueAnimator;
import android.graphics.Canvas;
import android.graphics.ColorFilter;
import android.graphics.Matrix;
import android.graphics.Paint;
import android.graphics.PixelFormat;
import android.graphics.Rect;
import android.graphics.SweepGradient;
import android.graphics.drawable.Drawable;
import android.graphics.drawable.InsetDrawable;
import android.widget.TextView;
import android.os.PowerManager;
import android.os.SystemClock;
import android.view.View;
import android.view.animation.AnimationUtils;

/** Desktop conic beam and orbit. Only a visible draw can request another frame. */
class RunningLight extends Drawable {
    private final WorkspaceWidgets ui;
    private final boolean orbit;
    private final PowerManager power;
    private final Paint ink=new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Matrix rotation=new Matrix();
    private SweepGradient shader;
    private boolean dark;
    private final Runnable tick=this::invalidateSelf;

    RunningLight(WorkspaceWidgets ui,boolean orbit) {
        this.ui=ui;
        this.orbit=orbit;
        power=ui.activity.getSystemService(PowerManager.class);
    }

    static void row(View view,WorkspaceWidgets ui,boolean running) {
        if (running && !(view.getForeground() instanceof RunningLight))
            view.setForeground(new RunningLight(ui,false));
        else if (!running && view.getForeground() instanceof RunningLight) view.setForeground(null);
    }

    static boolean hasOrbit(TextView view) {
        return view.getCompoundDrawablesRelative()[0] instanceof RunningLight;
    }

    // Reserve the same space when the task stops, so titles do not rewrap.
    static void indicator(TextView view,WorkspaceWidgets ui,boolean running,int color) {
        if (running && hasOrbit(view)) return;
        Drawable icon=running?new RunningLight(ui,true):new InsetDrawable(ui.pill(color,4),ui.dp(3));
        icon.setBounds(0,0,ui.dp(12),ui.dp(12));
        view.setCompoundDrawablesRelative(icon,null,null,null);
    }

    private void palette() {
        dark=ui.dark;
        int mid=dark?0xffe8cf6a:0xffe0a320,peak=dark?0xfffff9e2:0xffc28108;
        if (orbit) {
            int track=dark?0x2ee5cd63:0x2ec49216;
            shader=new SweepGradient(0,0,new int[]{track,track,dark?0x8fe5cd63:0x8fc49216,mid,peak,track},
                new float[]{0,92/360f,215/360f,312/360f,352/360f,1});
        } else {
            shader=new SweepGradient(0,0,new int[]{0,0,dark?0x1c9ec1ff:0x1c2f75c3,
                dark?0x7aece4ca:0x80c48e1c,0,0,dark?0x2ecab43e:0x29daa21c,mid,peak,0},
                new float[]{0,96/360f,136/360f,172/360f,182/360f,246/360f,284/360f,330/360f,354/360f,1});
        }
    }

    @Override public final void draw(Canvas canvas) {
        if (!isVisible() || getBounds().isEmpty()) return;
        boolean animate=getCallback() instanceof View owner && owner.isShown()
            && owner.getWindowVisibility()==View.VISIBLE && ValueAnimator.areAnimatorsEnabled()
            && (power==null || !power.isPowerSaveMode());
        long now=animate?AnimationUtils.currentAnimationTimeMillis():0;
        if (paint(canvas,now) && animate) {
            // Cap redraws at 25 Hz, including on high refresh displays.
            unscheduleSelf(tick);
            scheduleSelf(tick,SystemClock.uptimeMillis()+40);
        }
    }

    final Paint brush(long now) {
        if (shader==null || dark!=ui.dark) palette();
        rotation.setRotate(RunningState.angle(now,orbit)-90);
        shader.setLocalMatrix(rotation);
        ink.setShader(shader);
        ink.setStyle(Paint.Style.STROKE);
        return ink;
    }

    protected boolean paint(Canvas canvas,long now) {
        Paint pen=brush(now);
        Rect b=getBounds();
        float x=b.exactCenterX(),y=b.exactCenterY();
        canvas.save();
        canvas.translate(x,y);
        if (orbit) {
            float r=Math.min(b.width(),b.height())*.5f;
            pen.setStrokeWidth(r*.26f);
            canvas.drawCircle(0,0,r*.85f,pen);
            pen.setShader(null);
            pen.setStyle(Paint.Style.FILL);
            pen.setColor(dark?0xffe5cd63:0xff815f08);
            canvas.drawCircle(0,0,r*.28f,pen);
        } else {
            float d=ui.activity.getResources().getDisplayMetrics().density;
            pen.setStrokeWidth(1.6f*d);
            float w=b.width()*.5f-d,h=b.height()*.5f-d;
            canvas.drawRoundRect(-w,-h,w,h,9*d,9*d,pen);
        }
        canvas.restore();
        return true;
    }

    @Override public boolean setVisible(boolean visible,boolean restart) {
        if (!visible) unscheduleSelf(tick);
        return super.setVisible(visible,restart);
    }

    @Override public void setAlpha(int alpha) { ink.setAlpha(alpha); }
    @Override public void setColorFilter(ColorFilter filter) { ink.setColorFilter(filter); }
    @Override public int getOpacity() { return PixelFormat.TRANSLUCENT; }
}
