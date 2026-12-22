package app.mindflow.mobile;

import android.content.Context;
import android.system.ErrnoException;
import android.system.Os;

import java.io.File;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.channels.FileChannel;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.nio.file.StandardOpenOption;
import java.nio.file.attribute.BasicFileAttributes;
import java.nio.file.attribute.FileTime;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.concurrent.TimeUnit;
import java.util.regex.Pattern;

/** Single app process. The caller revalidates the live grant and supplies a versioned,
 * session-scoped digest. The cache never takes a document name, URI or destination. */
final class PreviewCache {
    private PreviewCache() {}
    static final long TTL=TimeUnit.DAYS.toMillis(7);
    static final long CAPACITY=64L*1024*1024;
    static final int MAX_ENTRIES=128;
    private static final int MAX_FILE=16*1024*1024;
    private static final Pattern KEY=Pattern.compile("[a-f0-9]{64}");
    private static final Pattern ENTRY=Pattern.compile("[a-f0-9]{64}-[a-f0-9]{64}");
    private static final Pattern TEMP=Pattern.compile("pending-[a-f0-9-]{36}\\.part");

    private static void validate(String key,long size) throws IOException {
        if (key==null || !KEY.matcher(key).matches() || size<0 || size>MAX_FILE)
            throw new IOException("预览缓存参数无效");
    }

    private static File directory(Context app,boolean create) throws IOException {
        File base=app.getCacheDir();
        if (base==null || !Files.isDirectory(base.toPath(),LinkOption.NOFOLLOW_LINKS))
            throw new IOException("缓存目录不可用");
        File dir=new File(base,"delivery-previews-v1");
        if (!Files.exists(dir.toPath(),LinkOption.NOFOLLOW_LINKS)) {
            if (!create) return null;
            Files.createDirectory(dir.toPath());
        }
        if (!Files.isDirectory(dir.toPath(),LinkOption.NOFOLLOW_LINKS))
            throw new IOException("预览目录无效");
        return dir;
    }

    private static MessageDigest digest(String key) {
        try {
            MessageDigest d=MessageDigest.getInstance("SHA-256");
            d.update(key.getBytes(StandardCharsets.US_ASCII));
            return d;
        } catch (NoSuchAlgorithmException e) { throw new AssertionError(e); }
    }

    private static String name(String key,MessageDigest d) {
        StringBuilder b=new StringBuilder(key).append('-');
        for (byte v:d.digest()) b.append(Character.forDigit((v&255)>>>4,16)).append(Character.forDigit(v&15,16));
        return b.toString();
    }

    private static boolean single(Path p) throws IOException {
        try { return Os.lstat(p.toString()).st_nlink==1; }
        catch (ErrnoException e) { throw new IOException("无法核对预览文件"); }
    }

    static boolean expired(long used,long now) {
        return used<=now-TTL || used>now;
    }

    private static final class Entry {
        final File file;
        final long used,size;
        Entry(File file,BasicFileAttributes attrs) {
            this.file=file;
            used=attrs.lastModifiedTime().toMillis();
            size=attrs.size();
        }
    }

    // Remove only our own flat, regular files. Never walk a subdirectory or follow links.
    private static ArrayList<Entry> sweep(File dir,long reserve,int slots) throws IOException {
        File[] files=dir.listFiles();
        if (files==null) throw new IOException("无法检查预览缓存");
        long now=System.currentTimeMillis(),total=0;
        ArrayList<Entry> entries=new ArrayList<>();
        for (File file:files) {
            boolean part=TEMP.matcher(file.getName()).matches();
            if (!part && !ENTRY.matcher(file.getName()).matches()) continue;
            Path path=file.toPath();
            BasicFileAttributes attrs;
            try { attrs=Files.readAttributes(path,BasicFileAttributes.class,LinkOption.NOFOLLOW_LINKS); }
            catch (java.nio.file.NoSuchFileException gone) { continue; }
            if (!attrs.isRegularFile() || !single(path)) continue;
            Entry e=new Entry(file,attrs);
            if (part || expired(e.used,now) || e.size>MAX_FILE) {
                Files.deleteIfExists(path);
                continue;
            }
            entries.add(e);
            total+=e.size;
        }
        entries.sort(Comparator.comparingLong(e->e.used));
        int first=0;
        while (total+reserve>CAPACITY || entries.size()-first+slots>MAX_ENTRIES) {
            Entry oldest=entries.get(first++);
            Files.deleteIfExists(oldest.file.toPath());
            total-=oldest.size;
        }
        entries.subList(0,first).clear();
        return entries;
    }

    static synchronized File get(Context app,String key,long size) throws IOException {
        validate(key,size);
        File dir=directory(app,false);
        if (dir==null) return null;
        ArrayList<Entry> entries=sweep(dir,0,0);
        for (int i=entries.size()-1;i>=0;i--) {
            Entry e=entries.get(i);
            if (!e.file.getName().startsWith(key+"-")) continue;
            Path path=e.file.toPath();
            MessageDigest d=digest(key);
            try (FileChannel in=FileChannel.open(path,StandardOpenOption.READ,LinkOption.NOFOLLOW_LINKS)) {
                ByteBuffer buf=ByteBuffer.allocate(32768);
                while (in.read(buf)>0) {
                    buf.flip();
                    d.update(buf);
                    buf.clear();
                }
                if (in.position()==e.size && name(key,d).equals(e.file.getName())) {
                    if (size!=e.size) return null;
                    Files.setLastModifiedTime(path,FileTime.fromMillis(System.currentTimeMillis()));
                    return e.file;
                }
            }
            Files.deleteIfExists(path);
        }
        return null;
    }

    static synchronized File put(Context app,String key,long size,byte[] bytes) throws IOException {
        validate(key,size);
        if (bytes==null || bytes.length!=size) throw new IOException("预览文件接收不完整");
        File dir=directory(app,true);
        MessageDigest d=digest(key);
        d.update(bytes);
        String filename=name(key,d);
        Path dest=dir.toPath().resolve(filename);
        Path tmp=dir.toPath().resolve("pending-"+java.util.UUID.randomUUID()+".part");
        if (Files.exists(dest,LinkOption.NOFOLLOW_LINKS)) {
            if (!Files.isRegularFile(dest,LinkOption.NOFOLLOW_LINKS) || !single(dest))
                throw new IOException("预览文件无效");
            // A repeated download at capacity must not evict unrelated entries.
            if (dest.toFile().equals(get(app,key,size))) return dest.toFile();
        }
        ArrayList<Entry> entries=sweep(dir,size,1);
        FileChannel channel=FileChannel.open(tmp,StandardOpenOption.CREATE_NEW,StandardOpenOption.WRITE);
        try {
            try (FileChannel out=channel) {
                ByteBuffer buffer=ByteBuffer.wrap(bytes);
                while (buffer.hasRemaining()) out.write(buffer);
                out.force(true);
            }
            Files.move(tmp,dest,StandardCopyOption.ATOMIC_MOVE,StandardCopyOption.REPLACE_EXISTING);
        } finally { Files.deleteIfExists(tmp); }
        for (Entry old:entries) {
            if (old.file.getName().startsWith(key+"-") && !old.file.getName().equals(filename))
                Files.deleteIfExists(old.file.toPath());
        }
        return dest.toFile();
    }

    static synchronized void clean(Context app) {
        try {
            File dir=directory(app,false);
            if (dir!=null) sweep(dir,0,0);
        } catch (IOException | SecurityException ignored) {
            // Android may evict cache files independently. Retry on the next scheduled pass.
        }
    }
}
