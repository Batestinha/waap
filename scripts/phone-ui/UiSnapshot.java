package de.topomare.phoneui;

import android.accessibilityservice.AccessibilityServiceInfo;
import android.app.UiAutomation;
import android.graphics.Rect;
import android.os.HandlerThread;
import android.os.Looper;
import android.view.accessibility.AccessibilityNodeInfo;
import android.view.accessibility.AccessibilityWindowInfo;
import java.lang.reflect.Constructor;

/** A one-shot shell UI snapshot, including screens that never become idle. */
public final class UiSnapshot {
    private static int count;

    public static void main(String[] args) {
        Thread.setDefaultUncaughtExceptionHandler((thread, error) -> {
            error.printStackTrace(System.err);
            System.exit(1);
        });
        try {
            snapshot();
        } catch (Throwable error) {
            error.printStackTrace(System.err);
            System.exit(1);
        }
    }

    private static void snapshot() throws Exception {
        Looper.prepareMainLooper();
        HandlerThread thread = new HandlerThread("wabp-phone-ui-snapshot");
        thread.start();
        UiAutomation automation = null;
        try {
            Class<?> connectionType = Class.forName("android.app.IUiAutomationConnection");
            Object connection = Class.forName("android.app.UiAutomationConnection").getConstructor().newInstance();
            Constructor<UiAutomation> constructor = UiAutomation.class.getDeclaredConstructor(Looper.class, connectionType);
            constructor.setAccessible(true);
            automation = constructor.newInstance(thread.getLooper(), connection);
            UiAutomation.class.getDeclaredMethod("connect", int.class).invoke(automation, 1);
            AccessibilityServiceInfo info = automation.getServiceInfo();
            info.flags |= AccessibilityServiceInfo.FLAG_REPORT_VIEW_IDS
                    | AccessibilityServiceInfo.FLAG_INCLUDE_NOT_IMPORTANT_VIEWS
                    | AccessibilityServiceInfo.FLAG_RETRIEVE_INTERACTIVE_WINDOWS;
            automation.setServiceInfo(info);
            AccessibilityNodeInfo root = null;
            for (int i = 0; i < 20 && root == null; i++) {
                root = automation.getRootInActiveWindow();
                if (root == null) Thread.sleep(100);
            }
            if (root == null) throw new IllegalStateException("No active accessibility root; unlock the phone.");
            StringBuilder xml = new StringBuilder("<?xml version=\"1.0\" encoding=\"UTF-8\"?><hierarchy>");
            boolean appended = false;
            for (AccessibilityWindowInfo window : automation.getWindows()) {
                // IME suggestions and system bars are not app controls.
                if (window.getType() != AccessibilityWindowInfo.TYPE_APPLICATION) continue;
                AccessibilityNodeInfo windowRoot = window.getRoot();
                if (windowRoot != null) {
                    appendNode(windowRoot, xml, 0);
                    appended = true;
                }
            }
            if (!appended) appendNode(root, xml, 0);
            xml.append("</hierarchy>");
            System.out.println(xml);
        } finally {
            if (automation != null) {
                try { UiAutomation.class.getDeclaredMethod("disconnect").invoke(automation); }
                catch (Exception ignored) { }
            }
            thread.quitSafely();
        }
    }

    private static void appendNode(AccessibilityNodeInfo node, StringBuilder xml, int depth) {
        if (node == null || depth > 80 || ++count > 5000) return;
        Rect rect = new Rect();
        node.getBoundsInScreen(rect);
        xml.append("<node");
        attribute(xml, "text", node.getText());
        attribute(xml, "content-desc", node.getContentDescription());
        attribute(xml, "resource-id", node.getViewIdResourceName());
        attribute(xml, "class", node.getClassName());
        attribute(xml, "package", node.getPackageName());
        attribute(xml, "enabled", String.valueOf(node.isEnabled()));
        attribute(xml, "clickable", String.valueOf(node.isClickable()));
        attribute(xml, "password", String.valueOf(node.isPassword()));
        attribute(xml, "bounds", "[" + rect.left + "," + rect.top + "][" + rect.right + "," + rect.bottom + "]");
        xml.append('>');
        for (int i = 0; i < node.getChildCount(); i++) appendNode(node.getChild(i), xml, depth + 1);
        xml.append("</node>");
    }

    private static void attribute(StringBuilder xml, String name, CharSequence value) {
        String text = value == null ? "" : value.toString();
        xml.append(' ').append(name).append("=\"");
        for (int i = 0; i < text.length(); i++) {
            char c = text.charAt(i);
            if (c == '&') xml.append("&amp;");
            else if (c == '<') xml.append("&lt;");
            else if (c == '>') xml.append("&gt;");
            else if (c == '"') xml.append("&quot;");
            else if (c == '\n') xml.append("&#10;");
            else if (c == '\r') xml.append("&#13;");
            else if (c == '\t') xml.append("&#9;");
            else if (c >= 32) xml.append(c);
        }
        xml.append('"');
    }
}
