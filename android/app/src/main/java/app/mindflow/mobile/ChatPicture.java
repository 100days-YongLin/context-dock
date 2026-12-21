package app.mindflow.mobile;

import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.util.Base64;

/** A history attachment is never a draft, URI, file grant or network URL. */
final class ChatPicture {
    private static final String JPEG="data:image/jpeg;base64,", PNG="data:image/png;base64,";
    private final byte[] bytes;
    final Bitmap thumbnail;

    private ChatPicture(byte[] bytes,Bitmap thumbnail) {
        this.bytes=bytes;
        this.thumbnail=thumbnail;
    }

    int size() { return bytes.length+thumbnail.getAllocationByteCount(); }

    static ChatPicture read(String url) {
        String prefix=url.startsWith(JPEG)?JPEG:url.startsWith(PNG)?PNG:null;
        if (prefix==null || url.length()-prefix.length()>4*((WorkspaceImage.EACH+2)/3)) return null;
        try {
            String data=url.substring(prefix.length());
            byte[] bytes=Base64.decode(data,Base64.NO_WRAP);
            if (bytes.length==0 || bytes.length>WorkspaceImage.EACH) return null;
            BitmapFactory.Options o=new BitmapFactory.Options();
            o.inJustDecodeBounds=true;
            BitmapFactory.decodeByteArray(bytes,0,bytes.length,o);
            if (!(prefix.equals(PNG)?"image/png":"image/jpeg").equals(o.outMimeType) ||
                    o.outWidth<1 || o.outHeight<1 || Math.max(o.outWidth,o.outHeight)>32768 ||
                    (long)o.outWidth*o.outHeight>64_000_000L) return null;
            Bitmap thumb=decode(bytes,o,256);
            return thumb==null?null:new ChatPicture(bytes,thumb);
        } catch (RuntimeException | OutOfMemoryError invalid) { return null; }
    }

    Bitmap preview() {
        try {
            BitmapFactory.Options o=new BitmapFactory.Options();
            o.inJustDecodeBounds=true;
            BitmapFactory.decodeByteArray(bytes,0,bytes.length,o);
            return decode(bytes,o,1600);
        } catch (RuntimeException | OutOfMemoryError invalid) { return null; }
    }

    private static Bitmap decode(byte[] bytes,BitmapFactory.Options o,int edge) {
        int longest=Math.max(o.outWidth,o.outHeight);
        if (longest<=0) return null;
        o.inJustDecodeBounds=false;
        o.inSampleSize=1;
        while (longest>edge*o.inSampleSize) o.inSampleSize*=2;
        return BitmapFactory.decodeByteArray(bytes,0,bytes.length,o);
    }
}
