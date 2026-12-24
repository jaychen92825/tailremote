// TailRemote Microphone: a Core Audio server plug-in (HAL driver) built with
// libASPL (MIT, macos/ThirdParty/libASPL).
//
// It publishes two devices that share one sample buffer inside coreaudiod:
//  - "TailRemote Microphone" (input only, visible): apps pick it as their
//    microphone and read what TailRemote wrote.
//  - "TailRemote Microphone Feed" (output only, hidden): TailRemote finds it
//    by its UID and plays the viewer's microphone into it.
// The microphone may be the default input (TailRemote makes it so while the
// remote microphone is on, and puts the old one back); neither is ever a
// default output or system-sound device, so macOS never routes sound here.
// 48 kHz mono 32-bit float on both sides; no conversion inside.
//
// TailRemote installs the built bundle into /Library/Audio/Plug-Ins/HAL on
// request (one administrator password) and can remove it again.

#include <aspl/Driver.hpp>

#include <CoreAudio/AudioServerPlugIn.h>

#include <algorithm>
#include <atomic>
#include <cstring>
#include <memory>

namespace {

constexpr UInt32 kSampleRate = 48000;
constexpr UInt32 kRingFrames = 1 << 16;          // ~1.4 s, power of two
constexpr UInt32 kPrimeFrames = kSampleRate / 25;  // 40 ms before reading starts
constexpr UInt32 kMaxBuffered = kSampleRate / 4;   // beyond 250 ms, skip ahead
constexpr UInt32 kCacheFrames = 8192;

// One writer (the feed device's I/O thread) and one reader (the microphone
// device's I/O thread). The writer never waits; the reader skips ahead when
// it falls behind and plays silence when the buffer runs dry.
class SampleRing
{
public:
    void Write(const Float32* in, UInt32 count)
    {
        UInt64 w = write_.load(std::memory_order_relaxed);
        for (UInt32 i = 0; i < count; i++) {
            buffer_[(w + i) & (kRingFrames - 1)] = in[i];
        }
        write_.store(w + count, std::memory_order_release);
    }

    void Read(Float32* out, UInt32 count)
    {
        UInt64 w = write_.load(std::memory_order_acquire);
        UInt64 r = read_;
        if (w < r) {
            r = w;
        }
        UInt64 available = w - r;
        if (available > kMaxBuffered) {
            r = w - kPrimeFrames;
            available = kPrimeFrames;
        }
        if (!primed_ && available >= kPrimeFrames) {
            primed_ = true;
        }
        UInt32 copied = 0;
        if (primed_) {
            copied = UInt32(std::min<UInt64>(available, count));
            for (UInt32 i = 0; i < copied; i++) {
                out[i] = buffer_[(r + i) & (kRingFrames - 1)];
            }
            r += copied;
            if (copied < count) {
                primed_ = false;
            }
        }
        std::memset(out + copied, 0, (count - copied) * sizeof(Float32));
        read_ = r;
    }

private:
    Float32 buffer_[kRingFrames] = {};
    std::atomic<UInt64> write_ {0};
    UInt64 read_ = 0;
    bool primed_ = false;
};

SampleRing& Ring()
{
    static SampleRing ring;
    return ring;
}

// The microphone side. Several apps can read at once: each read for the same
// time span gets the same samples instead of taking turns at the buffer.
class MicHandler : public aspl::IORequestHandler
{
public:
    void OnReadClientInput(const std::shared_ptr<aspl::Client>& client,
        const std::shared_ptr<aspl::Stream>& stream,
        Float64 zeroTimestamp,
        Float64 timestamp,
        void* bytes,
        UInt32 bytesCount) override
    {
        auto* out = static_cast<Float32*>(bytes);
        UInt32 frames = bytesCount / sizeof(Float32);
        if (frames > kCacheFrames) {
            Ring().Read(out, frames);
            return;
        }
        if (!(timestamp == cachedTimestamp_ && frames == cachedFrames_)) {
            Ring().Read(cache_, frames);
            cachedTimestamp_ = timestamp;
            cachedFrames_ = frames;
        }
        std::memcpy(out, cache_, frames * sizeof(Float32));
    }

private:
    Float32 cache_[kCacheFrames] = {};
    Float64 cachedTimestamp_ = -1;
    UInt32 cachedFrames_ = 0;
};

// The feed side: whatever TailRemote plays goes into the buffer.
class FeedHandler : public aspl::IORequestHandler
{
public:
    void OnWriteMixedOutput(const std::shared_ptr<aspl::Stream>& stream,
        Float64 zeroTimestamp,
        Float64 timestamp,
        const void* bytes,
        UInt32 bytesCount) override
    {
        Ring().Write(static_cast<const Float32*>(bytes), bytesCount / sizeof(Float32));
    }
};

aspl::StreamParameters MonoFloat(aspl::Direction direction)
{
    aspl::StreamParameters params;
    params.Direction = direction;
    params.Format = {
        .mSampleRate = kSampleRate,
        .mFormatID = kAudioFormatLinearPCM,
        .mFormatFlags = kAudioFormatFlagIsFloat | kAudioFormatFlagsNativeEndian |
                        kAudioFormatFlagIsPacked,
        .mBytesPerPacket = sizeof(Float32),
        .mFramesPerPacket = 1,
        .mBytesPerFrame = sizeof(Float32),
        .mChannelsPerFrame = 1,
        .mBitsPerChannel = 32,
    };
    return params;
}

aspl::DeviceParameters DeviceParams(const char* name, const char* uid, bool canBeDefault)
{
    aspl::DeviceParameters params;
    params.Name = name;
    params.Manufacturer = "TailRemote";
    params.DeviceUID = uid;
    params.ModelUID = "TailRemoteMic";
    params.SampleRate = kSampleRate;
    params.ChannelCount = 1;
    params.CanBeDefault = canBeDefault;
    params.CanBeDefaultForSystemSounds = false;
    return params;
}

std::shared_ptr<aspl::Driver> CreateDriver()
{
    auto context = std::make_shared<aspl::Context>(
        std::make_shared<aspl::Tracer>(aspl::Tracer::Mode::Noop));

    auto mic = std::make_shared<aspl::Device>(
        context, DeviceParams("TailRemote Microphone", "TailRemoteMic_Input", true));
    mic->AddStreamWithControlsAsync(MonoFloat(aspl::Direction::Input));
    mic->SetIOHandler(std::make_shared<MicHandler>());

    auto feed = std::make_shared<aspl::Device>(
        context, DeviceParams("TailRemote Microphone Feed", "TailRemoteMic_Feed", false));
    feed->AddStreamAsync(MonoFloat(aspl::Direction::Output));
    feed->SetIOHandler(std::make_shared<FeedHandler>());
    feed->SetIsHidden(true);

    auto plugin = std::make_shared<aspl::Plugin>(context);
    plugin->AddDevice(mic);
    plugin->AddDevice(feed);

    return std::make_shared<aspl::Driver>(context, plugin);
}

} // namespace

extern "C" __attribute__((visibility("default"))) void* TailRemoteMicEntryPoint(CFAllocatorRef allocator, CFUUIDRef typeUUID)
{
    if (!CFEqual(typeUUID, kAudioServerPlugInTypeUUID)) {
        return nullptr;
    }
    static std::shared_ptr<aspl::Driver> driver = CreateDriver();
    return driver->GetReference();
}
