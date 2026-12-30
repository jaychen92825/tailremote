import AVFoundation
import CoreAudio
import Foundation

// Remote microphone: the viewer sends its microphone as 10 ms blocks of
// 24 kHz mono 16-bit audio over the data channel ([0x40, seq lo, seq hi,
// samples], [0x41] to stop). TailRemote plays them into the hidden feed device
// of its own Core Audio plug-in, TailRemote Microphone (macos/MicDriver,
// installed by PlatformMicDriver), whose visible input device then carries the
// sound, so any app on the Mac can choose "TailRemote Microphone" as its
// microphone.
//
// The playback starts with the first block and stops on the stop block or
// after 3 seconds without blocks. A small buffer here (40 ms before starting,
// at most 300 ms) and one in the plug-in keep the delay low.
@MainActor
final class PlatformRemoteMic {
    static let frameType: UInt8 = 0x40
    static let stopType: UInt8 = 0x41
    static let sampleRate: Double = 24_000
    static let shared = PlatformRemoteMic()

    private var engine: AVAudioEngine?
    private var idleTimer: Timer?
    private var lastFrame = Date.distantPast
    private var lastStartAttempt = Date.distantPast
    private let buffer = SampleRing(capacity: Int(sampleRate * 0.3))

    /// Whether the plug-in's devices are there (installed and loaded).
    static var deviceReady: Bool { feedDevice() != nil }

    /// A mic block or the word to stop: only from the device that operates the Mac.
    static func isMessage(_ data: Data) -> Bool { data.first == frameType || (data.first == stopType && data.count == 1) }

    /// Handles a data channel message; returns false when it isn't a mic block.
    func handle(_ data: Data) -> Bool {
        guard let first = data.first else { return false }
        if first == Self.stopType, data.count == 1 {
            stop()
            return true
        }
        guard first == Self.frameType, data.count > 3, (data.count - 3) % 2 == 0 else { return false }
        lastFrame = Date()
        let samples = data.dropFirst(3).withUnsafeBytes { raw -> [Float] in
            let count = raw.count / 2
            var out = [Float](repeating: 0, count: count)
            for i in 0..<count {
                let lo = UInt16(raw[i * 2]), hi = UInt16(raw[i * 2 + 1])
                out[i] = Float(Int16(bitPattern: lo | hi << 8)) / 32768
            }
            return out
        }
        buffer.write(samples)
        // The engine stops when the sound service restarts (for example after
        // the plug-in was installed); start it again, at most every 2 seconds.
        if let engine, !engine.isRunning {
            engine.stop()
            self.engine = nil
        }
        if engine == nil, Date().timeIntervalSince(lastStartAttempt) > 2 {
            lastStartAttempt = Date()
            start()
        }
        return true
    }

    func stop() {
        lastStartAttempt = .distantPast
        idleTimer?.invalidate()
        idleTimer = nil
        engine?.stop()
        engine = nil
        buffer.reset()
        Self.restoreDefaultInput()
    }

    // MARK: Default input

    // While the remote microphone is on, TailRemote Microphone is the Mac's
    // default input, so apps that follow the system choice use it without
    // anyone picking it; the input that was the default before is put back
    // when it stops (the viewer turns it off, the session ends, 3 seconds
    // without sound, TailRemote quits). The old device's UID is kept in the
    // user defaults until then, so a crash is put right on the next launch.
    // Apps that picked a microphone themselves keep their own choice.
    private static let autoDefaultKey = "remoteMicAutoDefault"
    private static let previousDefaultKey = "remoteMicPreviousDefaultInput"
    static let inputUID = "TailRemoteMic_Input"

    /// Settings switch, on unless turned off.
    static var autoDefault: Bool {
        get { UserDefaults.standard.object(forKey: autoDefaultKey) as? Bool ?? true }
        set { UserDefaults.standard.set(newValue, forKey: autoDefaultKey) }
    }

    private func claimDefaultInput() {
        guard Self.autoDefault, let mic = Self.device(uid: Self.inputUID) else { return }
        guard let current = Self.defaultInput(), current != mic else { return }
        if UserDefaults.standard.string(forKey: Self.previousDefaultKey) == nil,
           let uid = Self.uid(of: current) {
            UserDefaults.standard.set(uid, forKey: Self.previousDefaultKey)
        }
        Self.setDefaultInput(mic)
    }

