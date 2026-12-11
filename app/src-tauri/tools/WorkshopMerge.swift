import AVFoundation
import Foundation
import ImageIO
import UniformTypeIdentifiers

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
        self.duration = CMTime(seconds: upper, preferredTimescale: 60000) - self.start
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

private func readPeaks(asset: AVAsset, track: AVAssetTrack, range: CMTimeRange,
                       timelineStart: Double, binSeconds: Double, into peaks: inout [Float]) throws {
    guard range.duration > .zero else { return }
    let reader = try AVAssetReader(asset: asset)
    reader.timeRange = range
    let output = AVAssetReaderTrackOutput(track: track, outputSettings: [
        AVFormatIDKey: kAudioFormatLinearPCM,
        AVLinearPCMBitDepthKey: 16,
        AVLinearPCMIsFloatKey: false,
        AVLinearPCMIsBigEndianKey: false,
        AVLinearPCMIsNonInterleaved: false
    ])
    guard reader.canAdd(output) else { throw Failure("Could not read the clip’s audio.") }
    reader.add(output)
    guard reader.startReading() else { throw reader.error ?? Failure("Could not read the clip’s audio.") }
    var pcm: [Int16] = []
    while let sample = output.copyNextSampleBuffer() {
        guard let data = sample.dataBuffer, let format = sample.formatDescription,
              let stream = CMAudioFormatDescriptionGetStreamBasicDescription(format)?.pointee,
              stream.mSampleRate > 0, stream.mChannelsPerFrame > 0 else { continue }
        let bytes = CMBlockBufferGetDataLength(data)
        let count = bytes / MemoryLayout<Int16>.size
        guard count > 0, bytes.isMultiple(of: MemoryLayout<Int16>.size) else { continue }
        if pcm.count < count { pcm = [Int16](repeating: 0, count: count) }
        let copied = pcm.withUnsafeMutableBytes { buffer in
            CMBlockBufferCopyDataBytes(data, atOffset: 0, dataLength: bytes, destination: buffer.baseAddress!)
        }
        guard copied == noErr else { throw Failure("Could not read waveform samples.") }
        let sampleStart = sample.presentationTimeStamp.seconds
        guard sampleStart.isFinite else { continue }
        let channels = Int(stream.mChannelsPerFrame)
        for index in stride(from: 0, to: count - channels + 1, by: channels) {
            let seconds = sampleStart - timelineStart + Double(index / channels) / stream.mSampleRate
            guard seconds >= 0 else { continue }
            guard seconds < Double(peaks.count) * binSeconds else { break }
            let bin = Int(seconds / binSeconds)
            guard bin < peaks.count else { break }
            for channel in 0..<channels {
                let amplitude = Float(abs(Int(pcm[index + channel]))) / 32768
                peaks[bin] = max(peaks[bin], amplitude)
            }
        }
    }
    if reader.status == .failed { throw reader.error ?? Failure("Could not finish the waveform.") }
}

