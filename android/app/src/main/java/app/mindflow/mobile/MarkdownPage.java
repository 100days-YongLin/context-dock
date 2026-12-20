package app.mindflow.mobile;

import java.net.URI;
import java.util.ArrayList;
import java.util.List;

/** One bounded window of source. Offsets always refer to the original UTF-16 string. */
final class MarkdownPage {
    static final int LIMIT=4096, MAX_LINES=96, MAX_CELLS=48, MAX_BLOCKS=12;
    static final class Cursor {
        final int offset;
        final String fence, language;
        final List<String> header;

        Cursor() { this(0,"","",null); }
        Cursor(int offset,String fence,String language,List<String> header) {
            this.offset=offset;
            this.fence=fence;
            this.language=language;
            this.header=header;
        }
    }

    enum Kind { TEXT, CODE, TABLE, RULE }
    static final class Block {
        final Kind kind;
        String text="", language="";
        boolean partial;
        final List<List<String>> rows=new ArrayList<>();
        Block(Kind kind) { this.kind=kind; }
    }

    final List<Block> blocks=new ArrayList<>();
    final Cursor next;

    MarkdownPage(String source,Cursor start) {
        int at=start.offset;
        int end=at+Math.min(LIMIT,source.length()-at);
        if (end<source.length() && (Character.isLowSurrogate(source.charAt(end))
                || source.charAt(end)=='\n' && source.charAt(end-1)=='\r')) end--;
        String fence=start.fence, language=start.language;
        List<String> header=start.header;
        StringBuilder text=new StringBuilder();
        int codeStart=at, cells=0, lines=0;
        boolean continued=!fence.isEmpty();
        Block table=null;
        while (at<end && lines<MAX_LINES && blocks.size()<MAX_BLOCKS) {
            int stop=lineEnd(source,at,end);
            boolean whole=stop==source.length() || source.charAt(stop-1)=='\n';
            if (!whole && at>start.offset) break;
            boolean beginning=at==0 || source.charAt(at-1)=='\n';
            String line=source.substring(at,stop);
            String trim=line.trim();
            lines++;
            if (!fence.isEmpty()) {
                if (beginning && whole && trim.startsWith(fence)
                        && run(trim,fence.charAt(0))==trim.length()) {
                    code(source,codeStart,at,language,continued);
                    fence=language="";
                    continued=false;
                }
            } else {
                int marker=beginning && whole ? Math.max(run(trim,'`'),run(trim,'~')) : 0;
                if (marker>=3 && marker<=128) {
                    flush(text);
                    fence=trim.substring(0,marker);
                    language=trim.substring(marker).trim();
                    if (language.length()>32) language="";
                    codeStart=stop;
                    header=null;
                    table=null;
                } else if (whole && beginning && rule(trim)) {
                    flush(text);
                    blocks.add(new Block(Kind.RULE));
                    header=null;
                    table=null;
                } else {
                    List<String> row=beginning && whole ? cells(trim) : null;
                    if (row==null || header!=null && row.size()!=header.size()) {
                        header=null;
                        table=null;
                    }
                    if (row!=null && header==null && stop<end) {
                        int after=lineEnd(source,stop,end);
                        if ((after==source.length() || source.charAt(after-1)=='\n')
                                && divider(cells(source.substring(stop,after).trim()),row.size())) {
                            if (cells+row.size()>MAX_CELLS) break;
                            header=row;
                            stop=after;
                            lines++;
                            row=null;
                        }
                    }
                    if (header==null) text.append(line);
                    else {
                        if (cells+header.size()>MAX_CELLS) break;
                        if (table==null) {
                            flush(text);
                            table=new Block(Kind.TABLE);
                            blocks.add(table);
                            table.rows.add(header);
                            cells+=header.size();
                        }
                        if (row!=null) {
                            table.rows.add(row);
                            cells+=row.size();
                        }
                    }
                }
            }
            at=stop;
        }
        flush(text);
        if (!fence.isEmpty() && (codeStart<at || at==source.length()))
            code(source,codeStart,at,language,continued || at<source.length());
        next=at<source.length()?new Cursor(at,fence,language,header):null;
    }

    private void code(String source,int from,int to,String language,boolean partial) {
        Block block=new Block(Kind.CODE);
        block.language=language;
        block.text=source.substring(from,to);
        block.partial=partial;
        blocks.add(block);
    }

    private void flush(StringBuilder text) {
        if (text.length()==0) return;
        Block block=new Block(Kind.TEXT);
        block.text=text.toString();
        blocks.add(block);
        text.setLength(0);
    }

    private static int lineEnd(String s,int i,int end) {
        while (i<end && s.charAt(i++)!='\n') {}
        return i;
    }

    private static int run(String s,char c) {
        int i=0;
        while (i<s.length() && s.charAt(i)==c) i++;
        return i;
    }

    private static boolean rule(String s) {
        if (s.length()<3 || "-*_".indexOf(s.charAt(0))<0) return false;
        int count=0;
        for (int i=0;i<s.length();i++) {
            if (s.charAt(i)==s.charAt(0)) count++;
            else if (s.charAt(i)!=' ') return false;
        }
        return count>=3;
    }

    private static List<String> cells(String s) {
        if (s.indexOf('|')<0) return null;
        List<String> result=new ArrayList<>();
        StringBuilder cell=new StringBuilder();
        for (int i=s.startsWith("|")?1:0;i<s.length();i++) {
            char c=s.charAt(i);
            if (c=='\\' && i+1<s.length() && s.charAt(i+1)=='|') {
                cell.append('|');
                i++;
            } else if (c=='|') {
                result.add(cell.toString().trim());
                if (result.size()>12) return null;
                cell.setLength(0);
            } else cell.append(c);
        }
        if (cell.length()>0) result.add(cell.toString().trim());
        return result.size()>=2 && result.size()<=12?result:null;
    }

    private static boolean divider(List<String> row,int columns) {
        if (row==null || row.size()!=columns) return false;
        for (String cell:row) if (!cell.matches(":?-{3,}:?")) return false;
        return true;
    }

    static boolean safeLink(String url) {
        if (url.length()>2048 || !url.startsWith("https://") && !url.startsWith("http://")) return false;
        for (int i=0;i<url.length();i++) {
            char c=url.charAt(i);
            if (Character.isISOControl(c) || Character.getType(c)==Character.FORMAT) return false;
        }
        try {
            URI uri=URI.create(url);
            return uri.getHost()!=null && uri.getRawUserInfo()==null && uri.getPort()<=65535;
        } catch (IllegalArgumentException invalid) { return false; }
    }
}
