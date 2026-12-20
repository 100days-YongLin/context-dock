package app.mindflow.mobile;

import java.util.LinkedHashMap;
import java.util.Map;
import app.mindflow.mobile.CanvasTabState.Group;

// Run with JDK 17. No Android runtime, storage, network or session required.
public final class CanvasTabStateTest {
    private static Group group(String label,String... ids) {
        Group group=new Group(label);
        for (String id:ids) group.pages.put(id,"同名画布");
        return group;
    }

    private static void check(boolean ok,String message) {
        if (!ok) throw new AssertionError(message);
    }

    public static void main(String[] args) {
        CanvasTabState state=new CanvasTabState();
        Map<String,Group> groups=new LinkedHashMap<>();
        groups.put("a",group("甲","A1","A2"));
        groups.put("b",group("乙","B1","B2"));
        state.update(groups,"b","B2");
        state.update(groups,"a","A1");
        var upper=state.groups;
        var lower=state.pages;
        groups.get("b").pages.put("B1","新名称");
        state.update(groups,"a","A1");
        check(upper==state.groups && lower==state.pages,"unrelated rename rebuilt tracks");
        groups.put("a",group("甲","A2","A1"));
        state.update(groups,"a","A1");
        check(upper==state.groups && lower!=state.pages && state.pages.get(1).selected,
            "same-name reorder did not update just the visible pages");
        lower=state.pages;
        groups.put("b",group("乙改名","B1","B2"));
        state.update(groups,"a","A1");
        check(upper!=state.groups && lower==state.pages,"group rename rebuilt pages");

        state.update(Map.of("",group("全部画布","A1","A2","B1","B2")),"","A1");
        check(state.groups.size()==1 && state.groups.get(0).target.equals("A1"),"invalid flat target");
        state.update(groups,"a","A1");
        check(state.groups.get(1).target.equals("B2"),"temporary fallback erased group memory");
        var flat=Map.of("",group("全部画布","A1","A2","B1","B2"));
        state.update(flat,"","B2");
        state.update(flat,"","B1");
        state.update(flat,"","A1");
        state.update(groups,"a","A1");
        check(state.groups.get(1).target.equals("B1"),"flat switches ignored");
        state.update(groups,"b","B2");
        state.update(groups,"a","A1");
        state.update(flat,"","B2");
        state.update(Map.of("",group("全部画布","A1","A2","B1")),"","A1");
        state.update(groups,"a","A1");
        check(state.groups.get(1).target.equals("B1"),"revoked page remembered after regrant");

        state.update(groups,"b","B2");
        state.update(groups,"a","A1");
        groups.put("a",group("甲","A1","B2"));
        groups.put("b",group("乙改名","B1","A2"));
        state.update(groups,"a","A1");
        check(state.groups.get(1).target.equals("B1"),"moved page selected across groups");
        upper=state.groups;
        groups.put("b",group("乙改名","A2","B1"));
        state.update(groups,"a","A1");
        check(upper!=state.groups && state.groups.get(1).target.equals("A2"),"stale click target");
        state.update(groups,"b","B1");
        state.clear();
        state.update(groups,"a","A1");
        check(state.groups.get(1).target.equals("A2"),"memory escaped its grant");
        System.out.println("CanvasTabStateTest passed");
    }
}
