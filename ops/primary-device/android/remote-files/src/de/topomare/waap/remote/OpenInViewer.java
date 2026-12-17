package de.topomare.waap.remote;

import android.app.Activity;
import android.content.Intent;
import android.os.Bundle;
import java.net.URI;

public final class OpenInViewer extends Activity {
    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        try {
            String caller = (String) Activity.class.getMethod("getLaunchedFromPackage").invoke(this);
            String link = getIntent().getDataString();
            if (caller != null && ("com.whatsapp".equals(caller) || "com.whatsapp.w4b".equals(caller)) &&
                Intent.ACTION_VIEW.equals(getIntent().getAction()) && safeLink(link)) {
                ViewerLinks.publish(new ViewerFiles(this), caller, link);
            }
        } catch (ReflectiveOperationException | RuntimeException error) {
            // Android 13 reports the launch package only to trusted callers. Referrer extras are forgeable.
        } finally {
            finish();
        }
    }

    private boolean safeLink(String link) {
        if (link == null || link.length() > 2048) return false;
        try {
            URI uri = URI.create(link);
            return ("http".equalsIgnoreCase(uri.getScheme()) || "https".equalsIgnoreCase(uri.getScheme()))
                && uri.getHost() != null && uri.getUserInfo() == null;
        } catch (IllegalArgumentException error) {
            return false;
        }
    }
}
