package app.mindflow.mobile;

import android.content.ContentResolver;
import android.content.ContentValues;
import android.graphics.*;
import android.net.Uri;
import android.provider.MediaStore;
import java.io.OutputStream;
import java.util.ArrayList;

/** Publish only generated test assets. The system picker grants read access to the app. */
final class SyntheticPhotos implements AutoCloseable {
    private final ContentResolver resolver;
    private final ArrayList<Uri> own=new ArrayList<>();
    SyntheticPhotos(ContentResolver resolver) { this.resolver=resolver; }

    void create(boolean blue) throws Exception {
        Bitmap bitmap=Bitmap.createBitmap(2048,1536,Bitmap.Config.ARGB_8888);
        Canvas canvas=new Canvas(bitmap);
        canvas.drawColor(blue?0xff2061c9:0xffda5522);
        Paint ink=new Paint(Paint.ANTI_ALIAS_FLAG);
        ink.setColor(0xffffdb72);
        canvas.drawCircle(1540,415,230,ink);
        ink.setColor(blue?0xff122c70:0xff852e21);
        Path mountains=new Path();
        mountains.moveTo(0,1350);
        mountains.lineTo(510,825);
        mountains.lineTo(1090,1370);
        mountains.lineTo(1620,920);
        mountains.lineTo(2048,1310);
        mountains.lineTo(2048,1536);
        mountains.lineTo(0,1536);
        mountains.close();
        canvas.drawPath(mountains,ink);
        ink.setTextSize(225);
        ink.setColor(Color.WHITE);
        canvas.drawText(blue?"A":"B",165,360,ink);
        byte[] content;
        try (var buffer=new java.io.ByteArrayOutputStream()) {
            if (!bitmap.compress(blue?Bitmap.CompressFormat.PNG:Bitmap.CompressFormat.JPEG,94,buffer)
                    || buffer.size()>1048576) throw new AssertionError("fixture image size");
            content=buffer.toByteArray();
        } finally { bitmap.recycle(); }
        // Read-only history fixtures need no picker or MediaStore access.
        if (ImageHistory.seed(blue,content)) return;
        ContentValues values=new ContentValues();
        values.put(MediaStore.Images.Media.DISPLAY_NAME,blue?"MFBlue.png":"MFGold.jpg");
        values.put(MediaStore.Images.Media.MIME_TYPE,blue?"image/png":"image/jpeg");
        values.put(MediaStore.Images.Media.RELATIVE_PATH,"Pictures/MindFlowFixture");
        values.put(MediaStore.Images.Media.IS_PENDING,1);
        Uri uri=resolver.insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI,values);
        own.add(uri);
        try (OutputStream out=resolver.openOutputStream(uri)) {
            out.write(content);
        }
        values.clear();
        values.put(MediaStore.Images.Media.IS_PENDING,0);
        resolver.update(uri,values,null,null);
    }
    @Override public void close() {
        for (Uri uri:own) resolver.delete(uri,null,null);
    }
}
