package app.mindflow.mobile;

import android.content.Context;
import java.io.File;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Arrays;
import java.util.UUID;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;

public class PreviewCacheTest {
    private static String key(int i) { return String.format("%064x",i); }
    private static Context fixture(Path root) throws IOException {
        return new Context(Files.createTempDirectory(root,"fixture").toFile());
    }
    interface Action { void run() throws Exception; }
    private static void rejected(Action action) throws Exception {
        try { action.run(); throw new AssertionError("expected rejection"); }
        catch (IOException expected) {}
    }
    private static final byte[] data={1,2,3};
    private static File put(Context c,int id) throws IOException {
        return PreviewCache.put(c,key(id),data.length,data);
    }
    private static File get(Context c,int id) throws IOException {
        return PreviewCache.get(c,key(id),data.length);
    }

    public static void main(String[] args) throws Exception {
        Path root=Path.of(args[0]);
        Context c=fixture(root);
        PreviewCache.clean(c);
        assert get(c,1)==null;
        for (String invalid:new String[]{null,"","../x","/tmp/file",key(1)+"\n",key(1)+"a",
                key(1).substring(1),"A".repeat(64),key(1).substring(1)+"/"}) {
            rejected(()->PreviewCache.get(c,invalid,3));
            rejected(()->PreviewCache.put(c,invalid,3,data));
        }
        for (long invalid:new long[]{-1,16777217,Long.MAX_VALUE}) {
            rejected(()->PreviewCache.get(c,key(1),invalid));
            rejected(()->PreviewCache.put(c,key(1),invalid,data));
        }
        rejected(()->PreviewCache.put(c,key(1),3,null));
        assert PreviewCache.put(c,key(0),0,new byte[0]).equals(PreviewCache.get(c,key(0),0));
        byte[] temp=data.clone();
        File f=PreviewCache.put(c,key(1),3,temp);
        Arrays.fill(temp,(byte)0);
        assert Arrays.equals(Files.readAllBytes(f.toPath()),data);
        assert get(c,1).equals(f);
        assert PreviewCache.get(c,key(1),4)==null;
        // Integration varies the digest for each account, device, session and version.
        for (int i=2;i<=5;i++) assert get(c,i)==null;
        assert get(fixture(root),1)==null;
        rejected(()->PreviewCache.put(c,key(1),4,data));
        assert get(c,1).equals(f);
        System.out.println("PASS scope, size, key and reuse");

        long now=System.currentTimeMillis(),week=7L*24*60*60*1000;
        assert !PreviewCache.expired(now-week+1,now);
        assert PreviewCache.expired(now-week,now);
        assert PreviewCache.expired(now-week-1,now);
        assert PreviewCache.expired(now+1,now);
        assert f.setLastModified(now-week+60000);
        assert get(c,1).lastModified()>=now-1000;
        PreviewCache.clean(c);
        assert f.exists();
        assert f.setLastModified(now-week);
        assert get(c,1)==null && !f.exists();
        f=put(c,1);
        assert f.setLastModified(now-week);
        PreviewCache.clean(c);
        assert !f.exists();
        System.out.println("PASS exact TTL, touch, get and scheduled expiry");

        f=put(c,1);
        Files.write(f.toPath(),new byte[]{1});
        assert get(c,1)==null && !f.exists();
        f=put(c,1);
        Files.write(f.toPath(),new byte[]{3,2,1});
        assert get(c,1)==null && !f.exists();
        f=put(c,1);
        Path dir=f.getParentFile().toPath();
        Path part=Files.write(dir.resolve("pending-"+UUID.randomUUID()+".part"),data);
        Path unknown=Files.write(dir.resolve("draft.part"),data);
        Path original=Files.write(root.resolve("original"),data);
        Path save=Files.write(c.getCacheDir().toPath().resolve("saved.pdf"),data);
        Path nested=Files.createDirectory(dir.resolve(key(77)+"-"+key(88)));
        Path child=Files.write(nested.resolve("draft.txt"),data);
        Files.delete(f.toPath());
        Files.createSymbolicLink(f.toPath(),original);
        assert get(c,1)==null;
        rejected(()->put(c,1));
        PreviewCache.clean(c);
        assert !Files.exists(part) && Files.isSymbolicLink(f.toPath());
        Files.delete(f.toPath());
        Files.createLink(f.toPath(),original);
        assert get(c,1)==null;
        rejected(()->put(c,1));
        PreviewCache.clean(c);
        for (Path preserved:new Path[]{unknown,original,save,child,f.toPath()})
            assert Arrays.equals(Files.readAllBytes(preserved),data);
        Context linked=fixture(root);
        Files.createSymbolicLink(linked.getCacheDir().toPath().resolve(dir.getFileName()),dir);
        rejected(()->put(linked,1));
        rejected(()->get(linked,1));
        PreviewCache.clean(linked);
        assert Files.exists(original);
        System.out.println("PASS partial and corrupt files, symlinks, hardlinks and unrelated data");

        Context full=fixture(root);
        byte[] block=new byte[16*1024*1024];
        for (int i=1;i<=4;i++) {
            File large=PreviewCache.put(full,key(i),block.length,block);
            assert large.setLastModified(now-60000+i*2000);
        }
        assert PreviewCache.get(full,key(1),block.length)!=null;
        put(full,5);
        assert PreviewCache.get(full,key(2),block.length)==null;
        assert PreviewCache.get(full,key(1),block.length)!=null;
        Context tiny=fixture(root);
        for (int i=0;i<128;i++) PreviewCache.put(tiny,key(i),0,new byte[0]);
        assert PreviewCache.get(tiny,key(0),0).setLastModified(now-60000);
        PreviewCache.put(tiny,key(127),0,new byte[0]);
        assert PreviewCache.get(tiny,key(0),0).setLastModified(now-60000);
        put(tiny,129);
        assert PreviewCache.get(tiny,key(0),0)==null;
        assert get(tiny,129).getParentFile().list().length==128;
        System.out.println("PASS 16 MiB object, 64 MiB LRU and count bounds");

        Context parallel=fixture(root);
        var pool=Executors.newFixedThreadPool(4);
        try {
            Future<?>[] jobs=new Future<?>[24];
            for (int i=0;i<jobs.length;i++) {
                final int ix=i;
                jobs[i]=pool.submit(()->{
                    if (ix%3==0) PreviewCache.clean(parallel);
                    else {
                        put(parallel,1);
                        assert Arrays.equals(Files.readAllBytes(get(parallel,1).toPath()),data);
                    }
                    return null;
                });
            }
            for (Future<?> job:jobs) job.get();
        } finally { pool.shutdownNow(); }
        assert get(parallel,1).getParentFile().list().length==1;
        System.out.println("PASS concurrent clean, put and get");
    }
}
