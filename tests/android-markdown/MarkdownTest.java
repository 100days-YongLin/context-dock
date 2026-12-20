package app.mindflow.mobile;

import java.util.EnumSet;
import java.util.Random;
import static app.mindflow.mobile.MarkdownPage.*;
import static app.mindflow.mobile.MarkdownText.Style.*;

public final class MarkdownTest {
    private static void check(boolean ok,String message) {
        if (!ok) throw new AssertionError(message);
    }

    private static MarkdownPage parse(String s) { return new MarkdownPage(s,new Cursor()); }

    private static void styles() {
        MarkdownText t=new MarkdownText("# 标题\n> **粗体** 和 _斜体_ ~~删除~~\n- `**代码**`\n1. [官网](https://example.org/a(b))\nfile_name_a \\*原文\\*",false);
        check(t.out.toString().equals("标题\n粗体 和 斜体 删除\n•  **代码**\n1. 官网\nfile_name_a *原文*"),"inline text");
        EnumSet<MarkdownText.Style> seen=EnumSet.noneOf(MarkdownText.Style.class);
        for (MarkdownText.Range r:t.ranges) {
            seen.add(r.style);
            if (r.style==LINK) check(r.value.equals("https://example.org/a(b)"),"parentheses");
        }
        check(seen.equals(EnumSet.allOf(MarkdownText.Style.class)),"styles "+seen);
        check(new MarkdownText("https://example.org。",false).ranges.size()==1,"plain URL");
        for (String url:new String[]{"javascript:alert(1)","file:///tmp","data:text/html,x","intent://app",
                "http:///bad","content://host","//host","https://a@b","https://a\\@b",
                "https://a:65536","https://a/%zz","https://a/\u202e","https://a\nb","https://a/"+"a".repeat(2048)}) {
            check(!safeLink(url),"unsafe URI");
            check(new MarkdownText("[点我]("+url+")",false).ranges.isEmpty(),"unsafe span "+url);
        }
    }

    private static void blocks() {
        MarkdownPage page=parse("前文\n---\n~~~java\r\n  **a**\r\n~~~\n|A|B|\n|:---|---:|\n|a\\|b|c|\n尾行");
        check(page.blocks.size()==5,"block count");
        check(page.blocks.get(1).kind==Kind.RULE,"rule");
        Block code=page.blocks.get(2);
        check(!code.partial && code.language.equals("java") && code.text.equals("  **a**\r\n"),"verbatim");
        check(page.blocks.get(3).rows.get(1).get(0).equals("a|b"),"escaped pipe");
        check(parse("A|B\n---|oops").blocks.get(0).kind==Kind.TEXT,"invalid divider");
        check(parse("```\n*unfinished").blocks.get(0).text.equals("*unfinished"),"open fence");
        int rows=0;
        Cursor cursor=new Cursor();
        String table="A|B\n---|---\n"+"甲|乙\n".repeat(500);
        while (cursor!=null) {
            page=new MarkdownPage(table,cursor);
            Block b=page.blocks.get(0);
            check(b.kind==Kind.TABLE && b.rows.size()*2<=MAX_CELLS,"table cap");
            rows+=b.rows.size()-1;
            cursor=page.next;
        }
        check(rows==500,"continued table");
    }

    private static void stress() {
        String raw="😺".repeat(200000)+"\r\n"+"**x**\n".repeat(2000);
        String input="```txt\n"+raw+"```\n";
        StringBuilder copied=new StringBuilder();
        Cursor cursor=new Cursor();
        while (cursor!=null) {
            MarkdownPage page=new MarkdownPage(input,cursor);
            for (Block b:page.blocks) {
                check(b.kind==Kind.CODE && b.partial && b.text.length()<=LIMIT,"bounded code");
                check(b.text.isEmpty() || !Character.isLowSurrogate(b.text.charAt(0)),"unicode boundary");
                copied.append(b.text);
            }
            cursor=page.next;
        }
        check(raw.contentEquals(copied),"exact copy");
        Random rng=new Random(19);
        String alphabet="\n\r\\`~~*_ #[]>|():a-";
        for (int n=0;n<100;n++) {
            StringBuilder fuzz=new StringBuilder();
            for (int i=0;i<LIMIT*2;i++) fuzz.append(alphabet.charAt(rng.nextInt(alphabet.length())));
            String s=fuzz.toString();
            cursor=new Cursor();
            while (cursor!=null) {
                MarkdownPage p=new MarkdownPage(s,cursor);
                check(p.next==null || p.next.offset>cursor.offset && p.next.offset<=cursor.offset+LIMIT,"progress");
                for (Block b:p.blocks) {
                    MarkdownText t=new MarkdownText(b.text,false);
                    for (MarkdownText.Range r:t.ranges)
                        check(r.start>=0 && r.start<r.end && r.end<=t.out.length(),"valid span");
                }
                cursor=p.next;
            }
        }
    }

    public static void main(String[] args) {
        styles();
        blocks();
        stress();
        System.out.println("Markdown tests passed");
    }
}
