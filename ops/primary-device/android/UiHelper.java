package de.topomare.primarydevice;

import android.accessibilityservice.AccessibilityServiceInfo;
import android.app.UiAutomation;
import android.graphics.Rect;
import android.os.Bundle;
import android.os.HandlerThread;
import android.os.Looper;
import android.view.accessibility.AccessibilityNodeInfo;
import android.view.accessibility.AccessibilityWindowInfo;
import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.lang.reflect.Constructor;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;

/**
 * One accessibility step on the primary device, run by the shell user through app_process:
 *
 *   snapshot                                  every application window as one JSON line
 *   act <package> <id|desc|text> <value> <inspect|click|set>
 *
 * `act` needs exactly one match in the application windows. `click` walks up to the nearest
 * clickable ancestor. `set` reads one line (at most 64 characters) from stdin, so text never
 * appears in a process argument. Output is one JSON line on stdout.
 *
 * Exit codes: 0 done, 2 no match, 3 more than one match, 4 not possible on that node, 1 other.
 * The process halts as soon as its line is written: letting the VM shut down normally races the
 * UiAutomation handler thread, which then makes a binder call on a closed descriptor and dies
 * with SIGKILL (exit 137) after the work already happened.
 */
public final class UiHelper {
    private static final int MAX_NODES = 5000;
    private static final int MAX_DEPTH = 80;

    private static final class Refusal extends Exception {
        final int status;
        final String code;
        Refusal(int status, String code, String message) {
            super(message);
            this.status = status;
            this.code = code;
        }
    }

    public static void main(String[] args) {
        int status;
        String line;
        try {
            line = run(args);
            status = 0;
        } catch (Refusal refusal) {
            line = "{\"ok\":false,\"error\":" + json(refusal.code) + ",\"message\":" + json(refusal.getMessage()) + "}";
            status = refusal.status;
        } catch (Throwable error) {
            line = "{\"ok\":false,\"error\":\"failed\",\"message\":" + json(String.valueOf(error)) + "}";
            status = 1;
        }
        System.out.println(line);
        System.out.flush();
        Runtime.getRuntime().halt(status);
    }

    private static String run(String[] args) throws Exception {
        if (args.length == 1 && ("snapshot".equals(args[0]) || "snapshot-active".equals(args[0]))) {
            UiAutomation automation = connect();
            return snapshot(automation, "snapshot-active".equals(args[0]));
        }
        if (args.length == 5 && ("act".equals(args[0]) || "act-active".equals(args[0]))) {
            String kind = args[2];
            String action = args[4];
            if (!kind.equals("id") && !kind.equals("desc") && !kind.equals("text")) {
                throw new Refusal(1, "usage", "Selector kind must be id, desc or text.");
            }
            if (!action.equals("inspect") && !action.equals("click") && !action.equals("set")) {
                throw new Refusal(1, "usage", "Action must be inspect, click or set.");
            }
            UiAutomation automation = connect();
            return act(automation, args[1], kind, args[3], action, "act-active".equals(args[0]));
        }
        throw new Refusal(1, "usage", "Usage: snapshot[-active] | act[-active] <package> <id|desc|text> <value> <inspect|click|set>");
    }

    private static UiAutomation connect() throws Exception {
        Looper.prepareMainLooper();
        HandlerThread thread = new HandlerThread("wabp-primary-device-ui");
        thread.start();
        Class<?> connectionType = Class.forName("android.app.IUiAutomationConnection");
        Object connection = Class.forName("android.app.UiAutomationConnection").getConstructor().newInstance();
        Constructor<UiAutomation> constructor = UiAutomation.class.getDeclaredConstructor(Looper.class, connectionType);
        constructor.setAccessible(true);
        UiAutomation automation = constructor.newInstance(thread.getLooper(), connection);
        UiAutomation.class.getDeclaredMethod("connect", int.class).invoke(automation, 1);
        AccessibilityServiceInfo info = automation.getServiceInfo();
        info.flags |= AccessibilityServiceInfo.FLAG_REPORT_VIEW_IDS
                | AccessibilityServiceInfo.FLAG_INCLUDE_NOT_IMPORTANT_VIEWS
                | AccessibilityServiceInfo.FLAG_RETRIEVE_INTERACTIVE_WINDOWS;
        automation.setServiceInfo(info);
        return automation;
    }

    private static List<AccessibilityNodeInfo> roots(UiAutomation automation, boolean activeOnly) throws Exception {
        List<AccessibilityNodeInfo> roots = new ArrayList<>();
        for (int attempt = 0; attempt < 20 && roots.isEmpty(); attempt++) {
            if (!activeOnly) {
                for (AccessibilityWindowInfo window : automation.getWindows()) {
                    // Input methods and system bars are not app controls.
                    if (window.getType() != AccessibilityWindowInfo.TYPE_APPLICATION) continue;
                    AccessibilityNodeInfo root = window.getRoot();
                    if (root != null) roots.add(root);
                }
            }
            if (roots.isEmpty()) {
                AccessibilityNodeInfo active = automation.getRootInActiveWindow();
                if (active != null) roots.add(active);
            }
            if (roots.isEmpty()) Thread.sleep(100);
        }
        if (roots.isEmpty()) throw new Refusal(1, "no-window", "No application window is showing.");
        return roots;
    }

