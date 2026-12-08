import AVFoundation
import CoreML
import FluidAudio
import Foundation
import WhisperKit

// MARK: - JSON IPC Helpers

private let jsonOutputHandle: FileHandle = {
    let savedFd = dup(STDOUT_FILENO)
    dup2(STDERR_FILENO, STDOUT_FILENO)
    return FileHandle(fileDescriptor: savedFd, closeOnDealloc: true)
}()

private func emitJSON(_ obj: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: obj, options: []),
          let line = String(data: data, encoding: .utf8)
    else { return }
    jsonOutputHandle.write(Data((line + "\n").utf8))
}

private func emitProgress(_ progress: Double, message: String) {
    let clamped = max(0.0, min(1.0, progress))
    emitJSON([
        "type": "progress",
        "progress": clamped,
        "message": message,
    ])
}

private func emitError(_ message: String, id: String? = nil) {
    var payload: [String: Any] = ["type": "error", "error": message]
    if let id { payload["id"] = id }
    emitJSON(payload)
}

// MARK: - Int16 LE PCM Decoder (zero disk I/O)

private func decodeInt16PCMBase64(_ base64: String) -> [Float] {
    guard !base64.isEmpty, let data = Data(base64Encoded: base64) else { return [] }
    let sampleCount = data.count / 2
    guard sampleCount > 0 else { return [] }
    var floats = [Float](repeating: 0, count: sampleCount)
    data.withUnsafeBytes { rawBuf in
        let int16Ptr = rawBuf.bindMemory(to: Int16.self)
        let scale: Float = 1.0 / 32768.0
        for i in 0..<sampleCount {
            floats[i] = Float(Int16(littleEndian: int16Ptr[i])) * scale
        }
    }
    return floats
}

// MARK: - Parakeet Offline Loader (zero network calls; reuses Hex / FluidAudio / Steward dirs directly)

private func parseParakeetVocabulary(at url: URL) throws -> [Int: String] {
    let data = try Data(contentsOf: url)
    let json = try JSONSerialization.jsonObject(with: data)
    var vocab: [Int: String] = [:]
    if let arr = json as? [String] {
        for (idx, tok) in arr.enumerated() {
            vocab[idx] = tok
        }
    } else if let dict = json as? [String: String] {
        for (k, v) in dict {
            if let tokenId = Int(k) {
                vocab[tokenId] = v
            }
        }
    } else {
        throw NSError(
            domain: "StewardSTT",
            code: 2,
            userInfo: [NSLocalizedDescriptionKey: "Unexpected vocabulary JSON format at \(url.path)"]
        )
    }
    return vocab
}

private func loadParakeetModelsOffline(from directory: URL, version: AsrModelVersion) throws -> AsrModels {
    let fm = FileManager.default
    let preprocURL = directory.appendingPathComponent("Preprocessor.mlmodelc")
    let encoderURL = directory.appendingPathComponent("Encoder.mlmodelc")
    let decoderURL = directory.appendingPathComponent("Decoder.mlmodelc")

    let jointCandidates: [String] =
        version == .v3
        ? ["JointDecisionv3.mlmodelc", "JointDecision.mlmodelc"]
        : ["JointDecision.mlmodelc", "JointDecisionv3.mlmodelc"]
    guard let jointName = jointCandidates.first(where: { fm.fileExists(atPath: directory.appendingPathComponent($0).path) }) else {
        throw NSError(
            domain: "StewardSTT",
            code: 3,
            userInfo: [NSLocalizedDescriptionKey: "Missing JointDecision model in \(directory.path)"]
        )
    }
    let jointURL = directory.appendingPathComponent(jointName)

    let vocabCandidates: [String] =
        version == .v3
        ? ["parakeet_v3_vocab.json", "parakeet_vocab.json"]
        : ["parakeet_vocab.json", "parakeet_v3_vocab.json"]
    guard let vocabName = vocabCandidates.first(where: { fm.fileExists(atPath: directory.appendingPathComponent($0).path) }) else {
        throw NSError(
            domain: "StewardSTT",
            code: 4,
            userInfo: [NSLocalizedDescriptionKey: "Missing Parakeet vocabulary JSON in \(directory.path)"]
        )
    }
    let vocabURL = directory.appendingPathComponent(vocabName)

    let cpuConfig = MLModelConfiguration()
    cpuConfig.computeUnits = .cpuOnly

    let aneConfig = AsrModels.defaultConfiguration()

    let preprocessor = try MLModel(contentsOf: preprocURL, configuration: cpuConfig)
    let encoder = try MLModel(contentsOf: encoderURL, configuration: aneConfig)
    let decoder = try MLModel(contentsOf: decoderURL, configuration: aneConfig)
    let joint = try MLModel(contentsOf: jointURL, configuration: aneConfig)
    let vocabulary = try parseParakeetVocabulary(at: vocabURL)

    let effectiveVersion: AsrModelVersion =
        (jointName == "JointDecisionv3.mlmodelc" || vocabulary.count > 2000) ? .v3 : .v2

    return AsrModels(
        encoder: encoder,
        preprocessor: preprocessor,
        decoder: decoder,
        joint: joint,
        configuration: aneConfig,
        vocabulary: vocabulary,
        version: effectiveVersion
    )
}

