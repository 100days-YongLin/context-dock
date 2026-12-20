package app.mindflow.mobile;

import static app.mindflow.mobile.WorkspaceProtocol.*;

/** Shared telemetry colours and labels from the desktop task cards. */
final class WorkspaceCardStyle {
    final int green,greenFill,amber,amberFill,secondary,neutral;
    final WorkspaceWidgets w;

    WorkspaceCardStyle(WorkspaceWidgets w) {
        this.w=w;
        green=w.dark?0xffabd594:0xff406e32;
        greenFill=w.dark?0x247aae66:0x2463984f;
        amber=w.dark?0xffe5cd63:0xff815f08;
        amberFill=w.dark?0x26cab43e:0x26b38b1c;
        secondary=w.dark?0xffbcbdc6:0xff3f3f46;
        neutral=w.dark?0x13ffffff:0x0f0a0a0c;
    }

    int statusColor(MindMapLayout.Card c) {
        if ("failed".equals(c.state) || "offline".equals(c.state) || "blocked".equals(c.state)) return w.warning;
        if (c.terminal()) return secondary;
        if (c.node.optBoolean("blocked")) return w.warning;
        if (c.pending || c.node.optBoolean("sessionBlocked") || "paused".equals(c.state)
                || busy(c.state) || c.activeBelow) return amber;
        return "done".equals(c.state)?green:secondary;
    }

    int fill(int ink) {
        if (ink==green) return greenFill;
        if (ink==amber) return amberFill;
        if (ink==w.warning) return 0x1fde5555;
        return ink==w.accent?w.soft:neutral;
    }

    int modelColor(MindMapLayout.Card c) {
        return "codex".equals(str(c.node,"agent"))?green:w.accent;
    }

    static String model(MindMapLayout.Card c) {
        String value=str(c.node,"model").trim();
        if (value.startsWith("Codex · ")) value=value.substring(8).trim();
        return value.isEmpty()?engine(c.node):value;
    }
}
