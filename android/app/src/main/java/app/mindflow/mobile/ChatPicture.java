package app.mindflow.mobile;

import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import java.util.Base64;

/** A history attachment is never a draft, URI, file grant or network URL. */
final class ChatPicture {
    private final byte[] bytes;
    final Bitmap thumbnail;

    private ChatPicture(byte[] bytes,Bitmap thumbnail) {
        this.bytes=bytes;
        this.thumbnail=thumbnail;
    }

    int size() { return bytes.length+thumbnail.getAllocationByteCount(); }

    static ChatPicture read(String url) {
        try {
            String mime=WorkspaceProtocol.historyMime(url);
            if (mime==null) return null;
            byte[] bytes=Base64.getDecoder().decode(url.substring(url.indexOf(',')+1));
            BitmapFactory.Options o=new BitmapFactory.Options();
            o.inJustDecodeBounds=true;
            BitmapFactory.decodeByteArray(bytes,0,bytes.length,o);
            if (!mime.equals(o.outMimeType) ||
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
