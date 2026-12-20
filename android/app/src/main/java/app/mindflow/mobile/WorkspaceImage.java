package app.mindflow.mobile;

import android.content.ContentResolver;
import android.graphics.*;
import android.media.ExifInterface;
import android.net.Uri;
import android.os.Build;
import android.util.Base64;

import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;

/** An EXIF-normalized, metadata-free image. Only the thumbnail and wire data survive import. */
final class WorkspaceImage {
    static final int COUNT=4, TOTAL=2*1024*1024, EACH=1024*1024;
    private static final int EDGE=1920;
    final Bitmap thumbnail;
    final String url,mime;
    final int bytes;

    private WorkspaceImage(Bitmap source,byte[] data,boolean png) {
        bytes=data.length;
        mime=png?"image/png":"image/jpeg";
        url="data:"+mime+";base64,"+Base64.encodeToString(data,Base64.NO_WRAP);
        thumbnail=scale(source,192);
    }

    JSONObject wire(int number) throws JSONException {
        return new JSONObject().put("name","image-"+number+(mime.equals("image/png")?".png":".jpg"))
            .put("mimeType",mime).put("dataUrl",url);
    }

    private static Bitmap scale(Bitmap bitmap,int edge) {
        int w=bitmap.getWidth(),h=bitmap.getHeight();
        float ratio=(float)edge/Math.max(w,h);
        if (ratio>=1) return bitmap;
        return Bitmap.createScaledBitmap(bitmap,Math.max(1,Math.round(w*ratio)),Math.max(1,Math.round(h*ratio)),true);
    }

    static WorkspaceImage read(ContentResolver resolver,Uri uri) throws IOException {
        // Reserve an equal share even when the user adds pictures one at a time.
        int limit=Math.min(EACH,TOTAL/COUNT);
        Bitmap image=Build.VERSION.SDK_INT>=28?Modern.decode(resolver,uri):legacy(resolver,uri);
        if (image==null) throw new IOException();
        ByteArrayOutputStream output=new ByteArrayOutputStream();
        if (image.hasAlpha()) {
            if (image.compress(Bitmap.CompressFormat.PNG,100,output) && output.size()<=limit)
                return new WorkspaceImage(image,output.toByteArray(),true);
            Bitmap flat=Bitmap.createBitmap(image.getWidth(),image.getHeight(),Bitmap.Config.ARGB_8888);
            Canvas canvas=new Canvas(flat);
            canvas.drawColor(Color.WHITE);
            canvas.drawBitmap(image,0,0,null);
            image=flat;
        }
        for (int edge=EDGE;edge>=320;edge=edge*3/4) {
            if (Thread.currentThread().isInterrupted()) throw new IOException();
            image=scale(image,edge);
            for (int quality:new int[]{90,78,65}) {
                output.reset();
                if (!image.compress(Bitmap.CompressFormat.JPEG,quality,output)) throw new IOException();
                if (output.size()<=limit && output.size()>0)
                    return new WorkspaceImage(image,output.toByteArray(),false);
            }
        }
        throw new IOException();
    }

    private static void check(String mime,int width,int height) throws IOException {
        if (!("image/jpeg".equals(mime) || "image/png".equals(mime)) || width<1 || height<1
                || (long)width*height>128_000_000L) throw new IOException();
    }

    // ImageDecoder handles rotated and mirrored EXIF orientations, including HEIF-style metadata.
    private static final class Modern {
        static Bitmap decode(ContentResolver resolver,Uri uri) throws IOException {
            return ImageDecoder.decodeBitmap(ImageDecoder.createSource(resolver,uri),(decoder,info,source)->{
                int width=info.getSize().getWidth(),height=info.getSize().getHeight();
                try { check(info.getMimeType(),width,height); }
                catch (IOException e) { throw new IllegalArgumentException(e); }
                decoder.setAllocator(ImageDecoder.ALLOCATOR_SOFTWARE);
                float ratio=(float)EDGE/Math.max(width,height);
                if (ratio<1) decoder.setTargetSize(Math.max(1,Math.round(width*ratio)),Math.max(1,Math.round(height*ratio)));
            });
        }
    }

    private static Bitmap legacy(ContentResolver resolver,Uri uri) throws IOException {
        BitmapFactory.Options o=new BitmapFactory.Options();
        o.inJustDecodeBounds=true;
        try (InputStream stream=resolver.openInputStream(uri)) { BitmapFactory.decodeStream(stream,null,o); }
        check(o.outMimeType,o.outWidth,o.outHeight);
        int orientation=1;
        if ("image/jpeg".equals(o.outMimeType)) {
            try (InputStream stream=resolver.openInputStream(uri)) {
                orientation=new ExifInterface(stream).getAttributeInt(ExifInterface.TAG_ORIENTATION,1);
            }
        }
        o.inJustDecodeBounds=false;
        o.inSampleSize=1;
        while (Math.max(o.outWidth,o.outHeight)/o.inSampleSize>EDGE) o.inSampleSize*=2;
        Bitmap image;
        try (InputStream stream=resolver.openInputStream(uri)) { image=BitmapFactory.decodeStream(stream,null,o); }
        if (image==null) throw new IOException();
        Matrix m=new Matrix();
        switch (orientation) {
            case 2: m.setScale(-1,1); break;
            case 3: m.setRotate(180); break;
            case 4: m.setScale(1,-1); break;
            case 5: m.setRotate(90); m.postScale(-1,1); break;
            case 6: m.setRotate(90); break;
            case 7: m.setRotate(-90); m.postScale(-1,1); break;
            case 8: m.setRotate(-90); break;
            default: return image;
        }
        return Bitmap.createBitmap(image,0,0,image.getWidth(),image.getHeight(),m,true);
    }
}
