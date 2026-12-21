package app.mindflow.mobile;

import android.graphics.Canvas;
import android.graphics.ColorFilter;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.PixelFormat;
import android.graphics.Rect;
import android.graphics.drawable.Drawable;
import android.text.method.TransformationMethod;
import android.view.View;
import android.widget.Button;
import android.widget.TextView;

/** Native line icons on a 24-unit grid. Configure the label and colour before binding. */
final class ActionIcon extends Drawable {
    enum Symbol {
        BACK, REFRESH, STOP, DEVICES, EXIT, SWITCH, MORE, UPDATE, MAP, LIST,
        MOON, SUN, FIT, ROOT, CLOSE, SEARCH, CHECK, ENTER, WIFI, HELP
    }

    private static final TransformationMethod ICON_ONLY=new TransformationMethod() {
        @Override public CharSequence getTransformation(CharSequence text,View view) { return ""; }
        @Override public void onFocusChanged(View view,CharSequence text,boolean focused,int direction,Rect rect) {}
    };

    /** Use with a wrap-content button. Leave its logical label, ripple and listener intact. */
    static Button apply(Button button,Symbol symbol) {
        return apply(button,symbol,button.getText());
    }

    static Button apply(Button button,Symbol symbol,CharSequence description) {
        int target=px(button,48), size=px(button,22), inset=(target-size)/2;
        button.setContentDescription(description);
        button.setTooltipText(description);
        button.setMinWidth(target);
        button.setMinHeight(target);
        button.setPadding(inset,0,target-size-inset,0);
        button.setCompoundDrawablePadding(0);
        button.setTransformationMethod(ICON_ONLY);
        button.setCompoundDrawablesRelative(new ActionIcon(symbol,button.getCurrentTextColor(),size),null,null,null);
        return button;
    }

    /** Use beside a visible label or search hint, including labels that change at runtime. */
    static void leading(TextView label,Symbol symbol,int color) {
        label.setCompoundDrawablePadding(px(label,6));
        label.setCompoundDrawablesRelative(new ActionIcon(symbol,color,px(label,18)),null,null,null);
    }

    // Center the icon and its static text as a unit in wide or weighted buttons.
    static void centerLabel(Button button) {
        int minimum=button.getPaddingLeft();
        button.addOnLayoutChangeListener((v,l,t,r,b,oldL,oldT,oldR,oldB)->{
            int content=px(button,18)+button.getCompoundDrawablePadding()
                +(int)Math.ceil(button.getPaint().measureText(button.getText().toString()));
            int inset=Math.max(minimum,(r-l-content)/2-1);
            if (inset!=button.getPaddingLeft())
                button.setPadding(inset,button.getPaddingTop(),inset,button.getPaddingBottom());
        });
    }

    private static int px(View v,int dp) {
        return Math.round(dp*v.getResources().getDisplayMetrics().density);
    }

    private final Paint pen=new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Path path=new Path();

    private ActionIcon(Symbol symbol,int color,int size) {
        setBounds(0,0,size,size);
        pen.setColor(color);
        pen.setStrokeWidth(1.9f);
        pen.setStrokeCap(Paint.Cap.ROUND);
        pen.setStrokeJoin(Paint.Join.ROUND);
        pen.setStyle(Paint.Style.STROKE);
        switch (symbol) {
            case MOON -> {
                path.moveTo(10,3);
                path.cubicTo(1,5,1,18,10,21);
                path.cubicTo(15,22.5f,20,19,21,14);
                path.cubicTo(14,17,7,10,10,3);
                path.close();
            }
            case SUN -> {
                circle(12,12,4.25f);
                for (int i=0;i<8;i++) {
                    float x=(float)Math.cos(i*Math.PI/4),y=(float)Math.sin(i*Math.PI/4);
                    line(12+7.5f*x,12+7.5f*y,12+10*x,12+10*y);
                }
            }
            case BACK -> {
                line(20,12,4,12);
                line(11,5,4,12,11,19);
            }
            case REFRESH -> {
                path.addArc(4,4,20,20,0,327);
                line(19,3,19,8,14,8);
            }
            case STOP -> {
                pen.setStyle(Paint.Style.FILL);
                box(5,5,19,19,3);
            }
            case DEVICES -> {
                box(2,4,16,15,2);
                line(9,15,9,19);
                line(5,19,13,19);
                box(17,8,22,20,1);
            }
            case EXIT -> {
                line(10,4,4,4,4,20,10,20);
                line(9,12,21,12);
                line(16,7,21,12,16,17);
            }
            case SWITCH -> {
                line(3,8,20,8,16,4);
                line(21,16,4,16,8,20);
            }
            case MORE -> {
                pen.setStyle(Paint.Style.FILL);
                for (int x=5;x<=19;x+=7) circle(x,12,1.7f);
            }
            case UPDATE -> {
                circle(12,12,9.5f);
                line(12,17,12,7);
                line(8,11,12,7,16,11);
            }
            case MAP -> {
                circle(5,12,2.5f);
                circle(18,6,2.5f);
                circle(18,18,2.5f);
                line(7.5f,12,11,12,11,6,15.5f,6);
                line(11,12,11,18,15.5f,18);
            }
            case LIST -> {
                for (int y=5;y<=19;y+=7) {
                    line(3,y,4,y);
                    line(9,y,21,y);
                }
            }
            case FIT -> {
                line(3,9,3,4,8,4);
                line(16,4,21,4,21,9);
                line(3,15,3,20,8,20);
                line(16,20,21,20,21,15);
                box(8,9,16,15,1);
            }
            case ROOT -> {
                circle(12,12,7);
                circle(12,12,2);
                line(12,2,12,5);
                line(12,19,12,22);
                line(2,12,5,12);
                line(19,12,22,12);
            }
            case CLOSE -> {
                line(5,5,19,19);
                line(19,5,5,19);
            }
            case SEARCH -> {
                circle(10.5f,10.5f,7);
                line(16,16,21,21);
            }
            case CHECK -> line(4,12,9,17,20,6);
            case ENTER -> line(9,5,16,12,9,19);
            case WIFI -> {
                for (int r=6;r<=14;r+=4) path.addArc(12-r,20-r,12+r,20+r,226,88);
                circle(12,19,1);
            }
            case HELP -> {
                circle(12,12,9);
                path.addArc(9.5f,7,14.5f,12,180,270);
                path.lineTo(12,13);
                line(12,16.5f,12,16.6f);
            }
        }
    }

    private void line(float... points) {
        path.moveTo(points[0],points[1]);
        for (int i=2;i<points.length;i+=2) path.lineTo(points[i],points[i+1]);
    }

    private void box(float l,float t,float r,float b,float radius) {
        path.addRoundRect(l,t,r,b,radius,radius,Path.Direction.CW);
    }

    private void circle(float x,float y,float radius) {
        path.addCircle(x,y,radius,Path.Direction.CW);
    }

    @Override public void draw(Canvas canvas) {
        Rect bounds=getBounds();
        canvas.save();
        canvas.translate(bounds.left,bounds.top);
        canvas.scale(bounds.width()/24f,bounds.height()/24f);
        canvas.drawPath(path,pen);
        canvas.restore();
    }

    @Override public void setAlpha(int alpha) { pen.setAlpha(alpha); invalidateSelf(); }
    @Override public void setColorFilter(ColorFilter filter) { pen.setColorFilter(filter); invalidateSelf(); }
    @Override public int getOpacity() { return PixelFormat.TRANSLUCENT; }
}
