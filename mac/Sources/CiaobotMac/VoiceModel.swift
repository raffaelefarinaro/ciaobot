import CryptoKit
import Foundation

struct VoiceModel: Sendable {
    static let bundled = "phonon-31m-en"
    static let multivoice = "phonon-4.5m-en-9voices"
    // Injected only in the isolated settings world after checking a trusted change.
    static let pickerRequest = """
        if (picker.id === 'voice-model-picker') return {action: 'choose', model: picker.value}
        if (picker.id !== 'voice-speaker-picker') return
        const option = picker.selectedOptions[0]
        if (!option) return
        const {model, voice} = option.dataset
        if (!model || picker.value !== JSON.stringify([model, voice ?? null])) return
        return voice === undefined ? {action: 'choose', model} : {action: 'choose', model, voice}
        """
    let id: String
    let languages: [String]
    let revision: String
    let files: [Asset]

    struct Asset: Sendable {
        let name: String
        let size: Int
        let digest: String

        init(_ name: String, _ size: Int, _ digest: String) {
            self.name = name
            self.size = size
            self.digest = digest
        }

        func verified(in folder: URL, collect: (Data) -> Void = { _ in }) -> Bool {
            let fd = open(folder.appendingPathComponent(name).path, O_RDONLY | O_NOFOLLOW_ANY | O_NONBLOCK)
            guard fd >= 0 else { return false }
            let handle = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
            var info = stat()
            guard fstat(fd, &info) == 0, info.st_mode & S_IFMT == S_IFREG, info.st_nlink == 1,
                  info.st_size == size else { return false }
            // Hub LFS objects use SHA-256. Ordinary Git blob IDs include a type/length header.
            if digest.count == 64 { return matches(SHA256(), handle, collect) }
            var git = Insecure.SHA1()
            git.update(data: Data("blob \(size)\0".utf8))
            return matches(git, handle, collect)
        }

        private func matches<H: HashFunction>(_ initial: H, _ handle: FileHandle, _ collect: (Data) -> Void) -> Bool {
            var hash = initial
            var remaining = size
            do {
                while remaining > 0 {
                    guard !Task.isCancelled,
                          let bytes = try handle.read(upToCount: min(remaining, 1 << 20)),
                          !bytes.isEmpty else { return false }
                    hash.update(data: bytes)
                    collect(bytes)
                    remaining -= bytes.count
                }
                guard try handle.read(upToCount: 1) == nil else { return false }
                return hash.finalize().map { String(format: "%02x", $0) }.joined() == digest
            } catch { return false }
        }
    }

    // Match xn-ptts TTSConfig::with_table_voices, including its default-first ordering.
    private struct Config: Decodable {
        struct Voice: Decodable { let name: String }
        struct Fuser: Decodable { let prepend: [String]? }
        struct Conditioner: Decodable {
            struct Table: Decodable { let possible_values: [String]?; let default_value: String? }
            let type: String
            let name: String
            let lut: Table?
        }
        let voices: [Voice]?
        let fuser: Fuser?
        let conditioners: [Conditioner]?

        var names: [String] {
            if let voices, !voices.isEmpty { return voices.map(\.name) }
            guard let prepend = fuser?.prepend, !prepend.contains("speaker_wavs"),
                  let table = conditioners?.first(where: { $0.type == "lut" && $0.name == "voice_name" })?.lut,
                  var names = table.possible_values else { return [] }
            if let value = table.default_value, let index = names.firstIndex(of: value) {
                names.remove(at: index)
                names.insert(value, at: 0)
            }
            return names
        }
    }

    static func validVoiceChoice(_ request: [String: String]) -> Bool {
        guard request.count == 3, request["action"] == "choose", request["model"] == multivoice,
              let voice = request["voice"] else { return false }
        return validName(voice)
    }

    private static func validName(_ name: String) -> Bool {
        (1...128).contains(name.utf8.count) && name.rangeOfCharacter(from: .controlCharacters) == nil
    }

    var voiceKey: String { "voiceModelVoice.\(id)" }

    func voices(in directory: URL?) -> [String] {
        // Decode the very bytes we hashed, never reopen a path after checking it.
        var data = Data()
        guard id == Self.multivoice, let directory, let asset = files.first(where: { $0.name == "config.json" }),
              asset.verified(in: directory, collect: { data.append($0) }),
              let names = try? JSONDecoder().decode(Config.self, from: data).names,
              names.count > 1, Set(names).count == names.count, names.allSatisfy(Self.validName) else { return [] }
        return names
    }