// MARK: - WhisperKit Tokenizer Helper

private func findWhisperTokenizerFolder(near modelDir: URL) -> URL? {
    let fm = FileManager.default
    if fm.fileExists(atPath: modelDir.appendingPathComponent("tokenizer.json").path) {
        return modelDir
    }
    var parent = modelDir.deletingLastPathComponent()
    for _ in 0..<3 {
        let openaiDir = parent.appendingPathComponent("openai")
        if let children = try? fm.contentsOfDirectory(at: openaiDir, includingPropertiesForKeys: nil) {
            for child in children {
                if fm.fileExists(atPath: child.appendingPathComponent("tokenizer.json").path) {
                    return child
                }
            }
        }
        parent = parent.deletingLastPathComponent()
    }
    return nil
}

// MARK: - Streaming Session Buffer

private final class StreamingBuffer {
    let engine: String
    let model: String
    let modelDir: String
    var samples: [Float] = []
    let reuseContext = BatchWindowReuseContext()

    init(engine: String, model: String, modelDir: String) {
        self.engine = engine
        self.model = model
        self.modelDir = modelDir
        self.samples.reserveCapacity(16000 * 15)
    }
}

// MARK: - Warm Transcription Engine Cache

private final class EngineSession {
    private var activeKey: String?
    private var parakeetManager: AsrManager?
    private var parakeetVersion: AsrModelVersion = .v3
    private var whisperKit: WhisperKit?
    private var streams: [String: StreamingBuffer] = [:]

    func ensureLoaded(engine: String, model: String, modelDir: String) async throws -> Int {
        let start = CFAbsoluteTimeGetCurrent()
        let key = "\(engine)|\(model)|\(modelDir)"
        let modelURL = URL(fileURLWithPath: modelDir)

        if engine == "parakeet" {
            let version: AsrModelVersion = (model.lowercased() == "v2" || modelDir.lowercased().contains("-v2")) ? .v2 : .v3
            if activeKey != key || parakeetManager == nil {
                whisperKit = nil
                parakeetManager = nil
                let loaded = try loadParakeetModelsOffline(from: modelURL, version: version)
                let mgr = AsrManager(config: .default)
                try await mgr.loadModels(loaded)
                parakeetManager = mgr
                parakeetVersion = loaded.version
                activeKey = key
            }
        } else if engine == "whisperkit" {
            if activeKey != key || whisperKit == nil {
                parakeetManager = nil
                whisperKit = nil
                let tokenizerDir = findWhisperTokenizerFolder(near: modelURL)
                let cfg = WhisperKitConfig(
                    modelFolder: modelDir,
                    tokenizerFolder: tokenizerDir,
                    verbose: false,
                    logLevel: .error,
                    prewarm: false,
                    load: true,
                    download: false
                )
                let kit = try await WhisperKit(cfg)
                whisperKit = kit
                activeKey = key
            }
        } else {
            throw NSError(
                domain: "StewardSTT",
                code: 7,
                userInfo: [NSLocalizedDescriptionKey: "Unsupported STT engine: \(engine)"]
            )
        }
        return Int(((CFAbsoluteTimeGetCurrent() - start) * 1000.0).rounded())
    }

