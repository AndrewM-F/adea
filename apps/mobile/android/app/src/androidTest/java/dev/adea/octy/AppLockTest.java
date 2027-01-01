package dev.adea.octy;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import android.app.UiAutomation;
import android.content.Context;
import android.content.Intent;
import android.os.ParcelFileDescriptor;
import android.os.SystemClock;
import android.view.View;
import android.view.accessibility.AccessibilityNodeInfo;
import android.widget.FrameLayout;
import androidx.fragment.app.FragmentActivity;
import androidx.lifecycle.Lifecycle;
import androidx.test.core.app.ActivityScenario;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import java.io.IOException;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.BooleanSupplier;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;

/**
 * The app's lock against the phone's own screen lock, on an emulator. It sets a PIN and removes it
 * again, so it refuses to run on a phone that already has a screen lock.
 */
@RunWith(AndroidJUnit4.class)
public class AppLockTest {

    private static final String PIN = "2580";

    private final Context context = InstrumentationRegistry.getInstrumentation().getTargetContext();
    private final UiAutomation device = InstrumentationRegistry.getInstrumentation().getUiAutomation();
    private boolean pinSet;
    private ActivityScenario<FragmentActivity> scenario;
    private AppLock lock;
    private View page;

    @Before
    public void setPin() throws IOException {
        assertFalse("This phone has a screen lock", AppLock.available(context));
        shell("locksettings set-pin " + PIN);
        pinSet = true;
        eventually(() -> AppLock.available(context));
        AppLock.reset(context, false);
    }

    @After
    public void removePin() throws IOException {
        if (scenario != null) scenario.close();
        AppLock.reset(context, false);
        if (pinSet) shell("locksettings clear --old " + PIN);
    }

    @Test
    public void staysOpenUntilItIsTurnedOn() {
        open();
        assertOpen();
    }

    @Test
    public void startsLockedAndOpensWithThePin() throws IOException {
        AppLock.reset(context, true);
        open();
        assertLocked();
        enterPin();
        eventually(() -> !lock.locked());
        assertOpen();
    }

    @Test
    public void staysLockedWhenThePersonCancels() throws IOException {
        AppLock.reset(context, true);
        open();
        cancel();
        assertLocked();
        press("Unlock");
        enterPin();
        eventually(() -> !lock.locked());
    }

    @Test
    public void locksAgainOnlyAfterAWhileAway() throws IOException {
        AppLock.reset(context, true);
        open();
        enterPin();
        eventually(() -> !lock.locked());
        scenario.moveToState(Lifecycle.State.CREATED);
        scenario.moveToState(Lifecycle.State.RESUMED);
        assertOpen();
        assertFalse(AppLock.mustLock(true, AppLock.AWAY_MS - 1));
        assertTrue(AppLock.mustLock(true, AppLock.AWAY_MS));
        assertTrue(AppLock.mustLock(false, 0));
    }

    @Test
    public void changesOnlyOnceThePersonConfirms() throws IOException {
        open();
        AtomicReference<Boolean> answer = change(true);
        cancel();
        eventually(() -> answer.get() != null);
        assertEquals(false, answer.get());
        assertFalse(AppLock.enabled(context));
        AtomicReference<Boolean> second = change(true);
        enterPin();
        eventually(() -> second.get() != null);
        assertEquals(true, second.get());
        assertTrue(AppLock.enabled(context));
        assertOpen();
    }

    @Test
    public void turnsOffWithThePhonesScreenLock() throws IOException {
        AppLock.reset(context, true);
        shell("locksettings clear --old " + PIN);
        pinSet = false;
        eventually(() -> !AppLock.available(context));
        open();
        assertOpen();
        assertFalse(AppLock.enabled(context));
    }

    private void open() {
        scenario = ActivityScenario.launch(
            new Intent()
                .setClassName(context, "androidx.fragment.app.testing.EmptyFragmentActivity")
        );
        scenario.onActivity(activity -> {
            page = new View(activity);
            activity.setContentView(page, new FrameLayout.LayoutParams(-1, -1));
            lock = new AppLock(activity, page);
            activity.getLifecycle().addObserver(lock);
        });
    }

    private AtomicReference<Boolean> change(boolean enabled) {
        AtomicReference<Boolean> answer = new AtomicReference<>();
        scenario.onActivity(activity -> lock.setEnabled(enabled, answer::set));
        return answer;
    }

    private void assertLocked() {
        eventually(() -> lock.locked());
        assertEquals(View.INVISIBLE, page.getVisibility());
    }

    private void assertOpen() {
        assertFalse(lock.locked());
        assertEquals(View.VISIBLE, page.getVisibility());
    }

    private void enterPin() throws IOException {
        waitForPrompt();
        eventually(() -> {
            AccessibilityNodeInfo root = device.getRootInActiveWindow();
            AccessibilityNodeInfo field = root == null ? null : root.findFocus(AccessibilityNodeInfo.FOCUS_INPUT);
            return field != null && field.isEditable();
        });
        shell("input text " + PIN);
        shell("input keyevent ENTER");
    }

    private void cancel() throws IOException {
        waitForPrompt();
        shell("input keyevent BACK");
        // The first press may only close the keyboard.
        SystemClock.sleep(2_000);
        if (promptShows()) shell("input keyevent BACK");
        eventually(() -> !promptShows());
    }

    private void waitForPrompt() {
        eventually(this::promptShows);
        SystemClock.sleep(1_500);
    }

    /** The system draws the prompt, so it is another app's window. */
    private boolean promptShows() {
        AccessibilityNodeInfo root = device.getRootInActiveWindow();
        return root != null && !context.getPackageName().contentEquals(root.getPackageName());
    }

    private void press(String text) {
        AtomicReference<AccessibilityNodeInfo> button = new AtomicReference<>();
        eventually(() -> {
            AccessibilityNodeInfo root = device.getRootInActiveWindow();
            if (root == null) return false;
            for (AccessibilityNodeInfo node : root.findAccessibilityNodeInfosByText(text))
                if (node.isClickable()) button.set(node);
            return button.get() != null;
        });
        button.get().performAction(AccessibilityNodeInfo.ACTION_CLICK);
    }

    private static void eventually(BooleanSupplier check) {
        long end = SystemClock.elapsedRealtime() + 60_000;
        while (!check.getAsBoolean()) {
            assertTrue("Waited a minute", SystemClock.elapsedRealtime() < end);
            SystemClock.sleep(250);
        }
    }

    private void shell(String command) throws IOException {
        try (var output = new ParcelFileDescriptor.AutoCloseInputStream(device.executeShellCommand(command))) {
            output.readAllBytes();
        }
    }
}