    private static String snapshot(UiAutomation automation, boolean activeOnly) throws Exception {
        StringBuilder out = new StringBuilder("{\"ok\":true,\"nodes\":[");
        int[] count = {0};
        for (AccessibilityNodeInfo root : roots(automation, activeOnly)) appendNode(root, out, 0, count);
        out.append("]}");
        return out.toString();
    }

    private static void appendNode(AccessibilityNodeInfo node, StringBuilder out, int depth, int[] count) {
        if (node == null || depth > MAX_DEPTH || count[0] >= MAX_NODES) return;
        Rect rect = new Rect();
        node.getBoundsInScreen(rect);
        if (count[0]++ > 0) out.append(',');
        out.append("{\"id\":").append(json(node.getViewIdResourceName()))
            .append(",\"text\":").append(json(node.getText()))
            .append(",\"desc\":").append(json(node.getContentDescription()))
            .append(",\"cls\":").append(json(node.getClassName()))
            .append(",\"pkg\":").append(json(node.getPackageName()))
            .append(",\"enabled\":").append(node.isEnabled())
            .append(",\"clickable\":").append(node.isClickable())
            .append(",\"editable\":").append(node.isEditable())
            .append(",\"password\":").append(node.isPassword())
            .append(",\"checkable\":").append(node.isCheckable())
            .append(",\"checked\":").append(node.isChecked())
            .append(",\"depth\":").append(depth)
            .append(",\"bounds\":[").append(rect.left).append(',').append(rect.top).append(',')
            .append(rect.right).append(',').append(rect.bottom).append("]}");
        for (int i = 0; i < node.getChildCount(); i++) appendNode(node.getChild(i), out, depth + 1, count);
    }

    private static String act(UiAutomation automation, String pkg, String kind, String value, String action, boolean activeOnly) throws Exception {
        List<AccessibilityNodeInfo> matches = new ArrayList<>();
        int[] count = {0};
        for (AccessibilityNodeInfo root : roots(automation, activeOnly)) collect(root, pkg, kind, value, matches, 0, count);
        if (matches.isEmpty()) throw new Refusal(2, "no-match", "Nothing on screen matches.");
        if (matches.size() > 1) throw new Refusal(3, "ambiguous", matches.size() + " nodes match.");
        AccessibilityNodeInfo node = matches.get(0);
        if (action.equals("inspect")) {
            StringBuilder actions = new StringBuilder();
            for (AccessibilityNodeInfo.AccessibilityAction a : node.getActionList()) {
                if (actions.length() > 0) actions.append(',');
                actions.append(a.getId());
            }
            return "{\"ok\":true,\"editable\":" + node.isEditable() + ",\"clickable\":" + node.isClickable()
                + ",\"enabled\":" + node.isEnabled() + ",\"actions\":[" + actions + "]}";
        }
        if (action.equals("click")) {
            AccessibilityNodeInfo target = node;
            while (target != null && !target.isClickable()) target = target.getParent();
            if (target == null) throw new Refusal(4, "not-clickable", "Neither the node nor an ancestor is clickable.");
            return "{\"ok\":" + target.performAction(AccessibilityNodeInfo.ACTION_CLICK) + "}";
        }
        if (!node.isEditable() || node.isPassword()) throw new Refusal(4, "not-editable", "Not a plain editable field.");
        String text = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8)).readLine();
        if (text == null || text.length() > 64) throw new Refusal(1, "usage", "Expected one line of at most 64 characters on stdin.");
        Bundle arguments = new Bundle();
        arguments.putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, text);
        return "{\"ok\":" + node.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, arguments) + "}";
    }

    private static void collect(AccessibilityNodeInfo node, String pkg, String kind, String value,
                                List<AccessibilityNodeInfo> matches, int depth, int[] count) {
        if (node == null || depth > MAX_DEPTH || count[0]++ >= MAX_NODES) return;
        CharSequence nodePkg = node.getPackageName();
        boolean inPackage = pkg.equals("*") || (nodePkg != null && pkg.contentEquals(nodePkg));
        if (inPackage) {
            CharSequence candidate = kind.equals("id") ? node.getViewIdResourceName()
                : kind.equals("desc") ? node.getContentDescription() : node.getText();
            if (candidate != null && value.contentEquals(candidate)) matches.add(node);
        }
        for (int i = 0; i < node.getChildCount(); i++) collect(node.getChild(i), pkg, kind, value, matches, depth + 1, count);
    }

    private static String json(CharSequence value) {
        if (value == null) return "\"\"";
        StringBuilder out = new StringBuilder("\"");
        for (int i = 0; i < value.length(); i++) {
            char c = value.charAt(i);
            switch (c) {
                case '"': out.append("\\\""); break;
                case '\\': out.append("\\\\"); break;
                case '\n': out.append("\\n"); break;
                case '\r': out.append("\\r"); break;
                case '\t': out.append("\\t"); break;
                default:
                    if (c < 0x20 || c == 0x2028 || c == 0x2029) out.append(String.format("\\u%04x", (int) c));
                    else out.append(c);
            }
        }
        return out.append('"').toString();
    }
}
