import AVFoundation
import Foundation

private struct Failure: LocalizedError {
    let errorDescription: String?
    init(_ message: String) { errorDescription = message }
}

private struct Clip {
    let url: URL
    let start: CMTime
    let duration: CMTime
    let loop: Bool

    init(path: String, start: String, end: String, loop: String) throws {
        guard let lower = Double(start), let upper = Double(end),
              lower.isFinite, upper.isFinite, lower >= 0, upper > lower,
              upper < 1_000_000_000, loop == "0" || loop == "1" else {
            throw Failure("Invalid clip start or end.")
        }
        self.url = URL(fileURLWithPath: path)
        self.start = CMTime(seconds: lower, preferredTimescale: 60000)
        self.duration = CMTime(seconds: upper - lower, preferredTimescale: 60000)
        self.loop = loop == "1"
    }
}

private func media(_ path: String) -> AVURLAsset {
    AVURLAsset(url: URL(fileURLWithPath: path), options: [AVURLAssetPreferPreciseDurationAndTimingKey: true])
}

private func fourCC(_ number: FourCharCode) -> String {
    let bytes = [number >> 24, number >> 16, number >> 8, number].map { UInt8(truncatingIfNeeded: $0) }
    return String(bytes: bytes, encoding: .ascii) ?? ""
}

private func probe(_ path: String) async throws {
    let asset = AVURLAsset(url:URL(fileURLWithPath:path))
    let video = try await asset.loadTracks(withMediaType: .video).first
    let audio = try await asset.loadTracks(withMediaType: .audio).first
    guard let principal = video ?? audio else { throw Failure("This file has no readable audio or video track.") }
    let timeline = try await asset.load(.duration)
    let duration = try await principal.load(.timeRange).duration.seconds
    guard duration.isFinite, duration > 0 else { throw Failure("The recording has no playable duration.") }
    var info: [String: Any] = ["type": video == nil ? "audio" : "video", "duration": duration]
    if timeline.seconds.isFinite { info["fileDuration"] = timeline.seconds }
    for (key, track) in [("videoCodec", video), ("audioCodec", audio)] {
        if let track, let format = try await track.load(.formatDescriptions).first {
            info[key] = fourCC(CMFormatDescriptionGetMediaSubType(format))
        }
    }
    print(String(decoding: try JSONSerialization.data(withJSONObject: info), as: UTF8.self))
}

@discardableResult
private func insert(_ clip: Clip, source: AVAssetTrack, destination: AVMutableCompositionTrack, limit: CMTime) async throws -> CMTime {
    let available = try await source.load(.timeRange)
    guard available.duration.isNumeric, available.duration > .zero else { throw Failure("A selected track has no playable media.") }
    let requested = CMTimeMinimum(clip.duration,limit)
    guard requested > .zero else { throw Failure("A selected clip is empty.") }
    if !clip.loop {
        let start = CMTimeMaximum(available.start,clip.start)
        let end = CMTimeMinimum(CMTimeRangeGetEnd(available),clip.start + requested)
        guard end > start else { throw Failure("The selected range falls outside the original file.") }
        let length = end - start
        try destination.insertTimeRange(CMTimeRange(start:start,duration:length),of:source,at:.zero)
        return length
    }

    let offset = CMTime(seconds: clip.start.seconds.truncatingRemainder(dividingBy:available.duration.seconds),preferredTimescale:60000)
    var start = available.start + offset
    var cursor = CMTime.zero
    while cursor < requested {
        let length = CMTimeMinimum(requested - cursor,CMTimeRangeGetEnd(available) - start)
        guard length > .zero else { throw Failure("Sample media is too short to loop.") }
        try destination.insertTimeRange(CMTimeRange(start:start,duration:length),of:source,at:cursor)
        cursor = cursor + length
        start = available.start
    }
    return cursor
}

private func merge(_ video: Clip, _ audio: Clip, output: URL) async throws {
    let videoAsset = media(video.url.path)
    let audioAsset = media(audio.url.path)
    guard let picture = try await videoAsset.loadTracks(withMediaType:.video).first else { throw Failure("The selected video file has no video track.") }
    guard let sound = try await audioAsset.loadTracks(withMediaType:.audio).first else { throw Failure("The selected audio file has no audio track.") }
    let result = AVMutableComposition()
    guard let newVideo = result.addMutableTrack(withMediaType:.video,preferredTrackID:kCMPersistentTrackID_Invalid),
          let newAudio = result.addMutableTrack(withMediaType:.audio,preferredTrackID:kCMPersistentTrackID_Invalid) else {
        throw Failure("Could not create the export tracks.")
    }
    let duration = try await insert(video,source:picture,destination:newVideo,limit:video.duration)
    newVideo.preferredTransform = try await picture.load(.preferredTransform)
    try await insert(audio,source:sound,destination:newAudio,limit:duration)
    guard let exporter = AVAssetExportSession(asset:result,presetName:AVAssetExportPresetHighestQuality),
          exporter.supportedFileTypes.contains(.mp4) else { throw Failure("This pair could not be encoded as an MP4.") }
    try await write(exporter,output:output,duration:duration)
}

private func finalize(_ path: String, requested: String, output: URL) async throws {
    guard let length = Double(requested), length.isFinite, length > 0 else { throw Failure("Invalid capture duration.") }
    let recording = media(path)
    guard try await !recording.loadTracks(withMediaType:.video).isEmpty,
          try await !recording.loadTracks(withMediaType:.audio).isEmpty else {
        throw Failure("The recording did not contain both video and audio.")
    }
    let available = try await recording.load(.duration)
    let requested = CMTime(seconds:length,preferredTimescale:60000)
    let duration = CMTimeMinimum(available,requested)
    guard duration.isNumeric, duration > .zero,
          let exporter = AVAssetExportSession(asset:recording,presetName:AVAssetExportPresetPassthrough),
          exporter.supportedFileTypes.contains(.mp4) else {
        throw Failure("The preview recording could not be saved as MP4.")
    }
    try await write(exporter,output:output,duration:duration)
}

private func write(_ exporter: AVAssetExportSession, output: URL, duration: CMTime) async throws {
    exporter.shouldOptimizeForNetworkUse = true
    exporter.timeRange = CMTimeRange(start:.zero,duration:duration)
    if #available(macOS 15.0, *) {
        try await exporter.export(to:output,as:.mp4)
    } else {
        exporter.outputURL = output
        exporter.outputFileType = .mp4
        await withCheckedContinuation { continuation in
            exporter.exportAsynchronously { continuation.resume() }
        }
        guard exporter.status == .completed else {
            throw exporter.error ?? Failure("The MP4 export did not complete.")
        }
    }
}

@main
private struct Main {
    static func main() async {
        let args = Array(CommandLine.arguments.dropFirst())
        do {
            switch (args.first,args.count) {
            case ("probe",2):
                try await probe(args[1])
            case ("finalize",4):
                try await finalize(args[1],requested:args[2],output:URL(fileURLWithPath:args[3]))
            case ("merge",10):
                try await merge(
                    Clip(path:args[1], start:args[2], end:args[3], loop:args[4]),
                    Clip(path:args[5], start:args[6], end:args[7], loop:args[8]),
                    output:URL(fileURLWithPath:args[9]))
            default: throw Failure("Expected a probe or merge operation.")
            }
        } catch {
            FileHandle.standardError.write(Data((error.localizedDescription + "\n").utf8))
            exit(1)
        }
    }
}