private func waveform(_ clip: Clip) async throws {
    let asset = media(clip.url.path)
    guard let track = try await asset.loadTracks(withMediaType: .audio).first else { throw Failure("This clip has no audio track.") }
    let available = try await track.load(.timeRange)
    let length = clip.duration.seconds
    let binCount = 120
    let binSeconds = length / Double(binCount)
    guard binSeconds > 0, available.duration > .zero else { throw Failure("This clip has no readable audio range.") }
    var peaks = [Float](repeating: 0, count: binCount)
    if clip.loop {
        let period = available.duration.seconds
        var loop = [Float](repeating: 0, count: 512)
        try readPeaks(asset:asset, track:track, range:available, timelineStart:available.start.seconds, binSeconds:period / Double(loop.count), into:&loop)
        let steps = min(loop.count,Int(ceil(binSeconds / period * Double(loop.count))) + 1)
        for bin in peaks.indices {
            let offset = (clip.start.seconds + Double(bin) * binSeconds).truncatingRemainder(dividingBy: period)
            let first = Int(offset / period * Double(loop.count))
            for step in 0..<steps { peaks[bin] = max(peaks[bin], loop[(first + step) % loop.count]) }
        }
    } else if length <= 120 {
        let range = CMTimeRangeGetIntersection(available, otherRange: CMTimeRange(start: clip.start, duration: clip.duration))
        try readPeaks(asset:asset, track:track, range:range, timelineStart:clip.start.seconds, binSeconds:binSeconds, into:&peaks)
    } else {
        // Bound decoding time for long recordings by sampling inside each displayed bin.
        let sampleLength = min(binSeconds, 0.25)
        var sample = [Float](repeating: 0, count: 1)
        for bin in peaks.indices {
            let start = clip.start.seconds + (Double(bin) + 0.5) * binSeconds - sampleLength / 2
            let requested = CMTimeRange(start: CMTime(seconds:start, preferredTimescale:60000), duration: CMTime(seconds:sampleLength, preferredTimescale:60000))
            let range = CMTimeRangeGetIntersection(available, otherRange: requested)
            sample[0] = 0
            try readPeaks(asset:asset, track:track, range:range, timelineStart:start, binSeconds:sampleLength, into:&sample)
            peaks[bin] = sample[0]
        }
    }
    print(String(decoding: try JSONEncoder().encode(["peaks":peaks]), as: UTF8.self))
}

private func filmstrip(_ clip: Clip) async throws {
    let asset = media(clip.url.path)
    guard let track = try await asset.loadTracks(withMediaType: .video).first else { throw Failure("This clip has no video track.") }
    let range = try await track.load(.timeRange)
    let count = 12
    let period = range.duration.seconds
    guard period.isFinite, period > 0 else { throw Failure("This clip has no readable video range.") }
    let generator = AVAssetImageGenerator(asset: asset)
    generator.appliesPreferredTrackTransform = true
    generator.maximumSize = CGSize(width: 176,height: 100)
    let tolerance = CMTime(seconds: min(0.1, clip.duration.seconds / Double(count * 2)), preferredTimescale: 60000)
    generator.requestedTimeToleranceBefore = tolerance
    generator.requestedTimeToleranceAfter = tolerance
    var frames: [String?] = []
    for index in 0..<count {
        let position = clip.start.seconds + (Double(index) + 0.5) * clip.duration.seconds / Double(count)
        let seconds = clip.loop ? range.start.seconds + position.truncatingRemainder(dividingBy: period) : position
        let requested = CMTime(seconds: seconds,preferredTimescale: 60000)
        do {
            let frame: CGImage
            if #available(macOS 13.0, *) {
                frame = try await generator.image(at: requested).image
            } else {
                frame = try generator.copyCGImage(at: requested, actualTime: nil)
            }
            let data = NSMutableData()
            guard let destination = CGImageDestinationCreateWithData(data, UTType.jpeg.identifier as CFString, 1, nil) else {
                frames.append(nil)
                continue
            }
            CGImageDestinationAddImage(destination, frame, [kCGImageDestinationLossyCompressionQuality: 0.72] as CFDictionary)
            frames.append(CGImageDestinationFinalize(destination) ? (data as Data).base64EncodedString() : nil)
        } catch {
            frames.append(nil)
        }
    }
    guard frames.contains(where: { $0 != nil }) else { throw Failure("Could not read thumbnails for this clip.") }
    print(String(decoding: try JSONEncoder().encode(["frames":frames]), as: UTF8.self))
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
        let outputStart = preserveOffset ? start - clip.start : .zero
        try destination.insertTimeRange(CMTimeRange(start:start,duration:length),of:source,at:outputStart)
        return outputStart + length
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
    // Each selected In point is time zero on its own output track.
    let videoDuration = try await insert(video,source:picture,destination:newVideo,limit:video.duration,preserveOffset:true)
    let audioDuration = try await insert(audio,source:sound,destination:newAudio,limit:audio.duration,preserveOffset:true)
    let duration = CMTimeMaximum(videoDuration,audioDuration)
    let transform = try await picture.load(.preferredTransform)
    var videoComposition: AVVideoComposition?
    if videoDuration < duration {
        videoComposition = try await composeBlackTail(in:result,source:picture,track:newVideo,transform:transform,videoEnd:videoDuration,end:duration)
    } else {
        newVideo.preferredTransform = transform
    }
    if audioDuration < duration {
        newAudio.insertEmptyTimeRange(CMTimeRange(start:audioDuration,end:duration))
    }
    let type: AVFileType = output.pathExtension.lowercased() == "mov" ? .mov : .mp4
    try await writeVideo(result, output: output, duration: duration, type: type, videoComposition: videoComposition)
}

