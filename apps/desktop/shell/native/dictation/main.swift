// adea-dictate: the macOS dictation helper the desktop shell runs (shell/src/dictation.ts).
// It listens on the default microphone and recognizes speech on this device only: a language with no
// on-device model is an error, never a fallback to Apple's servers. Output is one JSON object per line
// on stdout; see the shell module for the protocol. Build: apps/desktop/scripts/dictation-helper.mjs.
//
//   adea-dictate --permission            print the combined microphone + speech permission
//   adea-dictate --request-permission    ask for what is not yet answered, then print it
//   adea-dictate --listen [--locale xx]  listen until the person stops talking, print what they said
import AVFoundation
import Foundation
import Speech

func emit(_ object: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: object),
        let line = String(data: data, encoding: .utf8)
    else { return }
    print(line)
    fflush(stdout)
}

/// granted when both are allowed, denied when either was refused or restricted, otherwise prompt.
func permissionState() -> String {
    let speech = SFSpeechRecognizer.authorizationStatus()
    let microphone = AVCaptureDevice.authorizationStatus(for: .audio)
    if speech == .denied || speech == .restricted || microphone == .denied || microphone == .restricted {
        return "denied"
    }
    if speech == .authorized && microphone == .authorized { return "granted" }
    return "prompt"
}

func requestPermissions() {
    if SFSpeechRecognizer.authorizationStatus() == .notDetermined {
        let wait = DispatchSemaphore(value: 0)
        SFSpeechRecognizer.requestAuthorization { _ in wait.signal() }
        wait.wait()
    }
    if AVCaptureDevice.authorizationStatus(for: .audio) == .notDetermined {
        let wait = DispatchSemaphore(value: 0)
        AVCaptureDevice.requestAccess(for: .audio) { _ in wait.signal() }
        wait.wait()
    }
}

final class Listener {
    private let engine = AVAudioEngine()
    private let request = SFSpeechAudioBufferRecognitionRequest()
    private var task: SFSpeechRecognitionTask?
    private var text = ""
    private var lastChange = Date()
    private let started = Date()
    private var finished = false
    private var ending = false

    func run(locale: String?) {
        let recognizer = locale.map { SFSpeechRecognizer(locale: Locale(identifier: $0)) } ?? SFSpeechRecognizer()
        guard let recognizer = recognizer else { return fail("language_unsupported") }
        guard recognizer.isAvailable else { return fail("unavailable") }
        guard recognizer.supportsOnDeviceRecognition else { return fail("language_unsupported") }
        request.requiresOnDeviceRecognition = true
        request.shouldReportPartialResults = true
        if #available(macOS 13.0, *) { request.addsPunctuation = true }

        let input = engine.inputNode
        let format = input.outputFormat(forBus: 0)
        input.installTap(onBus: 0, bufferSize: 1024, format: format) { [request] buffer, _ in
            request.append(buffer)
        }
        engine.prepare()
        do { try engine.start() } catch { return fail("failed") }
        emit(["event": "listening"])

        task = recognizer.recognitionTask(with: request) { [weak self] result, error in
            DispatchQueue.main.async { self?.handle(result: result, error: error) }
        }
        // Endpointing: stop a moment after the last new words; give up if nothing was said.
        Timer.scheduledTimer(withTimeInterval: 0.25, repeats: true) { [weak self] timer in
            guard let self = self else { return timer.invalidate() }
            let now = Date()
            if !self.text.isEmpty && now.timeIntervalSince(self.lastChange) > 1.6 { self.endAudio() }
            if self.text.isEmpty && now.timeIntervalSince(self.started) > 8 { self.finish(text: "", noSpeech: true) }
            if now.timeIntervalSince(self.started) > 60 { self.endAudio() }
        }
    }

    private func handle(result: SFSpeechRecognitionResult?, error: Error?) {
        if let result = result {
            let next = result.bestTranscription.formattedString
            if next != text {
                text = next
                lastChange = Date()
            }
            if result.isFinal { return finish(text: text, noSpeech: false) }
        }
        if error != nil { finish(text: text, noSpeech: text.isEmpty) }
    }

    private func endAudio() {
        if ending { return }
        ending = true
        engine.stop()
        engine.inputNode.removeTap(onBus: 0)
        request.endAudio()
        // The recognizer normally answers with its final result; do not wait on it forever.
        DispatchQueue.main.asyncAfter(deadline: .now() + 3) { [weak self] in
            guard let self = self else { return }
            self.finish(text: self.text, noSpeech: self.text.isEmpty)
        }
    }

    private func finish(text: String, noSpeech: Bool) {
        if finished { return }
        finished = true
        task?.cancel()
        if engine.isRunning {
            engine.stop()
            engine.inputNode.removeTap(onBus: 0)
        }
        if noSpeech { emit(["event": "error", "code": "no_speech"]) } else { emit(["event": "final", "text": text]) }
        exit(0)
    }

    private func fail(_ code: String) {
        emit(["event": "error", "code": code])
        exit(0)
    }
}

let arguments = Array(CommandLine.arguments.dropFirst())
if arguments.contains("--request-permission") {
    requestPermissions()
    emit(["event": "permission", "state": permissionState()])
    exit(0)
} else if arguments.contains("--permission") {
    emit(["event": "permission", "state": permissionState()])
    exit(0)
} else if arguments.contains("--listen") {
    var locale: String?
    if let index = arguments.firstIndex(of: "--locale"), index + 1 < arguments.count {
        locale = arguments[index + 1]
    }
    switch permissionState() {
    case "granted": break
    case "prompt":
        requestPermissions()
        if permissionState() != "granted" {
            emit(["event": "error", "code": "denied"])
            exit(0)
        }
    default:
        emit(["event": "error", "code": "denied"])
        exit(0)
    }
    let listener = Listener()
    listener.run(locale: locale)
    RunLoop.main.run()
} else {
    FileHandle.standardError.write(Data("usage: adea-dictate --permission | --request-permission | --listen [--locale xx]\n".utf8))
    exit(2)
}