    func selectedVoice(_ names: [String], defaults: UserDefaults) -> String? {
        guard let first = names.first else { return nil }
        let saved = defaults.object(forKey: voiceKey) as? String
        return names.first { $0 == saved } ?? first
    }

    func chooseVoice(_ request: [String: String], directory: URL, defaults: UserDefaults) -> Bool {
        guard Self.validVoiceChoice(request), let name = request["voice"],
              let match = voices(in: directory).first(where: { $0.utf8.elementsEqual(name.utf8) }) else { return false }
        defaults.set(match, forKey: voiceKey)
        return true
    }

    func row(installed: Bool, root: URL, defaults: UserDefaults) -> [String: Any] {
        var row: [String: Any] = ["id": id, "languages": languages, "bytes": files.reduce(0) { $0 + $1.size },
                                  "installed": installed]
        if installed {
            let names = voices(in: root.appendingPathComponent(id))
            if let selected = selectedVoice(names, defaults: defaults) {
                row["voices"] = names
                row["selectedVoice"] = selected
            }
        }
        return row
    }

    func ownedDirectory(_ folder: URL) -> Bool {
        let fd = open(folder.path, O_DIRECTORY | O_RDONLY | O_NOFOLLOW_ANY)
        guard fd >= 0 else { return false }
        defer { close(fd) }
        var info = stat()
        guard fstat(fd, &info) == 0, info.st_uid == getuid(),
              let entries = try? FileManager.default.contentsOfDirectory(atPath: folder.path),
              Set(entries) == Set(files.map(\.name)) else { return false }
        return files.allSatisfy {
            fstatat(fd, $0.name, &info, AT_SYMLINK_NOFOLLOW) == 0 && info.st_mode & S_IFMT == S_IFREG
        }
    }

    func verifiedDirectory(in root: URL) -> URL? {
        let folder = root.appendingPathComponent(id)
        guard ownedDirectory(folder), files.allSatisfy({ $0.verified(in: folder) }) else { return nil }
        return folder
    }

    func remove(from root: URL) -> String? {
        let folder = root.appendingPathComponent(id)
        guard ownedDirectory(folder) else { return "remove" }
        let fd = open(folder.path, O_DIRECTORY | O_RDONLY | O_NOFOLLOW_ANY)
        guard fd >= 0 else { return "remove" }
        defer { close(fd) }
        // Never recursively delete an entry that has been replaced with a directory.
        for file in files {
            if unlinkat(fd, file.name, 0) != 0 { return "remove" }
        }
        return rmdir(folder.path) == 0 ? nil : "remove"
    }
}

