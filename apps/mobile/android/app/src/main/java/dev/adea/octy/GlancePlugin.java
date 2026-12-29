package dev.adea.octy;

import android.content.Context;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/** What the web client may say about the widget and the notification (`lib/native/glance.ts`). */
@CapacitorPlugin(name = "Glance")
public class GlancePlugin extends Plugin {

    private Context app() {
        return getContext().getApplicationContext();
    }

    @PluginMethod
    public void refresh(PluginCall call) {
        Context app = app();
        Glance.activate(app);
        // The bridge runs every plugin on one thread, which a slow server must not hold.
        new Thread(() -> Glance.refresh(app)).start();
        call.resolve();
    }

    @PluginMethod
    public void clear(PluginCall call) {
        Glance.clear(app());
        call.resolve();
    }

    @PluginMethod
    public void setProgress(PluginCall call) {
        Boolean enabled = call.getBoolean("enabled");
        if (enabled == null) {
            call.reject("enabled is required");
            return;
        }
        Glance.setProgress(app(), enabled);
        call.resolve();
    }
}
