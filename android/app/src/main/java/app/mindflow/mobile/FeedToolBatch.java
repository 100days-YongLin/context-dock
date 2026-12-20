package app.mindflow.mobile;

import org.json.JSONObject;

import java.util.LinkedHashSet;
import java.util.List;
import java.util.Set;
import java.util.regex.Pattern;

import static app.mindflow.mobile.WorkspaceProtocol.str;

/** A run of adjacent, public phone progress entries. Never inspect tool payloads. */
final class FeedToolBatch {
    private static final Pattern IDENTIFIER=Pattern.compile("[a-zA-Z0-9_./:-]{1,96}");
    final String heading, summary, icon;
    final boolean failed;

    FeedToolBatch(List<JSONObject> steps,boolean live) {
        Set<String> names=new LinkedHashSet<>();
        boolean failure=false, running=false;
        String status="";
        for (JSONObject step:steps) {
            String text=event(step,live);
            int split=text.lastIndexOf(" · ");
            String name=projectedName(step);
            if (name.isEmpty()) name=split<0?text:text.substring(0,split);
            if (names.size()<4) names.add(shortName(name));
            status=split<0?"":text.substring(split+3);
            failure|=error(text);
            running|="执行中".equals(status);
        }
        failed=failure;
        heading=(running?"正在执行 ":"工具记录 ")+steps.size()+" 步";
        if (steps.size()==1) {
            JSONObject first=steps.get(0);
            icon=str(first,"text").trim();
            summary=event(first,live);
        } else {
            icon="";
            String state=failed?"含失败":running?"":status;
            summary=String.join("、",names)+(state.isEmpty()?"":" · "+state);
        }
    }

    static boolean error(String text) {
        return text.contains("失败") || text.contains("错误");
    }

    private static String shortName(String name) {
        return switch (name) {
            case "读取文件" -> "读取";
            case "编辑文件" -> "编辑";
            case "写入文件" -> "写入";
            case "修改文件" -> "修改";
            default -> name;
        };
    }

    private static String projectedName(JSONObject step) {
        String name=str(step,"toolName");
        return IDENTIFIER.matcher(name).matches()?name:"";
    }

    static String event(JSONObject step,boolean live) {
        String text=str(step,"text").trim();
        if (!live && text.endsWith(" · 执行中")) text=text.substring(0,text.lastIndexOf(" · "))+" · 记录";
        String name=projectedName(step);
        return name.isEmpty() || text.startsWith(name+" · ")?text:name+" · "+text;
    }
}
