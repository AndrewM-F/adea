package dev.adea.octy;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/** What the web client may say about the app's lock (`lib/native/app-lock.ts`). */
@CapacitorPlugin(name = "AppLock")
public class AppLockPlugin extends Plugin {

    private static JSObject state(boolean available, boolean enabled) {
        return new JSObject().put("available", available).put("enabled", enabled);
    }

    @PluginMethod
    public void getState(PluginCall call) {
        call.resolve(state(AppLock.available(getContext()), AppLock.enabled(getContext())));
    }

    @PluginMethod
    public void setEnabled(PluginCall call) {
        Boolean enabled = call.getBoolean("enabled");
        if (enabled == null) {
            call.reject("enabled is required");
            return;
        }
        if (!AppLock.available(getContext())) {
            call.reject("This phone has no screen lock");
            return;
        }
        getActivity().runOnUiThread(() ->
            ((MainActivity) getActivity()).lock.setEnabled(enabled, now -> call.resolve(state(true, now)))
        );
    }
}
