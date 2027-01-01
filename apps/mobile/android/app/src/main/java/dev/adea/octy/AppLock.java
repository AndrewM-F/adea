package dev.adea.octy;

import android.app.KeyguardManager;
import android.content.Context;
import android.content.SharedPreferences;
import android.os.Build;
import android.os.SystemClock;
import android.view.LayoutInflater;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import androidx.annotation.NonNull;
import androidx.annotation.VisibleForTesting;
import androidx.biometric.BiometricManager.Authenticators;
import androidx.biometric.BiometricPrompt;
import androidx.core.content.ContextCompat;
import androidx.fragment.app.FragmentActivity;
import androidx.lifecycle.DefaultLifecycleObserver;
import androidx.lifecycle.LifecycleOwner;
import java.util.function.Consumer;

/**
 * Asks for a fingerprint, a face or the phone's own screen lock before Octy shows (adea#498). It
 * keeps out a person who holds the unlocked phone. It is not encryption: the sign-in stays where it
 * was, and signing out from another device still ends it.
 *
 * The app owns the setting and the lock, so the page can ask to change it and never skip it.
 */
final class AppLock implements DefaultLifecycleObserver {

    /** A photo picker or a quick look at another app does not lock Octy. */
    static final long AWAY_MS = 60_000;

    private static final int ALLOWED = Authenticators.BIOMETRIC_WEAK | Authenticators.DEVICE_CREDENTIAL;
    private static final String ENABLED = "enabled";

    // These outlive the activity and end with the process, so a new process starts locked.
    private static boolean unlocked;
    private static long leftAt;

    private final FragmentActivity activity;
    private final View page;
    /** Asks the person, and answers whether they opened the phone's own lock. */
    private final Consumer<Consumer<Boolean>> phone;
    private View cover;
    private boolean asking;
    private boolean asked;

    AppLock(FragmentActivity activity, View page) {
        this(activity, page, done -> prompt(activity, done));
    }

    @VisibleForTesting
    AppLock(FragmentActivity activity, View page, Consumer<Consumer<Boolean>> phone) {
        this.activity = activity;
        this.page = page;
        this.phone = phone;
    }

    private static SharedPreferences store(Context context) {
        return context.getSharedPreferences("app-lock", Context.MODE_PRIVATE);
    }

    static boolean enabled(Context context) {
        return store(context).getBoolean(ENABLED, false);
    }

    /** Whether the phone has a screen lock to ask for. */
    static boolean available(Context context) {
        return context.getSystemService(KeyguardManager.class).isDeviceSecure();
    }

    /** As a new process finds it, for the tests. */
    @VisibleForTesting
    static void reset(Context context, boolean enabled) {
        store(context).edit().putBoolean(ENABLED, enabled).commit();
        unlocked = false;
    }

    static boolean mustLock(boolean unlocked, long awayMs) {
        return !unlocked || awayMs >= AWAY_MS;
    }

    boolean locked() {
        return cover != null;
    }

    /** Turns the lock on or off once the person has shown they can open it. */
    void setEnabled(boolean enabled, Consumer<Boolean> done) {
        if (enabled == enabled(activity)) {
            done.accept(enabled);
            return;
        }
        ask(ok -> {
            if (ok) store(enabled);
            done.accept(enabled(activity));
        });
    }

    private void store(boolean enabled) {
        store(activity).edit().putBoolean(ENABLED, enabled).apply();
        unlocked = true;
        hideFromRecents(enabled);
    }

    @Override
    public void onCreate(@NonNull LifecycleOwner owner) {
        hideFromRecents(enabled(activity));
    }

    @Override
    public void onStart(@NonNull LifecycleOwner owner) {
        if (!enabled(activity)) return;
        if (!available(activity)) {
            // Removing the screen lock takes that same lock, so its owner did it.
            store(false);
            uncover();
            return;
        }
        if (!mustLock(unlocked, SystemClock.elapsedRealtime() - leftAt)) return;
        unlocked = false;
        if (!asking) asked = false;
        cover();
    }

    @Override
    public void onResume(@NonNull LifecycleOwner owner) {
        if (locked() && !asked) unlock();
    }

    @Override
    public void onStop(@NonNull LifecycleOwner owner) {
        if (unlocked) leftAt = SystemClock.elapsedRealtime();
    }

    private void unlock() {
        asked = true;
        ask(ok -> {
            if (!ok) return;
            unlocked = true;
            uncover();
        });
    }

    private void ask(Consumer<Boolean> done) {
        if (asking) {
            done.accept(false);
            return;
        }
        asking = true;
        phone.accept(ok -> {
            asking = false;
            done.accept(ok);
        });
    }

    private static void prompt(FragmentActivity activity, Consumer<Boolean> done) {
        BiometricPrompt.AuthenticationCallback callback = new BiometricPrompt.AuthenticationCallback() {
            @Override
            public void onAuthenticationSucceeded(@NonNull BiometricPrompt.AuthenticationResult result) {
                done.accept(true);
            }

            @Override
            public void onAuthenticationError(int code, @NonNull CharSequence message) {
                done.accept(false);
            }
        };
        new BiometricPrompt(activity, ContextCompat.getMainExecutor(activity), callback).authenticate(
            new BiometricPrompt.PromptInfo.Builder()
                .setTitle(activity.getString(R.string.app_lock_ask))
                .setAllowedAuthenticators(ALLOWED)
                .setConfirmationRequired(false)
                .build()
        );
    }

    /** Over the page and everything it can open. The page itself leaves the screen reader too. */
    private void cover() {
        if (cover != null) return;
        ViewGroup window = (ViewGroup) activity.getWindow().getDecorView();
        cover = LayoutInflater.from(activity).inflate(R.layout.app_lock, window, false);
        cover.findViewById(R.id.app_lock_open).setOnClickListener(view -> unlock());
        page.setVisibility(View.INVISIBLE);
        window.addView(cover);
    }

    private void uncover() {
        if (cover == null) return;
        ((ViewGroup) cover.getParent()).removeView(cover);
        cover = null;
        page.setVisibility(View.VISIBLE);
        page.requestFocus();
    }

    private void hideFromRecents(boolean hide) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) activity.setRecentsScreenshotEnabled(!hide);
        else activity.getWindow().setFlags(hide ? WindowManager.LayoutParams.FLAG_SECURE : 0, WindowManager.LayoutParams.FLAG_SECURE);
    }
}
