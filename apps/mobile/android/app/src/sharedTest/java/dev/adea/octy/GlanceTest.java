package dev.adea.octy;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationManager;
import android.content.Context;
import android.content.SharedPreferences;
import android.os.Build;
import android.os.SystemClock;
import android.service.notification.StatusBarNotification;
import android.view.View;
import android.webkit.CookieManager;
import android.widget.FrameLayout;
import android.widget.TextView;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;

/**
 * The widget and the notification that stays, against a server in this test. It runs twice: on this
 * computer (`./gradlew testDebugUnitTest`), and on a phone or an emulator (`./gradlew
 * connectedDebugAndroidTest`, with a dev build, the only one that opens plain http).
 */
@RunWith(AndroidJUnit4.class)
public class GlanceTest {

    private final Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
    private final Server server = new Server();

    @Before
    public void signIn() throws IOException {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU)
            InstrumentationRegistry.getInstrumentation()
                .getUiAutomation()
                .grantRuntimePermission(context.getPackageName(), Manifest.permission.POST_NOTIFICATIONS);
        server.start();
        CookieManager.getInstance().setCookie(server.origin(), "session=signed-in");
        Glance.clear(context);
        Glance.activate(context);
        Glance.setProgress(context, true);
    }

    @After
    public void signOut() throws IOException {
        Glance.clear(context);
        server.close();
    }

    @Test
    public void startsUpdatesAndEndsWithTheWork() {
        answer(1, 0);
        shows("1 task working");
        assertEquals("session=signed-in", server.cookie);
        answer(2, 1);
        shows("1 task needs you, 2 tasks working");
        answer(0, 0);
        showsNothing();
    }

    @Test
    public void aRepeatedPushChangesNothing() {
        answer(1, 0);
        answer(1, 0);
        shows("1 task working");
    }

    @Test
    public void staysOffUntilItIsTurnedOn() {
        Glance.setProgress(context, false);
        answer(1, 0);
        showsNothing();
        Glance.setProgress(context, true);
        shows("1 task working");
        Glance.setProgress(context, false);
        showsNothing();
    }

    @Test
    public void aSignInThatEndedElsewhereEmptiesEverything() {
        answer(1, 1);
        shows("1 task needs you, 1 task working");
        server.status = 401;
        Glance.refresh(context, server.origin());
        showsNothing();
        assertTrue(kept().getAll().isEmpty());
        int asked = server.asked;
        Glance.refresh(context, server.origin());
        assertEquals("A push after sign-out asks for nothing", asked, server.asked);
    }

    @Test
    public void anAnswerThatArrivesAfterSignOutIsDropped() {
        server.beforeAnswer = () -> Glance.clear(context);
        answer(3, 3);
        showsNothing();
        assertTrue(kept().getAll().isEmpty());
    }

    @Test
    public void swipedAwayItStaysAwayUntilTheWorkEnds() {
        answer(1, 0);
        Glance.dismissed(context);
        answer(2, 0);
        showsNothing();
        answer(0, 0);
        answer(1, 0);
        shows("1 task working");
    }

    @Test
    public void theBarSaysThatATaskRunsAndNothingAboutHowFar() {
        answer(1, 1);
        shows("1 task needs you, 1 task working");
        assertTrue(shown().extras.getBoolean(Notification.EXTRA_PROGRESS_INDETERMINATE));
        answer(0, 1);
        shows("1 task needs you");
        assertFalse(shown().extras.getBoolean(Notification.EXTRA_PROGRESS_INDETERMINATE));
    }

    @Test
    public void whatWasKeptIsShownAgainAfterARestart() {
        answer(1, 0);
        shows("1 task working");
        context.getSystemService(NotificationManager.class).cancelAll();
        showsNothing();
        server.status = 503;
        Glance.refresh(context, server.origin());
        shows("1 task working");
    }

    @Test
    public void nothingItShowsCanHoldMoreThanTheCounts() {
        server.body = "{\"working\":1,\"needsYou\":0,\"title\":\"Secret plan\"}";
        Glance.refresh(context, server.origin());
        shows("1 task working");
        assertFalse(shown().extras.toString().contains("Secret"));
        assertFalse(kept().getAll().toString().contains("Secret"));
    }

    @Test
    public void oldCountsSayHowOldTheyAre() {
        answer(1, 1);
        assertTrue(age().startsWith("As of "));
        server.status = 503;
        long old = System.currentTimeMillis() - Glance.STALE_MS - 1;
        kept().edit().putLong("at", old).apply();
        Glance.refresh(context, server.origin());
        shows("1 task needs you, 1 task working");
        assertTrue(age(), age().startsWith("Not updated since "));
        assertFalse(shown().extras.getBoolean(Notification.EXTRA_PROGRESS_INDETERMINATE));
    }

    @Test
    public void theWidgetShowsTheCountsOrAsksToOpenOcty() {
        long now = System.currentTimeMillis();
        Glance.Counts counts = Glance.Counts.of(2, 1, now, now);
        View signedIn = draw(counts, Glance.Size.FULL);
        assertEquals("2", text(signedIn, R.id.glance_working));
        assertEquals("1", text(signedIn, R.id.glance_needs_you));
        assertTrue(text(signedIn, R.id.glance_age).startsWith("As of "));
        assertEquals("1 needs you", text(draw(counts, Glance.Size.LINE), R.id.glance_title));
        assertEquals("1 needs you, 2 working", text(draw(counts, Glance.Size.WIDE_LINE), R.id.glance_title));
        for (Glance.Size size : Glance.Size.values()) {
            assertTrue(says(draw(counts, size)).startsWith("1 task needs you, 2 tasks working. As of "));
            assertEquals("Open Octy to see your tasks", says(draw(Glance.Counts.none(), size)));
        }
    }

    private View draw(Glance.Counts counts, Glance.Size size) {
        View[] drawn = new View[1];
        InstrumentationRegistry.getInstrumentation()
            .runOnMainSync(() ->
                drawn[0] = Glance.widget(context, counts, size).apply(context, new FrameLayout(context))
            );
        return drawn[0];
    }

    /** What a screen reader says. */
    private static String says(View widget) {
        return String.valueOf(widget.findViewById(android.R.id.background).getContentDescription());
    }

    private static String text(View view, int id) {
        return ((TextView) view.findViewById(id)).getText().toString();
    }

    private SharedPreferences kept() {
        return context.getSharedPreferences("octy-glance", Context.MODE_PRIVATE);
    }

    private void answer(int working, int needsYou) {
        server.body = "{\"working\":" + working + ",\"needsYou\":" + needsYou + "}";
        Glance.refresh(context, server.origin());
    }

    private Notification shown() {
        StatusBarNotification[] active = context
            .getSystemService(NotificationManager.class)
            .getActiveNotifications();
        assertTrue("One notification at most", active.length <= 1);
        return active.length == 0 ? null : active[0].getNotification();
    }

    private String title() {
        Notification shown = shown();
        return shown == null ? "" : String.valueOf(shown.extras.getCharSequence(Notification.EXTRA_TITLE));
    }

    private String age() {
        return String.valueOf(shown().extras.getCharSequence(Notification.EXTRA_TEXT));
    }

    /** The system posts and removes notifications a moment after it was asked to. */
    private void shows(String title) {
        long until = SystemClock.elapsedRealtime() + 20_000;
        while (!title.equals(title()) && SystemClock.elapsedRealtime() < until) SystemClock.sleep(50);
        assertEquals(title, title());
        assertTrue((shown().flags & Notification.FLAG_ONGOING_EVENT) != 0);
    }

    private void showsNothing() {
        SystemClock.sleep(500);
        long until = SystemClock.elapsedRealtime() + 20_000;
        while (shown() != null && SystemClock.elapsedRealtime() < until) SystemClock.sleep(50);
        assertNull(shown());
    }

    /** Answers one request at a time with what the test last set. */
    private static final class Server {

        volatile int status = 200;
        volatile String body = "{}";
        volatile String cookie;
        volatile int asked;
        volatile Runnable beforeAnswer = () -> {};
        private ServerSocket socket;

        void start() throws IOException {
            socket = new ServerSocket(0);
            new Thread(() -> {
                while (!socket.isClosed())
                    try (Socket client = socket.accept()) {
                        answer(client);
                    } catch (IOException closed) {
                        // The test ended, or the app stopped waiting.
                    }
            }).start();
        }

        String origin() {
            return "http://127.0.0.1:" + socket.getLocalPort();
        }

        void close() throws IOException {
            socket.close();
        }

        private void answer(Socket client) throws IOException {
            BufferedReader request = new BufferedReader(
                new InputStreamReader(client.getInputStream(), StandardCharsets.US_ASCII)
            );
            for (String line; (line = request.readLine()) != null && !line.isEmpty(); )
                if (line.regionMatches(true, 0, "cookie: ", 0, 8)) cookie = line.substring(8);
            asked++;
            beforeAnswer.run();
            String head =
                "HTTP/1.1 " +
                status +
                " Answer\r\nContent-Type: application/json\r\nContent-Length: " +
                body.length() +
                "\r\nConnection: close\r\n\r\n";
            client.getOutputStream().write((head + body).getBytes(StandardCharsets.US_ASCII));
        }
    }
}
