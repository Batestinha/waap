package android.view.accessibility;

import android.graphics.Rect;
import android.os.Bundle;
import java.util.List;

public class AccessibilityNodeInfo {
    public static final int ACTION_CLICK = 0x00000010;
    public static final int ACTION_SET_TEXT = 0x00200000;
    public static final String ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE = "ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE";
    AccessibilityNodeInfo() { throw new RuntimeException("Stub!"); }
    public void getBoundsInScreen(Rect outBounds) { throw new RuntimeException("Stub!"); }
    public String getViewIdResourceName() { throw new RuntimeException("Stub!"); }
    public CharSequence getText() { throw new RuntimeException("Stub!"); }
    public CharSequence getContentDescription() { throw new RuntimeException("Stub!"); }
    public CharSequence getClassName() { throw new RuntimeException("Stub!"); }
    public CharSequence getPackageName() { throw new RuntimeException("Stub!"); }
    public boolean isEnabled() { throw new RuntimeException("Stub!"); }
    public boolean isClickable() { throw new RuntimeException("Stub!"); }
    public boolean isEditable() { throw new RuntimeException("Stub!"); }
    public boolean isPassword() { throw new RuntimeException("Stub!"); }
    public boolean isCheckable() { throw new RuntimeException("Stub!"); }
    public boolean isChecked() { throw new RuntimeException("Stub!"); }
    public int getChildCount() { throw new RuntimeException("Stub!"); }
    public AccessibilityNodeInfo getChild(int index) { throw new RuntimeException("Stub!"); }
    public AccessibilityNodeInfo getParent() { throw new RuntimeException("Stub!"); }
    public List<AccessibilityAction> getActionList() { throw new RuntimeException("Stub!"); }
    public boolean performAction(int action) { throw new RuntimeException("Stub!"); }
    public boolean performAction(int action, Bundle arguments) { throw new RuntimeException("Stub!"); }

    public static final class AccessibilityAction {
        AccessibilityAction() { throw new RuntimeException("Stub!"); }
        public int getId() { throw new RuntimeException("Stub!"); }
    }
}