    func transcribeSamples(
        engine: String,
        model: String,
        modelDir: String,
        samples: [Float],
        reuse: BatchWindowReuseContext? = nil
    ) async throws -> (text: String, durationMs: Int) {
        let start = CFAbsoluteTimeGetCurrent()
        // Need at least 0.2s (3200 samples @ 16kHz) of audio to avoid empty-tensor edge cases
        guard samples.count >= 3200 else {
            return ("", 0)
        }
        _ = try await ensureLoaded(engine: engine, model: model, modelDir: modelDir)

        if engine == "parakeet" {
            guard let mgr = parakeetManager else {
                throw NSError(domain: "StewardSTT", code: 5, userInfo: [NSLocalizedDescriptionKey: "Parakeet manager failed to initialize"])
            }
            var decoderState = try TdtDecoderState(decoderLayers: parakeetVersion.decoderLayers)
            let result = try await mgr.transcribe(samples, decoderState: &decoderState, reuse: reuse)
            let elapsedMs = Int(((CFAbsoluteTimeGetCurrent() - start) * 1000.0).rounded())
            return (result.text.trimmingCharacters(in: .whitespacesAndNewlines), elapsedMs)
        } else {
            guard let kit = whisperKit else {
                throw NSError(domain: "StewardSTT", code: 6, userInfo: [NSLocalizedDescriptionKey: "WhisperKit failed to initialize"])
            }
            let decodeOptions = DecodingOptions(
                verbose: false,
                task: .transcribe,
                withoutTimestamps: true,
                suppressBlank: true
            )
            let results = try await kit.transcribe(audioArray: samples, decodeOptions: decodeOptions)
            let text = results
                .map { $0.text.trimmingCharacters(in: .whitespacesAndNewlines) }
                .filter { !$0.isEmpty }
                .joined(separator: " ")
                .trimmingCharacters(in: .whitespacesAndNewlines)
            let elapsedMs = Int(((CFAbsoluteTimeGetCurrent() - start) * 1000.0).rounded())
            return (text, elapsedMs)
        }
    }

    func transcribeFile(engine: String, model: String, modelDir: String, audioPath: String) async throws -> (text: String, durationMs: Int) {
        let start = CFAbsoluteTimeGetCurrent()
        _ = try await ensureLoaded(engine: engine, model: model, modelDir: modelDir)
        let audioURL = URL(fileURLWithPath: audioPath)

        if engine == "parakeet" {
            guard let mgr = parakeetManager else {
                throw NSError(domain: "StewardSTT", code: 5, userInfo: [NSLocalizedDescriptionKey: "Parakeet manager failed to initialize"])
            }
            var decoderState = try TdtDecoderState(decoderLayers: parakeetVersion.decoderLayers)
            let result = try await mgr.transcribe(audioURL, decoderState: &decoderState)
            let elapsedMs = Int(((CFAbsoluteTimeGetCurrent() - start) * 1000.0).rounded())
            return (result.text.trimmingCharacters(in: .whitespacesAndNewlines), elapsedMs)
        } else {
            guard let kit = whisperKit else {
                throw NSError(domain: "StewardSTT", code: 6, userInfo: [NSLocalizedDescriptionKey: "WhisperKit failed to initialize"])
            }
            let decodeOptions = DecodingOptions(
                verbose: false,
                task: .transcribe,
                withoutTimestamps: true,
                suppressBlank: true
            )
            let results = try await kit.transcribe(audioPath: audioPath, decodeOptions: decodeOptions)
            let text = results
                .map { $0.text.trimmingCharacters(in: .whitespacesAndNewlines) }
                .filter { !$0.isEmpty }
                .joined(separator: " ")
                .trimmingCharacters(in: .whitespacesAndNewlines)
            let elapsedMs = Int(((CFAbsoluteTimeGetCurrent() - start) * 1000.0).rounded())
            return (text, elapsedMs)
        }
    }

    func streamStart(sessionId: String, engine: String, model: String, modelDir: String) async throws -> Int {
        // Bound concurrent streams to avoid leaking buffers
        if streams.count > 4 {
            streams.removeAll()
        }
        streams[sessionId] = StreamingBuffer(engine: engine, model: model, modelDir: modelDir)
        return try await ensureLoaded(engine: engine, model: model, modelDir: modelDir)
    }

    func streamChunk(sessionId: String, pcmBase64: String, transcribe: Bool) async throws -> (text: String?, durationMs: Int) {
        guard let buf = streams[sessionId] else {
            throw NSError(domain: "StewardSTT", code: 12, userInfo: [NSLocalizedDescriptionKey: "Unknown stream session: \(sessionId)"])
        }
        let decoded = decodeInt16PCMBase64(pcmBase64)
        if !decoded.isEmpty {
            // Hard cap at 3.5 minutes @ 16kHz to protect RAM
            let maxSamples = 16000 * 210
            if buf.samples.count + decoded.count <= maxSamples {
                buf.samples.append(contentsOf: decoded)
            }
        }
        guard transcribe else {
            return (nil, 0)
        }
        // Only run partial preview once we have >= 0.45s of audio
        guard buf.samples.count >= 7200 else {
            return ("", 0)
        }
        let res = try await transcribeSamples(
            engine: buf.engine,
            model: buf.model,
            modelDir: buf.modelDir,
            samples: buf.samples,
            reuse: buf.reuseContext
        )
        return (res.text, res.durationMs)
    }

