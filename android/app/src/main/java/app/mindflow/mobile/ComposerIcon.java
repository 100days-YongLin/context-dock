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

/** Toolbar glyphs in a 24-unit square, drawn at the button's density. */
final class ComposerIcon extends Drawable {
    enum Symbol { MORE, FILE, PHOTO, SHIELD, COMMAND, GOAL, PLAIN, SEND, QUEUE_LIST, QUEUE, STEER, STOP, PENDING }
    private final Paint paint=new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Path path=new Path();
    private final Paint disk;

    // Keep the original Button label for assistive services and state changes.
    // Only its on-screen presentation is replaced by the compound drawable.
    private static final TransformationMethod ICON_ONLY=new TransformationMethod() {
        @Override public CharSequence getTransformation(CharSequence source,View view) { return ""; }
        @Override public void onFocusChanged(View view,CharSequence text,boolean focused,int direction,Rect rect) {}
    };

    static void apply(Button button,Symbol symbol,int color,int size) {
        ComposerIcon icon=new ComposerIcon(symbol,color);
        icon.setBounds(0,0,size,size);
        if (button.getTransformationMethod()!=ICON_ONLY) button.setTransformationMethod(ICON_ONLY);
        int inset=(button.getMinWidth()-size)/2;
        button.setPadding(inset,0,inset,0);
        button.setTextColor(color);
        button.setCompoundDrawablePadding(0);
        button.setCompoundDrawablesRelative(icon,null,null,null);
    }

    private ComposerIcon(Symbol symbol,int color) {
        disk=symbol==Symbol.QUEUE || symbol==Symbol.SEND?new Paint(Paint.ANTI_ALIAS_FLAG):null;
        if (disk!=null) disk.setColor(color);
        paint.setColor(disk==null?color:0xffffffff);
        paint.setStrokeWidth(2);
        paint.setStrokeCap(Paint.Cap.ROUND);
        paint.setStrokeJoin(Paint.Join.ROUND);
        paint.setStyle(Paint.Style.STROKE);
        switch (symbol) {
            case STEER:
                path.moveTo(14,2); path.lineTo(4,14); path.lineTo(11,14);
                path.lineTo(10,22); path.lineTo(20,10); path.lineTo(13,10);
                path.close();
                break;
            case MORE:
                path.moveTo(4,12);
                path.lineTo(20,12);
                path.moveTo(12,4);
                path.lineTo(12,20);
                break;
            case PHOTO:
                path.addRoundRect(2,3,22,21,3,3,Path.Direction.CW);
                path.addCircle(8,9,1.6f,Path.Direction.CW);
                path.moveTo(3,18); path.lineTo(9,13); path.lineTo(12,16);
                path.lineTo(17,10); path.lineTo(22,15);
                break;
            case COMMAND:
                path.moveTo(16,3);
                path.lineTo(8,21);
                break;
            case GOAL:
                path.addCircle(12,12,9,Path.Direction.CW);
                path.addCircle(12,12,5,Path.Direction.CW);
                path.addCircle(12,12,1,Path.Direction.CW);
                break;
            case PLAIN:
                for (int y:new int[]{5,12,19}) {
                    path.moveTo(3,y);
                    path.lineTo(y==19?14:21,y);
                }
                break;
            case PENDING:
                path.addCircle(12,12,9,Path.Direction.CW);
                path.moveTo(12,6);
                path.lineTo(12,12);
                path.lineTo(16,15);
                break;
            case FILE:
                path.moveTo(20,11);
                path.lineTo(11,20);
                path.cubicTo(5,26,-3,17,3,11);
                path.lineTo(12,2.8f);
                path.cubicTo(16,-1,22,5,18,9);
                path.lineTo(9,17.5f);
                path.cubicTo(7,19.5f,4,16.5f,6,14.5f);
                path.lineTo(14,7);
                break;
            case SHIELD:
                path.moveTo(12,2);
                path.lineTo(21,5);
                path.cubicTo(21,15,19,18,12,22);
                path.cubicTo(5,18,3,15,3,5);
                path.close();
                path.moveTo(12,9);
                path.lineTo(12,14);
                break;
            case SEND:
                path.moveTo(12,20);
                path.lineTo(12,4);
                path.moveTo(5,11);
                path.lineTo(12,4);
                path.lineTo(19,11);
                break;
            case QUEUE_LIST:
                for (int y:new int[]{5,12,19}) {
                    path.addCircle(3,y,0.8f,Path.Direction.CW);
                    path.moveTo(8,y);
                    path.lineTo(21,y);
                }
                break;
            case QUEUE:
                path.moveTo(2,7);
                path.lineTo(12,2);
                path.lineTo(22,7);
                path.lineTo(12,12);
                path.close();
                for (int y:new int[]{12,17}) {
                    path.moveTo(2,y);
                    path.lineTo(12,y+5);
                    path.lineTo(22,y);
                }
                break;
            case STOP:
                paint.setStyle(Paint.Style.FILL);
                path.addRoundRect(4,4,20,20,3,3,Path.Direction.CW);
                break;
        }
    }

    @Override public void draw(Canvas canvas) {
        int save=canvas.save();
        canvas.translate(getBounds().left,getBounds().top);
        canvas.scale(getBounds().width()/24f,getBounds().height()/24f);
        if (disk!=null) {
            canvas.drawCircle(12,12,12,disk);
            canvas.scale(.59f,.59f,12,12);
        }
        canvas.drawPath(path,paint);
        canvas.restoreToCount(save);
    }

    @Override public void setAlpha(int alpha) { paint.setAlpha(alpha); invalidateSelf(); }
    @Override public void setColorFilter(ColorFilter filter) { paint.setColorFilter(filter); invalidateSelf(); }
    @Override public int getOpacity() { return PixelFormat.TRANSLUCENT; }
}
