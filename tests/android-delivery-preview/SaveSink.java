package app.mindflow.mobile;

import android.content.*;
import android.database.Cursor;
import android.net.Uri;
import android.os.ParcelFileDescriptor;
import java.io.*;

public final class SaveSink extends ContentProvider {
    static final Uri OUT=Uri.parse("content://app.mindflow.deliveryfixture.saved/report");
    public boolean onCreate(){ return true; }
    public String getType(Uri uri){ return "application/octet-stream"; }
    public Cursor query(Uri uri,String[] p,String s,String[] a,String sort){return null;}
    public int delete(Uri uri,String s,String[] a){return 0;}
    public int update(Uri uri,ContentValues v,String s,String[] a){return 0;}
    public Uri insert(Uri uri,ContentValues v){return null;}
    @Override public ParcelFileDescriptor openFile(Uri uri,String mode) throws FileNotFoundException {
        if(!OUT.equals(uri) || !"wt".equals(mode)) throw new FileNotFoundException();
        return ParcelFileDescriptor.open(new File(getContext().getFilesDir(),"export"),ParcelFileDescriptor.parseMode(mode));
    }
}