    /// Puts the input that was the default before back, if TailRemote
    /// Microphone is still the default (the user may have chosen another).
    static func restoreDefaultInput() {
        guard let saved = UserDefaults.standard.string(forKey: previousDefaultKey) else { return }
        if let mic = device(uid: inputUID), defaultInput() == mic {
            // The old one may be gone by now (AirPods that went to the phone):
            // then a real microphone, never the silent one. With none at all
            // the record stays, for the next stop or launch.
            guard let next = device(uid: saved) ?? realInput() else { return }
            setDefaultInput(next)
        }
        UserDefaults.standard.removeObject(forKey: previousDefaultKey)
    }

    /// A microphone of this Mac: the built-in one, or else any that isn't
    /// made by software.
    private static func realInput() -> AudioDeviceID? {
        var address = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyDevices,
                                                 mScope: kAudioObjectPropertyScopeGlobal,
                                                 mElement: kAudioObjectPropertyElementMain)
        let system = AudioObjectID(kAudioObjectSystemObject)
        var size: UInt32 = 0
        guard AudioObjectGetPropertyDataSize(system, &address, 0, nil, &size) == noErr, size > 0 else { return nil }
        var devices = [AudioDeviceID](repeating: 0, count: Int(size) / MemoryLayout<AudioDeviceID>.size)
        guard AudioObjectGetPropertyData(system, &address, 0, nil, &size, &devices) == noErr else { return nil }
        let inputs = devices.compactMap { device -> (id: AudioDeviceID, transport: UInt32)? in
            var streams = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyStreams,
                                                     mScope: kAudioObjectPropertyScopeInput,
                                                     mElement: kAudioObjectPropertyElementMain)
            var bytes: UInt32 = 0
            guard AudioObjectGetPropertyDataSize(device, &streams, 0, nil, &bytes) == noErr, bytes > 0 else { return nil }
            var kind = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyTransportType,
                                                  mScope: kAudioObjectPropertyScopeGlobal,
                                                  mElement: kAudioObjectPropertyElementMain)
            var transport: UInt32 = 0
            var length = UInt32(MemoryLayout<UInt32>.size)
            guard AudioObjectGetPropertyData(device, &kind, 0, nil, &length, &transport) == noErr,
                  ![kAudioDeviceTransportTypeVirtual, kAudioDeviceTransportTypeAggregate,
                    kAudioDeviceTransportTypeAutoAggregate, kAudioDeviceTransportTypeUnknown].contains(transport)
            else { return nil }
            return (device, transport)
        }
        return (inputs.first { $0.transport == kAudioDeviceTransportTypeBuiltIn } ?? inputs.first)?.id
    }

    private static func defaultInput() -> AudioDeviceID? {
        var address = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyDefaultInputDevice,
                                                 mScope: kAudioObjectPropertyScopeGlobal,
                                                 mElement: kAudioObjectPropertyElementMain)
        var device = AudioDeviceID(kAudioObjectUnknown)
        var size = UInt32(MemoryLayout<AudioDeviceID>.size)
        guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &address, 0, nil, &size, &device) == noErr,
              device != kAudioObjectUnknown else { return nil }
        return device
    }

    private static func setDefaultInput(_ device: AudioDeviceID) {
        var address = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyDefaultInputDevice,
                                                 mScope: kAudioObjectPropertyScopeGlobal,
                                                 mElement: kAudioObjectPropertyElementMain)
        var id = device
        AudioObjectSetPropertyData(AudioObjectID(kAudioObjectSystemObject), &address, 0, nil,
                                   UInt32(MemoryLayout<AudioDeviceID>.size), &id)
    }

    private static func uid(of device: AudioDeviceID) -> String? {
        var address = AudioObjectPropertyAddress(mSelector: kAudioDevicePropertyDeviceUID,
                                                 mScope: kAudioObjectPropertyScopeGlobal,
                                                 mElement: kAudioObjectPropertyElementMain)
        var uid: Unmanaged<CFString>?
        var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
        guard AudioObjectGetPropertyData(device, &address, 0, nil, &size, &uid) == noErr, let uid else { return nil }
        return uid.takeRetainedValue() as String
    }

    private func start() {
        guard let device = Self.feedDevice() else { return }
        let engine = AVAudioEngine()
        guard let unit = engine.outputNode.audioUnit else { return }
        var id = device
        let status = AudioUnitSetProperty(unit, kAudioOutputUnitProperty_CurrentDevice, kAudioUnitScope_Global, 0,
                                          &id, UInt32(MemoryLayout<AudioDeviceID>.size))
        guard status == noErr,
              let format = AVAudioFormat(standardFormatWithSampleRate: Self.sampleRate, channels: 1) else { return }
        // Re-link the mixer so it takes the feed device's format.
        engine.connect(engine.mainMixerNode, to: engine.outputNode, format: nil)
        let source = Self.makeSource(format: format, ring: buffer)
        engine.attach(source)
        engine.connect(source, to: engine.mainMixerNode, format: format)
        do {
            try engine.start()
        } catch {
            return
        }
        self.engine = engine
        claimDefaultInput()
        idleTimer = Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { [weak self] _ in
            Task { @MainActor in
                guard let self else { return }
                if Date().timeIntervalSince(self.lastFrame) > 3 { self.stop() }
            }
        }
    }

    /// Built outside the main actor: the render block runs on the audio thread.
    nonisolated private static func makeSource(format: AVAudioFormat, ring: SampleRing) -> AVAudioSourceNode {
        AVAudioSourceNode(format: format) { _, _, frameCount, audioBufferList -> OSStatus in
            let list = UnsafeMutableAudioBufferListPointer(audioBufferList)
            guard let data = list.first?.mData?.assumingMemoryBound(to: Float.self) else { return noErr }
            ring.read(into: data, count: Int(frameCount))
            // Same samples on every other channel the engine asks for.
            for channel in list.dropFirst() {
                channel.mData?.copyMemory(from: data, byteCount: Int(frameCount) * MemoryLayout<Float>.size)
            }
            return noErr
        }
    }

    // MARK: Devices

    static let feedUID = "TailRemoteMic_Feed"

    /// The plug-in's hidden feed device, found by its UID (hidden devices are
    /// left out of the device list).
    private static func feedDevice() -> AudioDeviceID? { device(uid: feedUID) }

    /// A device by its UID, hidden ones included.
    private static func device(uid deviceUID: String) -> AudioDeviceID? {
        var address = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyTranslateUIDToDevice,
                                                 mScope: kAudioObjectPropertyScopeGlobal,
                                                 mElement: kAudioObjectPropertyElementMain)
        var uid = deviceUID as CFString
        var device = AudioDeviceID(kAudioObjectUnknown)
        var size = UInt32(MemoryLayout<AudioDeviceID>.size)
        let status = withUnsafeMutablePointer(to: &uid) { uidPtr in
            AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &address,
                                       UInt32(MemoryLayout<CFString>.size), uidPtr, &size, &device)
        }
        guard status == noErr, device != kAudioObjectUnknown else { return nil }
        return device
    }
}

