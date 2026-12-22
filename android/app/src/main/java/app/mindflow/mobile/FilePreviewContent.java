package app.mindflow.mobile;

import java.io.File;
import java.io.IOException;
import java.io.RandomAccessFile;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.HashSet;
import java.util.Locale;
import java.util.Set;

/** Bounded reads and passive document markup. The display name never becomes a path. */
final class FilePreviewContent {
    static final int MAX_BYTES=16*1024*1024;
    private static final int TEXT_BYTES=16*1024, HTML_BYTES=2*1024*1024;
    private static final Set<String> TYPES=new HashSet<>(Arrays.asList(
        "pdf","html","htm","txt","text","md","markdown","log","csv","tsv","json","jsonl","xml","yaml","yml","toml","ini","rst"));
    private static final Set<String> TAGS=new HashSet<>(Arrays.asList(
        "p","div","span","section","article","main","header","footer","aside","br","hr","b","strong","i","em",
        "s","u","del","ins","sup","sub","small","mark","pre","code","kbd","blockquote","ul","ol","li","dl","dt","dd",
        "h1","h2","h3","h4","h5","h6","table","caption","thead","tbody","tfoot","tr","th","td","figure","figcaption"));

    static String type(String name) {
        if (name==null || name.length()>1024 || name.matches("(?s).*[\\p{C}/\\\\].*")) return "";
        int dot=name.lastIndexOf('.');
        if (dot<1) return "";
        String suffix=name.substring(dot+1).toLowerCase(Locale.ROOT);
        return TYPES.contains(suffix)?suffix:"";
    }

    static int[] raster(int width,int height,int screenWidth) throws IOException {
        if (width<=0 || height<=0 || Math.max(width,height)>100000) throw new IOException();
        double scale=Math.min(3072.0/Math.max(width,height),Math.sqrt(3145728.0/width/height));
        scale=Math.min(scale,Math.max(1440,screenWidth*2.0)/width);
        return new int[]{Math.max(1,(int)(width*scale)),Math.max(1,(int)(height*scale))};
    }

    final String text;
    final long next;

    FilePreviewContent(File file,long offset,boolean html) throws IOException {
        try (RandomAccessFile input=new RandomAccessFile(file,"r")) {
            long size=input.length();
            if (size<=0 || size>(html?HTML_BYTES:MAX_BYTES) || offset<0 || offset>=size) throw new IOException();
            input.seek(offset);
            int length=(int)Math.min(size-offset,html?HTML_BYTES:TEXT_BYTES);
            byte[] bytes=new byte[length];
            input.readFully(bytes);
            if (offset+length<size) {
                int end=length;
                while (end>length/2 && bytes[end-1]!='\n') end--;
                if (end>length/2) length=end;
                else if ((input.read()&0xc0)==0x80) {
                    while (length>0 && (bytes[--length]&0xc0)==0x80) {}
                    if (length==0) throw new IOException();
                }
            }
            int start=offset==0 && length>=3 && bytes[0]==-17 && bytes[1]==-69 && bytes[2]==-65?3:0;
            String decoded=StandardCharsets.UTF_8.newDecoder().decode(ByteBuffer.wrap(bytes,start,length-start)).toString();
            if (decoded.indexOf(0)>=0) throw new IOException();
            text=html?passive(decoded):decoded;
            next=offset+length<size?offset+length:-1;
        }
    }

    // Emit only known tag literals and text. Never copy an attribute, URL, CSS or an executable element.
    static String passive(String source) throws IOException {
        StringBuilder out=new StringBuilder();
        String skip="";
        int tags=0;
        boolean readable=false;
        for (int i=0;i<source.length();) {
            char c=source.charAt(i++);
            if (c!='<') {
                if (skip.isEmpty()) {
                    out.append(c);
                    if (!Character.isWhitespace(c)) readable=true;
                }
                continue;
            }
            if (source.startsWith("!--",i)) {
                int end=source.indexOf("-->",i+3);
                if (end<0) break;
                i=end+3;
                continue;
            }
            boolean close=source.startsWith("/",i);
            int start=i+(close?1:0),stop=start;
            while (stop<source.length() && Character.isLetterOrDigit(source.charAt(stop))) stop++;
            if (stop==start && !source.startsWith("!",i)) {
                if (skip.isEmpty()) out.append("&lt;");
                continue;
            }
            if (++tags>40000) throw new IOException();
            String tag=stop-start<=12?source.substring(start,stop).toLowerCase(Locale.ROOT):"";
            i=stop;
            char quote=0;
            while (i<source.length()) {
                char ch=source.charAt(i++);
                if (quote!=0) { if (ch==quote) quote=0; }
                else if (ch=='"' || ch==39) quote=ch;
                else if (ch=='>') break;
            }
            if (!skip.isEmpty()) {
                if (close && skip.equals(tag)) skip="";
            } else if (!close && ("script".equals(tag) || "style".equals(tag) || "title".equals(tag))) skip=tag;
            else if (TAGS.contains(tag)) out.append(close?"</":"<").append(tag).append('>');
        }
        if (!readable) throw new IOException();
        return out.toString();
    }
}