extension VoiceModel {
    // Generated from huggingface.co/api/models/gradium/<id>?blobs=true: sha, cardData.language,
    // siblings[].{size, lfs.sha256 or blobId}. The bundled Toby voice comes from Assets.swift.
    static let catalog: [VoiceModel] = [
        .init(id: "phonon-31m-en", languages: ["en"],
              revision: "0a1604157a6c659480e779361a61f809451d0d49", files: [
            .init("config.json", 4634, "11cfeb2513febe31358a8ff942093e0b2c28710a"),
            .init("tokenizer.json", 277967, "70d39980cb2154bd364dbed8424b1343923a03e2"),
            .init("model.q8.gguf", 64512352, "a7d9aad2cd6dc66473f24a08bc6d2939030ef4d751ef82349361fbef3272dbae"),
            .init("LICENSE", 11357, "261eeb9e9f8b2b4b0d119366dda99c6fd7d35c64"),
            .init("voices/Toby.safetensors", 256136, "09ab315c7f4b72b4d71e66cb756184cedfb1f14d222d096e115bf95bfe7b29dc"),
        ]),
        .init(id: "phonon-4.5m-en-9voices", languages: ["en"],
              revision: "36894c6cb669fb9ee6cd6c733a019f0263dd7962", files: [
            .init("config.json", 2723, "e12e5174dd19900fbbf22446e57fd6cfad7724e8"),
            .init("tokenizer.json", 277967, "70d39980cb2154bd364dbed8424b1343923a03e2"),
            .init("model.q8.gguf", 11505152, "655374cc3af17bd2f1e1e49960ae68900ed7dc146114ca2674ca84b1f6ee505c"),
        ]),
        .init(id: "phonon-6.8m-en", languages: ["en"],
              revision: "eaeeb489e98d5e6f22cff7cfd5c6d47ca3589b7f", files: [
            .init("config.json", 4314, "afb08850c7f07554c2f90ce6c40b00891d193c5c"),
            .init("tokenizer.json", 275519, "d7b767c0524c9d18622e04e5c860917e74d3dbaf"),
            .init("model.q8.gguf", 14625440, "7cb8106a65d662086a93111cc144b01daee5d264626bb481aa788f699f370183"),
            .init("default-voice.safetensors", 256136, "97c7f8c253413574406ab80dd23f49c3ebb2517163b00a9bf86b9c4cf43e7e23"),
        ]),
        .init(id: "phonon-13.3m-en", languages: ["en"],
              revision: "69ad221909af44d07c33103d381fa853b632d3d7", files: [
            .init("config.json", 4342, "d0c48f0aa2af1b483a26f0f00528fd0b2e51c2ea"),
            .init("tokenizer.json", 275519, "d7b767c0524c9d18622e04e5c860917e74d3dbaf"),
            .init("model.q8.gguf", 22149792, "76451f2ac8c4657c77ecb6001ac8679e36fb1c3b443081edda525a59c9be0923"),
            .init("default-voice.safetensors", 256136, "6b3da6e2d796a20c51af892c482bd6509fb88267a221aff83c870843dee2a123"),
        ]),
        .init(id: "phonon-40m-multilingual", languages: ["en", "fr", "de", "es", "pt"],
              revision: "6cd789ef4d045ecaaf164e8c49483f90f7346c48", files: [
            .init("config.json", 4674, "5ddd955511e851a1f8c744ac23b69eb6000565d5"),
            .init("tokenizer.json", 277749, "e2d7bebf27916234f26883ad8e55c5219d0ae148"),
            .init("model.q8.gguf", 74553568, "96fa067813244e0c6c5997b98ec2596b65ec8574b14916b48e97db056ff97e27"),
            .init("default-voice.safetensors", 256136, "dc537478eaadc1a5257fcda2e3501ab81e14c111a5d95a5838f350db2afd0f1a"),
        ]),
        .init(id: "phonon-40m-ar", languages: ["ar"],
              revision: "ca178996b704fe683460e475b7bdc4e409381382", files: [
            .init("config.json", 4241, "36ab08c3e46e4732980dece8ad40c074f3fff0fc"),
            .init("tokenizer.json", 285221, "82f0682f7cfa594660d7fd86ca9c635b05f2b572"),
            .init("model.q8.gguf", 74553568, "116cf5247d91a9183950552a6f82ecfcbbec6ee1d2b10c4afce3bc9cfaa91385"),
            .init("default-voice.safetensors", 256136, "5e7ab363c3cc115106192eaa89e54e4f4be3a9d2e3f74036d8e7edf8cf50e452"),
        ]),
        .init(id: "phonon-40m-de", languages: ["de"],
              revision: "f373084f66f8921049f28700559cf54039e6ef31", files: [
            .init("config.json", 4241, "49789ddfb7be95a4a022d75ce4955ef63b43c304"),
            .init("tokenizer.json", 278111, "72c0dcacaa598164a35a3d5b9918865342dbb955"),
            .init("model.q8.gguf", 74553568, "9539ea17382814d94894b419a13a4329b0a3af38f217e98c406161f9ae542bb0"),
            .init("default-voice.safetensors", 256136, "28af62a4ed8af73b560dd5f78f48045969a74306f2d85aedcb4c820025f74870"),
        ]),
        .init(id: "phonon-40m-en", languages: ["en"],
              revision: "7f272ab628805f627d4551034d9b7be3555723e9", files: [
            .init("config.json", 4634, "f6852aa041b306de1f34bbe6dc38f17073cc332e"),
            .init("tokenizer.json", 277967, "70d39980cb2154bd364dbed8424b1343923a03e2"),
            .init("model.q8.gguf", 74553568, "f6acc8f43cb296be31341b4428a6f01b6402659cd0039b624c4aea224936cf95"),
            .init("default-voice.safetensors", 256136, "0de1098d1051686a138d068e83ff09deb5053328bc74ec9541a1fdb90bfc24da"),
        ]),
        .init(id: "phonon-40m-es", languages: ["es"],
              revision: "10ebf088aa5f45982b1c418ecba239e6198efa40", files: [
            .init("config.json", 4634, "eb971fe8e5150119e927209dcbba5a7124f58a68"),
            .init("tokenizer.json", 278837, "731a051ef2b816bf148443f6f18056fecbdafad7"),
            .init("model.q8.gguf", 74553568, "b90d5897e5e663c56a8975a8b2d6f7db557b9bad59ad82a82361ac56614c2a5c"),
            .init("default-voice.safetensors", 256136, "be8c5f329070f40c39007bea13cee9503fe71599704cfe55c67d6eb51f5e6eb2"),
        ]),
        .init(id: "phonon-40m-fi", languages: ["fi"],
              revision: "a824fb0974ccd069372022d154ce69c21835717c", files: [
            .init("config.json", 4241, "0953713e824f0035c5047ec8444be5957e0a7535"),
            .init("tokenizer.json", 278854, "418778c6981f2392fc1acab3e875fc4b43315643"),
            .init("model.q8.gguf", 74553568, "e1741457d1f6173e252e1791c7bab97031d72801e4805cf499faea1c1a7f898a"),
            .init("default-voice.safetensors", 256136, "614ce7d89f700ac80e0f218f99d02ddaf4adc88781e5783f5ee038b61d169e6c"),
        ]),
        .init(id: "phonon-40m-fr", languages: ["fr"],
              revision: "313e09abe39ebe470160d58b6e9adfd59a0f3e6a", files: [
            .init("config.json", 4241, "1dea1b999c441ebfdbf2f88a0f655636daabb09e"),
            .init("tokenizer.json", 277749, "e2d7bebf27916234f26883ad8e55c5219d0ae148"),
            .init("model.q8.gguf", 74553568, "5582f05aae9bd8fffcdf19782e5ca4c14a9c15c2233d9be6bd98e656762f5c97"),
            .init("default-voice.safetensors", 256136, "a8c97074fdb4044fc8da2873bdccd8b2a64beeedab859d241d5fc11c0c400aad"),
        ]),
        .init(id: "phonon-40m-hi", languages: ["hi"],
              revision: "bca09534eb973fcacf087f67cab8e8400eba7451", files: [
            .init("config.json", 4241, "a9152e8298e57ebc3a00973d1424aff0b5e74699"),
            .init("tokenizer.json", 295103, "0fed58be9ddb3c1b430d6d0d9dd1f8bca6bc982f"),
            .init("model.q8.gguf", 74553568, "8c4f4ebd57b30003033bfb8734de8fbdb293594440148d8e5136a20e8ffb2baa"),
            .init("default-voice.safetensors", 256136, "af8452079ab3e69f60509e8d7467129c7a883abff54fdea822f1811880e07b80"),
        ]),
        .init(id: "phonon-40m-it", languages: ["it"],
              revision: "8dee8696bdeb7e7df54792e656e9ae7c00ad1ea9", files: [
            .init("config.json", 4241, "5a1a85eea733a54eb08159b64bdd7a71ef3be6ea"),
            .init("tokenizer.json", 278330, "645f1937d2ebdf488f86a52eb7b2816b32025aab"),
            .init("model.q8.gguf", 74553568, "1d20a3c3d5443f2aa8f0cd60a1f02d9ed8f52f37ee09d0d0e969139718937dcb"),
            .init("default-voice.safetensors", 256136, "008eb371f8ffba5d539f86bc8d802f0edc285f8b61be6d8d7cb0a585346bb107"),
        ]),
        .init(id: "phonon-40m-ja", languages: ["ja"],
              revision: "3836dd92b398740fa098b4f1339adb057fa64a4a", files: [
            .init("config.json", 4241, "b160fd49b31d753bd89ecb40f422b025197187d0"),
            .init("tokenizer.json", 274199, "62325a1d11dc01a66feab5352bc1f96573662f2c"),
            .init("model.q8.gguf", 74553568, "c791ed85beb759c55c408d9669c0539a2db44ba8238edbbe1c2d5ecc5dee9a6a"),
            .init("default-voice.safetensors", 256136, "d78325a8091467452e3fa10c0e645e4aa555ebbb524c5a0932fb466a9358e977"),
        ]),
        .init(id: "phonon-40m-ko", languages: ["ko"],
              revision: "465cbb073b089036a411a2b4884be569ef59cc3d", files: [
            .init("config.json", 4241, "b71ec4ed93696461d3f1c9453d821cc1a8a5ff5f"),
            .init("tokenizer.json", 276637, "d7b7e3bd0471f444612e18b0d137d0fa62b8b836"),
            .init("model.q8.gguf", 74553568, "d873673cb6e17503d4f64e4ce42454075b8ff661954233c397894f0e976d6151"),
            .init("default-voice.safetensors", 256136, "4a76e3455ff366269fa6f9ea7ba0863f1da29bee12cfc2db7b639d3ebeef6736"),
        ]),
        .init(id: "phonon-40m-nl", languages: ["nl"],
              revision: "327dae12de9b8e6669f9a78ef0df08f13dc55b1d", files: [
            .init("config.json", 4241, "c6fe0318dc732f7c255b2b95437d68fdedf85e15"),
            .init("tokenizer.json", 277918, "1dfdf63675f2b4e23db823fb59efa55838bf4706"),
            .init("model.q8.gguf", 74553568, "3174501e34eaf3445b1faa953c65b93deb5b9d00c9939ac01c59c87efca21d3a"),
            .init("default-voice.safetensors", 256136, "5ee0a158f794a2046a64d40e32ba8cbc43f28f18a8407583f4905d2564599c30"),
        ]),
        .init(id: "phonon-40m-no", languages: ["no"],
              revision: "af20d77ddb926d808a064c09ad560b8dd493f4e5", files: [
            .init("config.json", 4240, "2606cd2f5bf5a84c1fc4b560d8ed930372d0a8e7"),
            .init("tokenizer.json", 278225, "8c25d6c62bbf7872176f08e8e05e7298509e7863"),
            .init("model.q8.gguf", 74553568, "ad52a1c6327d5d4e35e26f0c583360877a973b9521ccdea5eb10871fb23e2282"),
            .init("default-voice.safetensors", 256136, "6251b70a74add25e6259b39d6976696df5665f29428f01c2363f120e01be6fcd"),
        ]),
        .init(id: "phonon-40m-pl", languages: ["pl"],
              revision: "e8c97ceb00e15e1273849ed1e2114c0950409baf", files: [
            .init("config.json", 4241, "6f34c50853ec345505acd7f298801f4e1d231bd1"),
            .init("tokenizer.json", 278753, "d5b469fa4547448ed34fb8577c9bb3061959d5a1"),
            .init("model.q8.gguf", 74553568, "6a074e442fd108a0c2bcb02d3b4aab6c7f7dd18bba2efa7f537a6c3d21de6e1d"),
            .init("default-voice.safetensors", 256136, "a9e4d879b4b0c603526e1ab1cf7505203bf686622e63f84db2584c8ad5bab1d2"),
        ]),
        .init(id: "phonon-40m-pt", languages: ["pt"],
              revision: "ad0847cbc01113a323a027963e1ee5fe9bc1b2d6", files: [
            .init("config.json", 4634, "b45c9e49061f36c362e69aaf94fbd3be8bc5e63c"),
            .init("tokenizer.json", 279034, "d24831c796c012ecb6f013e0d4d5292b23c20d40"),
            .init("model.q8.gguf", 74553568, "e1ab3d6a1a6835ab73ac1fc1b326c9a8238292c101d2050296413ab30dba7681"),
            .init("default-voice.safetensors", 256136, "842930df459e1d636cdd3414cd60ab2631ebfdff29460a922415e506b1cc5ed1"),
        ]),
        .init(id: "phonon-40m-sv", languages: ["sv"],
              revision: "0aa0272c5c36c98f82abe4c7019a76b5cd9296bd", files: [
            .init("config.json", 4241, "037299c82f8e2169754a0b4ee16058e3b4421546"),
            .init("tokenizer.json", 278374, "be0773449b095bc48bd908808cb106eeadf311ed"),
            .init("model.q8.gguf", 74553568, "f984704038ee06eed82f028cc831d92ce17b2fa5e87ae5efa48e3414e5839ab3"),
            .init("default-voice.safetensors", 256136, "6953a55b8c8572aa157cd15e53b08c0617c2ba41e1c07001f271f7f13e42e846"),
        ]),
    ]
}
