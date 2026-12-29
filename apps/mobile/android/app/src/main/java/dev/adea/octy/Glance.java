package dev.adea.octy;

import android.Manifest;
import android.app.AlarmManager;
import android.app.PendingIntent;
import android.appwidget.AppWidgetManager;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.content.res.Resources;
import android.net.Uri;
import android.os.Build;
import android.os.SystemClock;
import android.text.format.DateFormat;
import android.text.format.DateUtils;
import android.view.View;
import android.webkit.CookieManager;
import android.widget.RemoteViews;
import androidx.core.app.NotificationChannelCompat;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.content.ContextCompat;
import com.getcapacitor.CapConfig;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Date;
import java.util.List;
import java.util.Map;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * How much works and waits, on the home screen and as a notification that stays (adea#498).
 *
 * The app asks the server for two counts with the sign-in its web view holds, so a push never
 * carries them, and a sign-in that ended anywhere answers 401 and empties every surface.
 */
final class Glance {

    static final String ACTION_TICK = "dev.adea.octy.GLANCE_TICK";
    static final String ACTION_DISMISSED = "dev.adea.octy.GLANCE_DISMISSED";

    private static final String PATH = "/api/v1/account/glance";
    private static final String CHANNEL = "octy-progress";
    private static final int NOTIFICATION = 498;
    /** Counts older than this are shown as old. */
    static final long STALE_MS = DateUtils.HOUR_IN_MILLIS;
    /** A widget broadcast and a push both have to end within ten seconds. */
    private static final int TIMEOUT_MS = 4_000;
    private static final int LIMIT_BYTES = 4_096;

    // What is kept, in the app's private storage: two counts, their time and three switches.
    private static final String ACTIVE = "active";
    private static final String WORKING = "working";
    private static final String NEEDS_YOU = "needsYou";
    private static final String AT = "at";
    private static final String PROGRESS = "progress";
    private static final String DISMISSED = "dismissed";

    /** Raised by every sign-out, so an answer asked for before it is dropped. */
    private static int generation = 0;

    private Glance() {}

    private static SharedPreferences store(Context context) {
        return context.getSharedPreferences("octy-glance", Context.MODE_PRIVATE);
    }

    /** Someone is signed in: from here on the app may ask by itself. */
    static synchronized void activate(Context context) {
        store(context).edit().putBoolean(ACTIVE, true).apply();
    }

    static synchronized void setProgress(Context context, boolean enabled) {
        store(context).edit().putBoolean(PROGRESS, enabled).remove(DISMISSED).apply();
        draw(context);
    }

    /** The person swiped the notification away: it stays away until the work it was about ends. */
    static synchronized void dismissed(Context context) {
        store(context).edit().putBoolean(DISMISSED, true).apply();
        draw(context);
    }

    static synchronized void clear(Context context) {
        generation++;
        store(context).edit().clear().apply();
        draw(context);
    }

    /** Asks the server, then draws. It blocks, so never call it on the main thread. */
    static void refresh(Context context) {
        refresh(context, CapConfig.loadDefault(context).getServerUrl());
    }

    static void refresh(Context context, String origin) {
        int asked;
        synchronized (Glance.class) {
            if (!store(context).getBoolean(ACTIVE, false)) {
                draw(context);
                return;
            }
            asked = generation;
        }
        long at = System.currentTimeMillis();
        int[] counts = null;
        boolean signedOut = false;
        try {
            counts = read(origin);
            signedOut = counts == null;
        } catch (IOException | JSONException | RuntimeException error) {
            // No answer: what was read last stays, with its age.
        }
        synchronized (Glance.class) {
            if (asked != generation) return;
            if (signedOut) {
                clear(context);
                return;
            }
            SharedPreferences store = store(context);
            if (counts != null && at >= store.getLong(AT, 0)) {
                SharedPreferences.Editor edit = store
                    .edit()
                    .putInt(WORKING, counts[0])
                    .putInt(NEEDS_YOU, counts[1])
                    .putLong(AT, at);
                if (counts[0] + counts[1] == 0) edit.remove(DISMISSED);
                edit.apply();
            }
            draw(context);
        }
    }

    /** The two counts, or null when nobody is signed in any more. */
    private static int[] read(String origin) throws IOException, JSONException {
        CookieManager cookies = CookieManager.getInstance();
        String cookie = cookies.getCookie(origin + PATH);
        if (cookie == null || cookie.isEmpty()) return null;
        HttpURLConnection connection = (HttpURLConnection) new URL(origin + PATH).openConnection();
        try {
            // The sign-in goes to Octy's own address and is never carried anywhere else.
            connection.setInstanceFollowRedirects(false);
            connection.setConnectTimeout(TIMEOUT_MS);
            connection.setReadTimeout(TIMEOUT_MS);
            connection.setUseCaches(false);
            connection.setRequestProperty("Accept", "application/json");
            connection.setRequestProperty("Cookie", cookie);
            int status = connection.getResponseCode();
            if (status == 401 || status == 403) return null;
            if (status != 200) throw new IOException("Unexpected answer");
            for (Map.Entry<String, List<String>> header : connection.getHeaderFields().entrySet())
                if ("set-cookie".equalsIgnoreCase(header.getKey()))
                    for (String value : header.getValue()) cookies.setCookie(origin, value);
            JSONObject body = new JSONObject(text(connection.getInputStream()));
            return new int[] { count(body, WORKING), count(body, NEEDS_YOU) };
        } finally {
            connection.disconnect();
        }
    }

    private static int count(JSONObject body, String key) throws JSONException {
        int value = body.getInt(key);
        if (value < 0) throw new JSONException("Not a count");
        return value;
    }

    private static String text(InputStream stream) throws IOException {
        ByteArrayOutputStream bytes = new ByteArrayOutputStream();
        byte[] part = new byte[1024];
        try (InputStream input = stream) {
            for (int read; (read = input.read(part)) != -1; ) {
                bytes.write(part, 0, read);
                if (bytes.size() > LIMIT_BYTES) throw new IOException("Too long");
            }
        }
        return new String(bytes.toByteArray(), StandardCharsets.UTF_8);
    }

    /** Draws what is kept, without asking for anything. */
    private static void draw(Context context) {
        SharedPreferences store = store(context);
        long at = store.getLong(AT, 0);
        long now = System.currentTimeMillis();
        boolean known = store.getBoolean(ACTIVE, false) && at > 0;
        // A clock set back makes a time from the future, which says nothing about now.
        boolean stale = known && (at > now || now - at > STALE_MS);
        int working = store.getInt(WORKING, 0);
        int needsYou = store.getInt(NEEDS_YOU, 0);

        AppWidgetManager widgets = AppWidgetManager.getInstance(context);
        ComponentName provider = new ComponentName(context, GlanceWidget.class);
        if (widgets != null && widgets.getAppWidgetIds(provider).length > 0)
            widgets.updateAppWidget(provider, widget(context, known, stale, working, needsYou, at));

        boolean ongoing =
            known &&
            working + needsYou > 0 &&
            store.getBoolean(PROGRESS, false) &&
            !store.getBoolean(DISMISSED, false);
        if (ongoing) ongoing = notify(context, stale, working, needsYou, at);
        else NotificationManagerCompat.from(context).cancel(NOTIFICATION);
        askAgainLater(context, ongoing);
    }

    static RemoteViews widget(
        Context context,
        boolean known,
        boolean stale,
        int working,
        int needsYou,
        long at
    ) {
        Resources text = context.getResources();
        RemoteViews views = new RemoteViews(context.getPackageName(), R.layout.glance_widget);
        views.setViewVisibility(R.id.glance_counts, known ? View.VISIBLE : View.GONE);
        views.setTextViewText(
            R.id.glance_age,
            known ? age(context, stale, at) : text.getString(R.string.glance_signed_out)
        );
        if (known) {
            views.setTextViewText(R.id.glance_needs_you, String.valueOf(needsYou));
            views.setTextViewText(R.id.glance_working, String.valueOf(working));
            color(context, views, R.id.glance_working, stale ? R.color.glance_muted : R.color.glance_text);
            color(
                context,
                views,
                R.id.glance_needs_you,
                stale ? R.color.glance_muted : needsYou > 0 ? R.color.glance_accent : R.color.glance_text
            );
            views.setContentDescription(
                android.R.id.background,
                summary(text, working, needsYou) + ". " + age(context, stale, at)
            );
        } else views.setContentDescription(android.R.id.background, text.getString(R.string.glance_signed_out));
        views.setOnClickPendingIntent(android.R.id.background, open(context, known ? "tasks" : "home"));
        return views;
    }

    /** The home screen resolves the color itself where it can, so it follows light and dark. */
    private static void color(Context context, RemoteViews views, int view, int color) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) views.setColor(view, "setTextColor", color);
        else views.setTextColor(view, context.getColor(color));
    }

    /** False when the person does not allow Octy to notify. */
    private static boolean notify(Context context, boolean stale, int working, int needsYou, long at) {
        NotificationManagerCompat manager = NotificationManagerCompat.from(context);
        boolean allowed =
            Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU ||
            ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) ==
                PackageManager.PERMISSION_GRANTED;
        if (!allowed || !manager.areNotificationsEnabled()) return false;
        Resources text = context.getResources();
        manager.createNotificationChannel(
            new NotificationChannelCompat.Builder(CHANNEL, NotificationManagerCompat.IMPORTANCE_LOW)
                .setName(text.getString(R.string.glance_progress))
                .setShowBadge(false)
                .build()
        );
        Intent dismissed = new Intent(context, GlanceWidget.class).setAction(ACTION_DISMISSED);
        NotificationCompat.Builder notification = new NotificationCompat.Builder(context, CHANNEL)
            .setSmallIcon(R.drawable.ic_stat_octy)
            .setColor(context.getColor(R.color.glance_accent))
            .setContentTitle(summary(text, working, needsYou))
            .setContentText(age(context, stale, at))
            .setCategory(NotificationCompat.CATEGORY_PROGRESS)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setContentIntent(open(context, "tasks"))
            .setDeleteIntent(broadcast(context, dismissed))
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setLocalOnly(true)
            .setShowWhen(false)
            // Android 16 keeps it in the status bar and on the lock screen, where the person lets it.
            .setRequestPromotedOngoing(!stale)
            .setShortCriticalText(String.valueOf(needsYou > 0 ? needsYou : working));
        manager.notify(NOTIFICATION, notification.build());
        return true;
    }

    private static String summary(Resources text, int working, int needsYou) {
        String works = text.getQuantityString(R.plurals.glance_working, working, working);
        String waits = text.getQuantityString(R.plurals.glance_needs_you, needsYou, needsYou);
        if (needsYou == 0) return works;
        return working == 0 ? waits : text.getString(R.string.glance_both, waits, works);
    }

    private static String age(Context context, boolean stale, long at) {
        Date date = new Date(at);
        String time = DateUtils.isToday(at)
            ? DateFormat.getTimeFormat(context).format(date)
            : DateFormat.getMediumDateFormat(context).format(date);
        return context.getString(stale ? R.string.glance_stale : R.string.glance_as_of, time);
    }

    /** Opens one of Octy's own pages, by the link the web client already checks. */
    private static PendingIntent open(Context context, String page) {
        Uri link = Uri.parse(context.getString(R.string.octy_scheme) + "://" + page);
        Intent intent = new Intent(Intent.ACTION_VIEW, link, context, MainActivity.class)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        return PendingIntent.getActivity(
            context,
            0,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );
    }

    private static PendingIntent broadcast(Context context, Intent intent) {
        return PendingIntent.getBroadcast(
            context,
            0,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );
    }

    /**
     * A notification that stays has no update period of its own, so while it is up the app asks again
     * about every half hour. The alarm never wakes the phone.
     */
    private static void askAgainLater(Context context, boolean ongoing) {
        AlarmManager alarms = context.getSystemService(AlarmManager.class);
        PendingIntent tick = broadcast(context, new Intent(context, GlanceWidget.class).setAction(ACTION_TICK));
        if (!ongoing) alarms.cancel(tick);
        else alarms.set(
            AlarmManager.ELAPSED_REALTIME,
            SystemClock.elapsedRealtime() + AlarmManager.INTERVAL_HALF_HOUR,
            tick
        );
    }
}