    func streamFinish(sessionId: String, pcmBase64: String?) async throws -> (text: String, durationMs: Int) {
        guard let buf = streams.removeValue(forKey: sessionId) else {
            throw NSError(domain: "StewardSTT", code: 13, userInfo: [NSLocalizedDescriptionKey: "Unknown stream session: \(sessionId)"])
        }
        if let b64 = pcmBase64, !b64.isEmpty {
            let decoded = decodeInt16PCMBase64(b64)
            buf.samples.append(contentsOf: decoded)
        }
        return try await transcribeSamples(
            engine: buf.engine,
            model: buf.model,
            modelDir: buf.modelDir,
            samples: buf.samples,
            reuse: buf.reuseContext
        )
    }

    func streamCancel(sessionId: String) {
        streams.removeValue(forKey: sessionId)
    }
}

// MARK: - Model Download Command

private func runDownload(engine: String, model: String, destPath: String) async throws {
    let fm = FileManager.default
    let destURL = URL(fileURLWithPath: destPath)
    try fm.createDirectory(at: destURL, withIntermediateDirectories: true)

    if engine == "parakeet" {
        let version: AsrModelVersion = (model.lowercased() == "v2") ? .v2 : .v3
        let stagingParent = destURL.deletingLastPathComponent().appendingPathComponent(".download-\(UUID().uuidString)")
        try fm.createDirectory(at: stagingParent, withIntermediateDirectories: true)
        defer { try? fm.removeItem(at: stagingParent) }

        let placeholderTarget = stagingParent.appendingPathComponent("model")
        emitProgress(0.03, message: "Connecting to Hugging Face…")

        _ = try await AsrModels.download(
            to: placeholderTarget,
            force: true,
            version: version,
            progressHandler: { prog in
                let pct = Int((prog.fractionCompleted * 100).rounded())
                let msg: String
                switch prog.phase {
                case .listing:
                    msg = "Checking model files…"
                case .downloading(let completedFiles, let totalFiles):
                    msg = "Downloading Parakeet (\(completedFiles)/\(totalFiles) files · \(pct)%)"
                case .compiling(let modelName):
                    msg = "Preparing \(modelName)…"
                }
                emitProgress(prog.fractionCompleted, message: msg)
            }
        )

        let children = try fm.contentsOfDirectory(at: stagingParent, includingPropertiesForKeys: nil)
        guard let downloadedDir = children.first(where: {
            fm.fileExists(atPath: $0.appendingPathComponent("Preprocessor.mlmodelc").path)
        }) else {
            throw NSError(
                domain: "StewardSTT",
                code: 10,
                userInfo: [NSLocalizedDescriptionKey: "Downloaded Parakeet files were not found in staging folder."]
            )
        }

        if fm.fileExists(atPath: destURL.path) {
            try fm.removeItem(at: destURL)
        }
        try fm.moveItem(at: downloadedDir, to: destURL)
        emitProgress(1.0, message: "Download complete")
        emitJSON(["type": "done", "modelDir": destURL.path])
    } else if engine == "whisperkit" {
        emitProgress(0.03, message: "Connecting to Hugging Face…")
        let downloadedDir = try await WhisperKit.download(
            variant: model,
            downloadBase: destURL,
            progressCallback: { progress in
                let frac = progress.fractionCompleted
                let pct = Int((frac * 100).rounded())
                emitProgress(frac, message: "Downloading WhisperKit (\(pct)%)…")
            }
        )
        emitProgress(1.0, message: "Download complete")
        emitJSON(["type": "done", "modelDir": downloadedDir.path])
    } else {
        throw NSError(
            domain: "StewardSTT",
            code: 11,
            userInfo: [NSLocalizedDescriptionKey: "Unsupported download engine: \(engine)"]
        )
    }
}

// MARK: - CLI Argument Parsing & Main Entry

private func argValue(_ flag: String, in args: [String]) -> String? {
    guard let idx = args.firstIndex(of: flag), idx + 1 < args.count else { return nil }
    return args[idx + 1]
}

