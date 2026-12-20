package app.mindflow.mobile;

import java.util.ArrayList;
import java.util.List;

/** Style ranges are independent of Android so malformed input can be tested on the JVM. */
final class MarkdownText {
    enum Style { HEADING, QUOTE, LIST, BOLD, ITALIC, STRIKE, CODE, LINK }
    static final class Range {
        final Style style;
        final int start,end;
        final String value;

        Range(Style style,int start,int end,String value) {
            this.style=style;
            this.start=start;
            this.end=end;
            this.value=value;
        }
    }

    final StringBuilder out=new StringBuilder();
    final List<Range> ranges=new ArrayList<>();
    private int budget=160;

    MarkdownText(String source,boolean cell) {
        if (cell) inline(source,0,true);
        else {
            String[] lines=source.replace("\r\n","\n").split("\n",-1);
            for (int i=0;i<lines.length;i++) {
                if (i==lines.length-1 && lines[i].isEmpty()) break;
                if (i>0) out.append('\n');
                line(lines[i]);
            }
        }
    }

    private void line(String s) {
        int start=out.length();
        int i=0;
        while (i<s.length() && s.charAt(i)==' ') i++;
        boolean quote=s.startsWith(">",i);
        if (quote) {
            i++;
            if (s.startsWith(" ",i)) i++;
        }
        int marker=i;
        while (i<s.length() && s.charAt(i)=='#') i++;
        int level=i-marker;
        boolean heading=level>=1 && level<=6 && s.startsWith(" ",i);
        boolean list=false;
        if (heading) i++;
        else {
            i=marker;
            if (s.startsWith("- ",i) || s.startsWith("+ ",i) || s.startsWith("* ",i)) {
                out.append(s,0,quote?0:marker).append("•  ");
                i+=2;
                list=true;
            } else {
                int n=i;
                while (n<s.length() && Character.isDigit(s.charAt(n))) n++;
                list=n>i && (s.startsWith(". ",n) || s.startsWith(") ",n));
                if (!quote) i=0;
            }
        }
        inline(s.substring(i),0,true);
        if (heading) add(Style.HEADING,start,Integer.toString(level));
        if (list) add(Style.LIST,start,"");
        if (quote) add(Style.QUOTE,start,"");
    }

    private void add(Style style,int start,String value) {
        if (start<out.length()) ranges.add(new Range(style,start,out.length(),value));
    }

    private void inline(String s,int depth,boolean links) {
        int i=0;
        while (i<s.length() && depth<5 && budget>0) {
            char c=s.charAt(i);
            if (c=='\\' && i+1<s.length() && "\\`*_~[]()".indexOf(s.charAt(i+1))>=0) {
                out.append(s.charAt(i+1));
                i+=2;
                continue;
            }
            int start=out.length();
            if (links && c=='[' && (i==0 || s.charAt(i-1)!='!')) {
                int mid=s.indexOf("](",i+1);
                int nested=s.indexOf('[',i+1);
                if (mid>i+1 && mid-i<=512 && (nested<0 || nested>=mid)) {
                    int end=mid+2, nesting=1;
                    while (end<s.length()) {
                        char ch=s.charAt(end);
                        if (ch=='(') nesting++;
                        if (ch==')' && --nesting==0) break;
                        end++;
                    }
                    if (end<s.length()) {
                        String url=s.substring(mid+2,end);
                        if (MarkdownPage.safeLink(url)) {
                            budget--;
                            inline(s.substring(i+1,mid),depth+1,false);
                            add(Style.LINK,start,url);
                        } else out.append(s,i,end+1);
                        i=end+1;
                        continue;
                    }
                }
            }
            if (links && (s.startsWith("https://",i) || s.startsWith("http://",i))
                    && (i==0 || Character.isWhitespace(s.charAt(i-1)) || "<（".indexOf(s.charAt(i-1))>=0)) {
                int end=i;
                while (end<s.length() && !Character.isWhitespace(s.charAt(end))
                        && "<>，。！？、）".indexOf(s.charAt(end))<0) end++;
                while (end>i && ".,!?)".indexOf(s.charAt(end-1))>=0) end--;
                String url=s.substring(i,end);
                out.append(url);
                if (MarkdownPage.safeLink(url)) {
                    budget--;
                    add(Style.LINK,start,url);
                }
                i=end;
                continue;
            }
            if ("`*_~".indexOf(c)>=0 && !(c=='_' && i>0 && Character.isLetterOrDigit(s.charAt(i-1)))) {
                int length=1;
                while (i+length<s.length() && s.charAt(i+length)==c) length++;
                int from=i+length;
                if (length<=3 && (c!='~' || length==2) && from<s.length()
                        && (c=='`' || !Character.isWhitespace(s.charAt(from)))) {
                    String token=s.substring(i,from);
                    int end=s.indexOf(token,from);
                    if (end>from && (c=='`' || !Character.isWhitespace(s.charAt(end-1)))) {
                        budget--;
                        if (c=='`') out.append(s,from,end);
                        else inline(s.substring(from,end),depth+1,links);
                        if (c=='`') add(Style.CODE,start,"");
                        else if (c=='~') add(Style.STRIKE,start,"");
                        else {
                            if (length>=2) add(Style.BOLD,start,"");
                            if (length!=2) add(Style.ITALIC,start,"");
                        }
                        i=end+length;
                        continue;
                    }
                }
                out.append(s,i,from);
                i=from;
                continue;
            }
            out.append(c);
            i++;
        }
        out.append(s,i,s.length());
    }
}