private func composeBlackTail(in asset: AVMutableComposition, source: AVAssetTrack, track: AVMutableCompositionTrack, transform: CGAffineTransform,
                              videoEnd: CMTime, end: CMTime) async throws -> AVVideoComposition {
    let bounds = CGRect(origin: .zero, size: try await source.load(.naturalSize)).applying(transform)
    let layer = AVMutableVideoCompositionLayerInstruction(assetTrack: track)
    layer.setTransform(transform.concatenating(CGAffineTransform(translationX: -bounds.minX, y: -bounds.minY)), at: .zero)
    let picture = AVMutableVideoCompositionInstruction()
    picture.timeRange = CMTimeRange(start: .zero, end: videoEnd)
    picture.layerInstructions = [layer]

    // Encode a real picture in the tail so players can seek there and display black.
    let blackURL = URL(fileURLWithPath: CommandLine.arguments[0]).deletingLastPathComponent().appendingPathComponent("sample-black.mp4")
    let blackAsset = media(blackURL.path)
    guard let blackSource = try await blackAsset.loadTracks(withMediaType: .video).first,
          let blackTrack = asset.addMutableTrack(withMediaType: .video, preferredTrackID: kCMPersistentTrackID_Invalid) else {
        throw Failure("Could not prepare the audio-only ending.")
    }
    let blackRange = try await blackSource.load(.timeRange)
    try blackTrack.insertTimeRange(blackRange, of: blackSource, at: videoEnd)
    blackTrack.scaleTimeRange(CMTimeRange(start: videoEnd, duration: blackRange.duration), toDuration: end - videoEnd)
    let blackSize = try await blackSource.load(.naturalSize)
    let blackLayer = AVMutableVideoCompositionLayerInstruction(assetTrack: blackTrack)
    blackLayer.setTransform(CGAffineTransform(scaleX: bounds.width / blackSize.width, y: bounds.height / blackSize.height), at: videoEnd)
    let tail = AVMutableVideoCompositionInstruction()
    tail.timeRange = CMTimeRange(start: videoEnd, end: end)
    tail.layerInstructions = [blackLayer]

    let composition = AVMutableVideoComposition()
    composition.renderSize = bounds.size
    let fps = try await source.load(.nominalFrameRate)
    composition.frameDuration = CMTime(seconds: fps > 0 ? 1 / Double(fps) : 1.0 / 30, preferredTimescale: 60000)
    composition.instructions = [picture, tail]
    return composition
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

private func writeVideo(_ asset: AVAsset, output: URL, duration: CMTime, type: AVFileType, videoComposition: AVVideoComposition? = nil) async throws {
    guard let exporter = AVAssetExportSession(asset: asset, presetName: AVAssetExportPresetHighestQuality),
          exporter.supportedFileTypes.contains(type) else {
        throw Failure("The selected video could not be encoded in this format.")
    }
    exporter.videoComposition = videoComposition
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
            case ("waveform",5):
                try await waveform(Clip(path:args[1], start:args[2], end:args[3], loop:args[4]))
            case ("filmstrip",5):
                try await filmstrip(Clip(path:args[1], start:args[2], end:args[3], loop:args[4]))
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
