import Capacitor

/// What the web client may say about the widget and the Live Activity (`lib/native/glance.ts`).
@objc(GlancePlugin)
public class GlancePlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "GlancePlugin"
    public let jsName = "Glance"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "refresh", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "clear", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setProgress", returnType: CAPPluginReturnPromise)
    ]

    @objc func refresh(_ call: CAPPluginCall) {
        Task { @MainActor in
            Glance.activate()
            await Glance.refresh()
        }
        call.resolve()
    }

    @objc func clear(_ call: CAPPluginCall) {
        Task { @MainActor in
            await Glance.clear()
            call.resolve()
        }
    }

    @objc func setProgress(_ call: CAPPluginCall) {
        guard let enabled = call.getBool("enabled") else {
            call.reject("enabled is required")
            return
        }
        Task { @MainActor in
            await Glance.setProgress(enabled)
            call.resolve()
        }
    }
}
