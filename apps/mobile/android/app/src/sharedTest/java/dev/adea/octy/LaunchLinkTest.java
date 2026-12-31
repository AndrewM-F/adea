package dev.adea.octy;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertSame;

import android.content.Intent;
import android.net.Uri;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import org.junit.Test;
import org.junit.runner.RunWith;

/** A link opens its page once, not again each time Android starts the app with the same intent. */
@RunWith(AndroidJUnit4.class)
public class LaunchLinkTest {

    private static final Uri LINK = Uri.parse("https://octy.ink/agents");

    private static Intent opened() {
        return new Intent(Intent.ACTION_VIEW, LINK).putExtra("kept", true);
    }

    @Test
    public void aNewLaunchFollowsItsLink() {
        Intent launch = opened();
        assertSame(launch, MainActivity.launchIntent(launch, false));
        assertEquals(LINK, launch.getData());
    }

    @Test
    public void aRestartAfterATextSizeChangeDoesNot() {
        Intent launch = MainActivity.launchIntent(opened(), true);
        assertNull(launch.getData());
        assertEquals(Intent.ACTION_VIEW, launch.getAction());
        assertEquals(true, launch.getBooleanExtra("kept", false));
    }

    @Test
    public void aStartFromTheRecentAppsDoesNot() {
        Intent launch = opened().addFlags(Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY);
        assertNull(MainActivity.launchIntent(launch, false).getData());
        // The intent Android keeps is left as it is.
        assertEquals(LINK, launch.getData());
    }

    @Test
    public void aRestartWithoutALinkKeepsItsIntent() {
        Intent launch = new Intent(Intent.ACTION_MAIN);
        assertSame(launch, MainActivity.launchIntent(launch, true));
    }
}
