package app.mindflow.mobile;

import java.io.File;
import java.io.IOException;
import java.nio.file.Files;

/** Host test with synthetic bytes. No device, network or production cache. */
public final class FilePreviewContentTest {
    private static void check(boolean ok) { if (!ok) throw new AssertionError(); }
    private interface Read { void run() throws IOException; }
    private static void refused(Read read) throws IOException {
        try { read.run(); throw new AssertionError("unexpected preview"); }
        catch (IOException expected) { }
    }

    public static void main(String[] args) throws IOException {
        for (String name:new String[]{"示例.PdF","A.HTM","A.Html","notes.MD","plain.txt","data.CSV"})
            check(FilePreview.supports(name));
        for (String bad:new String[]{null,"","a.svg","a.pdf.exe","../a.pdf","a\\b.htm","a\u202e.txt","a.md "})
            check(!FilePreview.supports(bad));
        for (int[] shape:new int[][]{{400,700},{50000,90000},{1,99999},{100000,1}}) {
            int[] size=FilePreviewContent.raster(shape[0],shape[1],4096);
            check(size[0]>0 && size[1]>0 && size[0]<=3072 && size[1]<=3072 && size[0]*size[1]<=3145728);
        }
        refused(()->FilePreviewContent.raster(0,10,800));
        refused(()->FilePreviewContent.raster(Integer.MAX_VALUE,2,800));
        String html="<meta http-equiv=refresh content='0;url=file:///bad'><base href='content://bad'>"+
            "<STYLE>@import 'https://bad'</STYLE><SCRIPT>alert(1)</SCRIPT>"+
            "<h1 onclick='bad()'>标题</h1><a href='intent://bad'>链接</a>"+
            "<img src=file:///bad><iframe srcdoc='<script>bad()</script>'></iframe>"+
            "<p style='background:url(https://bad)'>A &lt; B</p>";
        check(FilePreviewContent.passive(html).equals("<h1>标题</h1>链接<p>A &lt; B</p>"));
        refused(()->FilePreviewContent.passive("<script>hidden()</script><img src=file:///bad>"));
        refused(()->FilePreviewContent.passive("<br>".repeat(40001)));
        File file=Files.createTempFile("fixture","").toFile();
        try {
            for (int pad=0;pad<4;pad++) {
                String original="X".repeat(pad)+"🚆".repeat(11000)+"\n"+"中文".repeat(5000);
                Files.writeString(file.toPath(),"\ufeff"+original);
                StringBuilder result=new StringBuilder();
                for (long offset=0;offset>=0;) {
                    FilePreviewContent part=new FilePreviewContent(file,offset,false);
                    check(part.next<0 || part.next>offset);
                    result.append(part.text);
                    offset=part.next;
                }
                check(original.contentEquals(result));
            }
            Files.write(file.toPath(),new byte[]{(byte)0xff});
            refused(()->new FilePreviewContent(file,0,false));
            Files.write(file.toPath(),new byte[2*1024*1024+1]);
            refused(()->new FilePreviewContent(file,0,true));
        } finally { Files.deleteIfExists(file.toPath()); }
        System.out.println("Preview allowlist, raster bounds, static HTML and UTF-8 paging passed");
    }
}
