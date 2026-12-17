package de.topomare.waap.remote;

import android.content.ContentProvider;
import android.os.ParcelFileDescriptor;
import android.os.SystemClock;
import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.TimeUnit;
import org.json.JSONObject;

final class ViewerLinks {
    private static final ArrayBlockingQueue<Event> LINKS = new ArrayBlockingQueue<>(8);

    private static final class Event {
        final String session;
        final String url;
        final long created = SystemClock.elapsedRealtime();
        Event(String session, String url) {
            this.session = session;
            this.url = url;
        }
    }

    static void publish(ViewerFiles files, String caller, String url) {
        synchronized (ViewerFiles.class) {
            File directory = files.currentDirectory();
            if (directory != null && files.activeApp().equals(caller)) LINKS.offer(new Event(directory.getName(), url));
        }
    }

    static void clear() {
        LINKS.clear();
    }

    static ContentProvider.PipeDataWriter<String> stream(ViewerFiles files) {
        return (output, uri, mime, options, session) -> {
            try (ParcelFileDescriptor.AutoCloseOutputStream stream = new ParcelFileDescriptor.AutoCloseOutputStream(output)) {
                // A fixed-duration reader sends a heartbeat so an abandoned shell pipe is noticed.
                for (int i = 0; i < 60; i++) {
                    files.require(session);
                    Event link = LINKS.poll(2, TimeUnit.SECONDS);
                    files.require(session);
                    if (link != null && (!session.equals(link.session) || SystemClock.elapsedRealtime() - link.created > 4_000)) continue;
                    String line = link == null ? "{}" : new JSONObject().put("url", link.url).toString();
                    stream.write((line + "\n").getBytes(StandardCharsets.UTF_8));
                }
            } catch (Exception error) {
                // A disconnected or expired viewer has no link recipient.
            }
        };
    }
}