/// A small sample buffer shared with the audio thread. Holds back playback
/// until 40 ms are there, plays silence when it runs dry, and drops the oldest
/// samples beyond its capacity, so the delay stays small.
final class SampleRing: @unchecked Sendable {
    private var samples: [Float]
    private var readIndex = 0
    private var count = 0
    private var primed = false
    private let prime: Int
    private let lock = NSLock()

    init(capacity: Int, prime: Int = 960) {
        samples = [Float](repeating: 0, count: max(capacity, prime * 2))
        self.prime = prime
    }

    func write(_ input: [Float]) {
        lock.lock(); defer { lock.unlock() }
        for value in input {
            if count == samples.count {
                readIndex = (readIndex + 1) % samples.count
                count -= 1
            }
            samples[(readIndex + count) % samples.count] = value
            count += 1
        }
        if count >= prime { primed = true }
    }

    func read(into out: UnsafeMutablePointer<Float>, count wanted: Int) {
        lock.lock(); defer { lock.unlock() }
        for i in 0..<wanted {
            if primed && count > 0 {
                out[i] = samples[readIndex]
                readIndex = (readIndex + 1) % samples.count
                count -= 1
            } else {
                out[i] = 0
            }
        }
        if count == 0 { primed = false }
    }

    func reset() {
        lock.lock(); defer { lock.unlock() }
        readIndex = 0
        count = 0
        primed = false
    }

    var available: Int {
        lock.lock(); defer { lock.unlock() }
        return count
    }
}