@main
struct StewardSTTCLI {
    static func main() async {
        _ = jsonOutputHandle
        let args = Array(CommandLine.arguments.dropFirst())
        guard let command = args.first else {
            fputs("Usage: steward-stt <download|transcribe|serve> [options]\n", stderr)
            exit(1)
        }

        switch command {
        case "download":
            guard let engine = argValue("--engine", in: args),
                  let model = argValue("--model", in: args),
                  let dest = argValue("--dest", in: args)
            else {
                emitError("Missing required flags: --engine --model --dest")
                exit(1)
            }
            do {
                try await runDownload(engine: engine, model: model, destPath: dest)
                exit(0)
            } catch {
                emitError(error.localizedDescription)
                fputs("Download error: \(error.localizedDescription)\n", stderr)
                exit(1)
            }

        case "transcribe":
            guard let engine = argValue("--engine", in: args),
                  let modelDir = argValue("--model-dir", in: args),
                  let audioPath = argValue("--audio", in: args)
            else {
                emitError("Missing required flags: --engine --model-dir --audio")
                exit(1)
            }
            let model = argValue("--model", in: args) ?? "v3"
            let session = EngineSession()
            do {
                let res = try await session.transcribeFile(engine: engine, model: model, modelDir: modelDir, audioPath: audioPath)
                emitJSON([
                    "text": res.text,
                    "durationMs": res.durationMs,
                ])
                exit(0)
            } catch {
                emitError(error.localizedDescription)
                fputs("Transcribe error: \(error.localizedDescription)\n", stderr)
                exit(1)
            }

        case "serve":
            let session = EngineSession()
            while let line = readLine() {
                let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
                if trimmed.isEmpty { continue }
                guard let data = trimmed.data(using: .utf8),
                      let req = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
                      let id = req["id"] as? String
                else {
                    emitError("Invalid JSON request")
                    continue
                }

                let op = (req["op"] as? String) ?? "transcribe_file"
                do {
                    switch op {
                    case "warmup":
                        guard let engine = req["engine"] as? String,
                              let modelDir = req["modelDir"] as? String
                        else {
                            emitError("Missing engine/modelDir for warmup", id: id)
                            continue
                        }
                        let model = (req["model"] as? String) ?? "v3"
                        let ms = try await session.ensureLoaded(engine: engine, model: model, modelDir: modelDir)
                        emitJSON(["id": id, "ok": true, "durationMs": ms])

                    case "stream_start":
                        guard let sessionId = req["sessionId"] as? String,
                              let engine = req["engine"] as? String,
                              let modelDir = req["modelDir"] as? String
                        else {
                            emitError("Missing fields for stream_start", id: id)
                            continue
                        }
                        let model = (req["model"] as? String) ?? "v3"
                        let ms = try await session.streamStart(sessionId: sessionId, engine: engine, model: model, modelDir: modelDir)
                        emitJSON(["id": id, "ok": true, "durationMs": ms])

                    case "stream_chunk":
                        guard let sessionId = req["sessionId"] as? String else {
                            emitError("Missing sessionId for stream_chunk", id: id)
                            continue
                        }
                        let pcmBase64 = (req["pcmBase64"] as? String) ?? ""
                        let transcribe = (req["transcribe"] as? Bool) ?? false
                        let res = try await session.streamChunk(sessionId: sessionId, pcmBase64: pcmBase64, transcribe: transcribe)
                        var payload: [String: Any] = ["id": id, "ok": true, "durationMs": res.durationMs]
                        if let text = res.text {
                            payload["text"] = text
                        }
                        emitJSON(payload)

                    case "stream_finish":
                        guard let sessionId = req["sessionId"] as? String else {
                            emitError("Missing sessionId for stream_finish", id: id)
                            continue
                        }
                        let pcmBase64 = req["pcmBase64"] as? String
                        let res = try await session.streamFinish(sessionId: sessionId, pcmBase64: pcmBase64)
                        emitJSON(["id": id, "text": res.text, "durationMs": res.durationMs])

                    case "stream_cancel":
                        if let sessionId = req["sessionId"] as? String {
                            session.streamCancel(sessionId: sessionId)
                        }
                        emitJSON(["id": id, "ok": true])

                    default:
                        guard let engine = req["engine"] as? String,
                              let modelDir = req["modelDir"] as? String,
                              let audioPath = req["audioPath"] as? String
                        else {
                            emitError("Missing fields for transcribe_file", id: id)
                            continue
                        }
                        let model = (req["model"] as? String) ?? "v3"
                        let res = try await session.transcribeFile(engine: engine, model: model, modelDir: modelDir, audioPath: audioPath)
                        emitJSON([
                            "id": id,
                            "text": res.text,
                            "durationMs": res.durationMs,
                        ])
                    }
                } catch {
                    emitError(error.localizedDescription, id: id)
                }
            }
            exit(0)

        default:
            fputs("Unknown command: \(command)\n", stderr)
            exit(1)
        }
    }
}
