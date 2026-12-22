package app.mindflow.mobile;

import android.graphics.Bitmap;
import android.graphics.Color;
import android.graphics.Matrix;
import android.graphics.pdf.PdfRenderer;
import android.os.ParcelFileDescriptor;
import android.view.GestureDetector;
import android.view.MotionEvent;
import android.view.ScaleGestureDetector;
import android.widget.ImageView;

import java.io.File;
import java.io.IOException;

/** Only the current page is rasterized. Zooming changes the matrix, never the allocation. */
final class FilePreviewPdf extends ImageView {
    static final class Rendered {
        final Bitmap image;
        final int count;
        Rendered(Bitmap image,int count) { this.image=image; this.count=count; }
    }

    static Rendered render(File file,int index,int screenWidth) throws IOException {
        try (ParcelFileDescriptor fd=ParcelFileDescriptor.open(file,ParcelFileDescriptor.MODE_READ_ONLY);
             PdfRenderer renderer=new PdfRenderer(fd)) {
            int count=renderer.getPageCount();
            if (index<0 || index>=count) throw new IOException();
            try (PdfRenderer.Page page=renderer.openPage(index)) {
                int[] size=FilePreviewContent.raster(page.getWidth(),page.getHeight(),screenWidth);
                Bitmap bitmap=Bitmap.createBitmap(size[0],size[1],Bitmap.Config.ARGB_8888);
                bitmap.eraseColor(Color.WHITE);
                try {
                    page.render(bitmap,null,null,PdfRenderer.Page.RENDER_MODE_FOR_DISPLAY);
                    return new Rendered(bitmap,count);
                } catch (RuntimeException | OutOfMemoryError e) {
                    bitmap.recycle();
                    throw e;
                }
            }
        }
    }

    private final Matrix transform=new Matrix();
    private final ScaleGestureDetector scale;
    private final GestureDetector drag;
    private float left,top,zoom=1;

    FilePreviewPdf(WorkspaceWidgets w) {
        super(w.activity);
        setScaleType(ScaleType.MATRIX);
        setBackgroundColor(w.recessed);
        scale=new ScaleGestureDetector(w.activity,new ScaleGestureDetector.SimpleOnScaleGestureListener(){
            @Override public boolean onScale(ScaleGestureDetector g) {
                scaleTo(zoom*g.getScaleFactor(),g.getFocusX(),g.getFocusY());
                return true;
            }
        });
        scale.setQuickScaleEnabled(false);
        drag=new GestureDetector(w.activity,new GestureDetector.SimpleOnGestureListener(){
            @Override public boolean onDown(MotionEvent event) { return true; }
            @Override public boolean onDoubleTap(MotionEvent event) {
                scaleTo(zoom>1?1:2.5f,event.getX(),event.getY());
                return true;
            }
            @Override public boolean onScroll(MotionEvent first,MotionEvent last,float dx,float dy) {
                if (!scale.isInProgress() && last.getPointerCount()==1) {
                    left-=dx;
                    top-=dy;
                    position();
                }
                return true;
            }
        });
    }

    @Override public boolean onTouchEvent(MotionEvent event) {
        scale.onTouchEvent(event);
        drag.onTouchEvent(event);
        return true;
    }

    @Override protected void onSizeChanged(int width,int height,int oldWidth,int oldHeight) {
        super.onSizeChanged(width,height,oldWidth,oldHeight);
        fit();
    }

    void fit() {
        zoom=1;
        left=top=0;
        position();
    }

    void enlarge(float factor) { scaleTo(zoom*factor,getWidth()/2f,getHeight()/2f); }

    private void scaleTo(float value,float x,float y) {
        float next=Math.max(1,Math.min(6,value));
        left=x-(x-left)*next/zoom;
        top=y-(y-top)*next/zoom;
        zoom=next;
        position();
    }

    private static float clamp(float offset,float space) {
        return space>=0?space/2:Math.max(space,Math.min(0,offset));
    }

    private void position() {
        if (getDrawable()==null || getWidth()==0 || getHeight()==0) return;
        float width=getDrawable().getIntrinsicWidth(),height=getDrawable().getIntrinsicHeight();
        float factor=zoom*Math.min(getWidth()/width,getHeight()/height);
        left=clamp(left,getWidth()-width*factor);
        top=clamp(top,getHeight()-height*factor);
        transform.setScale(factor,factor);
        transform.postTranslate(left,top);
        setImageMatrix(transform);
    }
}
