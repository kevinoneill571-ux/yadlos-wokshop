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
private func insert(_ clip: Clip, source: AVAssetTrack, destination: AVMutableCompositionTrack, limit: CMTime, preserveOffset: Bool = false) async throws -> CMTime {
    let available = try await source.load(.timeRange)
    guard available.duration.isNumeric, available.duration > .zero else { throw Failure("A selected track has no playable media.") }
    let requested = CMTimeMinimum(clip.duration,limit)
    guard requested > .zero else { throw Failure("A selected clip is empty.") }
    if !clip.loop {
        let start = CMTimeMaximum(available.start,clip.start)
        let end = CMTimeMinimum(CMTimeRangeGetEnd(available),clip.start + requested)
        guard end > start else { throw Failure("The selected range falls outside the original file.") }
        let length = end - start
        try destination.insertTimeRange(CMTimeRange(start:start,duration:length),of:source,at:preserveOffset ? start - clip.start : .zero)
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
    let type: AVFileType = output.pathExtension.lowercased() == "mov" ? .mov : .mp4
    try await writeVideo(result, output: output, duration: duration, type: type)
}

private func cutVideo(_ clip: Clip, output: URL) async throws {
    let source = media(clip.url.path)
    let composition = AVMutableComposition()
    guard let picture = try await source.loadTracks(withMediaType: .video).first,
          let track = composition.addMutableTrack(withMediaType: .video, preferredTrackID: kCMPersistentTrackID_Invalid) else {
        throw Failure("The selected file has no readable video track.")
    }
    let duration = try await insert(clip, source: picture, destination: track, limit: clip.duration)
    track.preferredTransform = try await picture.load(.preferredTransform)
    if let sound = try await source.loadTracks(withMediaType: .audio).first {
        let range = try await sound.load(.timeRange)
        if clip.loop || (range.start < clip.start + duration && CMTimeRangeGetEnd(range) > clip.start) {
            guard let audio = composition.addMutableTrack(withMediaType: .audio, preferredTrackID: kCMPersistentTrackID_Invalid) else {
                throw Failure("Could not include the video's audio.")
            }
            try await insert(clip, source: sound, destination: audio, limit: duration, preserveOffset: true)
        }
    }
    try await writeVideo(composition, output: output, duration: duration, type: .mp4)
}

private func writeVideo(_ asset: AVAsset, output: URL, duration: CMTime, type: AVFileType) async throws {
    guard let exporter = AVAssetExportSession(asset: asset, presetName: AVAssetExportPresetHighestQuality),
          exporter.supportedFileTypes.contains(type) else {
        throw Failure("The selected video could not be encoded in this format.")
    }
    try await write(exporter, output: output, duration: duration, fileType: type)
}

private func cutAudio(_ clip: Clip, output: URL) async throws {
    let source = media(clip.url.path)
    guard let sound = try await source.loadTracks(withMediaType: .audio).first else {
        throw Failure("The selected file has no audio track.")
    }
    let composition = AVMutableComposition()
    guard let track = composition.addMutableTrack(withMediaType: .audio, preferredTrackID: kCMPersistentTrackID_Invalid) else {
        throw Failure("Could not create the audio clip.")
    }
    let duration = try await insert(clip, source: sound, destination: track, limit: clip.duration)
    guard let exporter = AVAssetExportSession(asset: composition, presetName: AVAssetExportPresetAppleM4A),
          exporter.supportedFileTypes.contains(.m4a) else {
        throw Failure("The selection could not be encoded as M4A.")
    }
    try await write(exporter, output: output, duration: duration, fileType: .m4a)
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

private func write(_ exporter: AVAssetExportSession, output: URL, duration: CMTime, fileType: AVFileType = .mp4) async throws {
    exporter.shouldOptimizeForNetworkUse = true
    exporter.timeRange = CMTimeRange(start:.zero,duration:duration)
    if #available(macOS 15.0, *) {
        try await exporter.export(to:output,as:fileType)
    } else {
        exporter.outputURL = output
        exporter.outputFileType = fileType
        await withCheckedContinuation { continuation in
            exporter.exportAsynchronously { continuation.resume() }
        }
        guard exporter.status == .completed else {
            throw exporter.error ?? Failure("The file export did not complete.")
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
            case ("cut-audio",6):
                try await cutAudio(
                    Clip(path:args[1], start:args[2], end:args[3], loop:args[4]),
                    output:URL(fileURLWithPath:args[5]))
            case ("cut-video",6):
                try await cutVideo(
                    Clip(path:args[1], start:args[2], end:args[3], loop:args[4]),
                    output:URL(fileURLWithPath:args[5]))
            case ("merge",10):
                try await merge(
                    Clip(path:args[1], start:args[2], end:args[3], loop:args[4]),
                    Clip(path:args[5], start:args[6], end:args[7], loop:args[8]),
                    output:URL(fileURLWithPath:args[9]))
            default: throw Failure("Unknown media operation.")
            }
        } catch {
            FileHandle.standardError.write(Data((error.localizedDescription + "\n").utf8))
            exit(1)
        }
    }
}
