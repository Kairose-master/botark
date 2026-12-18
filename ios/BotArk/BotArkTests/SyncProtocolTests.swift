import XCTest
@testable import BotArk

final class SyncProtocolTests: XCTestCase {
    func testEnglishAndSimplifiedChineseAreBundled() throws {
        func localization(_ language: String) throws -> Bundle {
            let path = try XCTUnwrap(Bundle.main.path(forResource: language, ofType: "lproj"))
            return try XCTUnwrap(Bundle(path: path))
        }

        let english = try localization("en")
        let chinese = try localization("zh-Hans")
        XCTAssertEqual(english.localizedString(forKey: "Scan to Pair", value: nil, table: nil), "Scan to Pair")
        XCTAssertEqual(chinese.localizedString(forKey: "Scan to Pair", value: nil, table: nil), "扫码配对")

        let format = chinese.localizedString(forKey: "Agents Imported: %lld", value: nil, table: nil)
        XCTAssertEqual(String.localizedStringWithFormat(format, 4), "已导入 4 个智能体")
        XCTAssertEqual(
            chinese.localizedString(forKey: "NSCameraUsageDescription", value: nil, table: "InfoPlist"),
            "扫描 BotArk 电脑端二维码以配对设备。"
        )
    }

    func testStandaloneGroupFollowsLanguageWithoutRenamingUserGroups() throws {
        let en = try XCTUnwrap(Bundle(path: XCTUnwrap(Bundle.main.path(forResource: "en", ofType: "lproj"))))
        let zh = try XCTUnwrap(Bundle(path: XCTUnwrap(Bundle.main.path(forResource: "zh-Hans", ofType: "lproj"))))
        for savedName in ["Personal Agents", "个人智能体"] {
            let saved = SyncedGroup(id: SyncedGroup.standaloneDefault.id, name: savedName)
            XCTAssertEqual(saved.displayName(in: en), "Personal Agents")
            XCTAssertEqual(saved.displayName(in: zh), "个人智能体")
        }
        XCTAssertEqual(SyncedGroup(id: "desktop-group", name: "Personal Agents").displayName(in: zh), "Personal Agents")
        XCTAssertEqual(SyncedGroup(id: SyncedGroup.standaloneDefault.id, name: "My team").displayName(in: zh), "My team")
    }

    func testDesktopSnapshotReconcilesOptimisticSendByID() {
        let bot = SyncedBot(id: "bot", platformId: .hermes, name: "Fixture", groupId: "group",
                            activeAccountId: "account", activeSessionId: "session")
        var current = WorkspaceSnapshot.empty
        current.bots = [bot]
        var pending = SyncedMessage(id: "client-id", botId: "bot", accountId: "account", role: "user",
                                    text: "Draft", createdAt: 1, delivery: "sending")
        pending.isLocalRelayMessage = true
        current.messages = ["bot": [pending]]

        var incoming = WorkspaceSnapshot.empty
        incoming.bots = [bot]
        incoming.carryLocalRelayMessages(from: current)
        XCTAssertEqual(incoming.messages["bot"], [pending])
        XCTAssertEqual(incoming.withoutLocalRelayMessages.messages["bot"], [])

        var confirmed = pending
        confirmed.isLocalRelayMessage = false
        confirmed.delivery = "failed"
        incoming.messages = ["bot": [confirmed]]
        incoming.carryLocalRelayMessages(from: current)
        XCTAssertEqual(incoming.messages["bot"], [confirmed])

        incoming.messages = [:]
        incoming.bots[0].activeSessionId = "new-session"
        incoming.carryLocalRelayMessages(from: current)
        XCTAssertNil(incoming.messages["bot"])
    }

    func testParseValidPairingUriWithLanAndTailscaleHosts() {
        let uri = "botark://pair?v=1&hosts=192.168.1.24,100.88.12.5&port=19472&token=abc123token&key=QkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkI&name=MacBook%20Pro&fp=9A12BC34"
        let payload = PairingPayload.parse(uri)
        XCTAssertNotNil(payload)
        XCTAssertEqual(payload?.version, 1)
        XCTAssertEqual(payload?.hosts, ["192.168.1.24", "100.88.12.5"])
        XCTAssertEqual(payload?.port, 19472)
        XCTAssertEqual(payload?.token, "abc123token")
        XCTAssertEqual(payload?.name, "MacBook Pro")
        XCTAssertEqual(payload?.fp, "9A12BC34")
    }

    func testRejectInvalidPairingUris() {
        XCTAssertNil(PairingPayload.parse("https://example.com/pair"))
        XCTAssertNil(PairingPayload.parse("botark://other?hosts=127.0.0.1&port=19472&token=x&key=y"))
        XCTAssertNil(PairingPayload.parse("botark://pair?hosts=&port=19472&token=x&key=y"))
        XCTAssertNil(PairingPayload.parse("botark://pair?hosts=127.0.0.1&port=99999&token=x&key=y"))
        XCTAssertNil(PairingPayload.parse("botark://pair?hosts=127.0.0.1&port=19472&token=&key=y"))
    }

    /// Exact cross-platform Node.js (`mobileSyncCrypto.ts`) <-> iOS Swift CryptoKit AES-256-GCM vector.
    /// Key = 32 x 0x42 (base64url), IV = 12 x 0x11, Plaintext = "BotArk-Zero-Server-2026".
    func testCrossPlatformNodeAesGcmDecryptionVector() throws {
        let keyB64Url = "QkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkI"
        let nodeCombined = "ERERERERERERERER8QhfUh+nrX1Z7heaMOWG40BHL9Jxa+Y1CErghXDNameMDktFOYBf"

        let decrypted = try SyncCrypto.decryptAesGcmCombined(nodeCombined, keyBase64Url: keyB64Url)
        XCTAssertEqual(String(data: decrypted, encoding: .utf8), "BotArk-Zero-Server-2026")

        // Verify Swift encrypt with identical IV matches Node byte-for-byte
        let iv = Data(repeating: 0x11, count: 12)
        let reEncrypted = try SyncCrypto.encryptAesGcmCombined(
            Data("BotArk-Zero-Server-2026".utf8),
            keyBase64Url: keyB64Url,
            nonceData: iv
        )
        XCTAssertEqual(reEncrypted, nodeCombined)
    }

    func testAesGcmDecryptionRejectsWrongKey() {
        let wrongKey = SyncCrypto.encodeBase64Url(Data(repeating: 0x99, count: 32))
        let nodeCombined = "ERERERERERERERER8QhfUh+nrX1Z7heaMOWG40BHL9Jxa+Y1CErghXDNameMDktFOYBf"
        XCTAssertThrowsError(try SyncCrypto.decryptAesGcmCombined(nodeCombined, keyBase64Url: wrongKey))
    }

    func testHermesSseParserHandlesCrlfCommentsAndMultipleEvents() {
        var parser = HermesSseParser()
        XCTAssertNil(parser.feedLine(": keepalive\r"))
        XCTAssertNil(parser.feedLine("event: assistant.delta\r"))
        XCTAssertNil(parser.feedLine("data: {\"delta\":\"Hello\"}\r"))
        let first = parser.feedLine("\r")
        XCTAssertEqual(first?.event, "assistant.delta")
        XCTAssertEqual(first?.data, "{\"delta\":\"Hello\"}")

        XCTAssertNil(parser.feedLine("event: tool.started"))
        XCTAssertNil(parser.feedLine("data: {\"tool_name\":\"terminal\"}"))
        let second = parser.feedLine("")
        XCTAssertEqual(second?.event, "tool.started")
        XCTAssertEqual(second?.data, "{\"tool_name\":\"terminal\"}")

        XCTAssertNil(parser.feedLine("event: approval.request"))
        XCTAssertNil(parser.feedLine("data: {\"request_id\":\"req_1\",\"command\":\"git status\"}"))
        let third = parser.feedLine("")
        XCTAssertEqual(third?.event, "approval.request")
        XCTAssertEqual(third?.data, "{\"request_id\":\"req_1\",\"command\":\"git status\"}")
    }

    func testDirectHermesUrlNormalization() {
        XCTAssertEqual(DirectHermesClient.normalizeBaseUrl("127.0.0.1:8642/v1/chat/completions"), "http://127.0.0.1:8642")
        XCTAssertEqual(DirectHermesClient.normalizeBaseUrl("https://hermes.ts.net:8642/v1/"), "https://hermes.ts.net:8642")
        XCTAssertEqual(DirectHermesClient.normalizeBaseUrl("http://localhost:8642///"), "http://localhost:8642")
    }

    func testDecodesCollaborationRoomsAndToleratesLegacySnapshotsAndUnknownPlatforms() throws {
        let legacyJson = """
        {"version":1,"updatedAtMs":1,"hostName":"Mac","selectedBotId":null,"groups":[],"bots":[],"accounts":{},"messages":{},"approvals":{}}
        """
        let legacy = try JSONDecoder().decode(WorkspaceSnapshot.self, from: Data(legacyJson.utf8))
        XCTAssertEqual(legacy.collaborationRooms, [])

        let roomJson = """
        {
          "version": 1,
          "updatedAtMs": 100,
          "hostName": "Mac",
          "selectedBotId": null,
          "groups": [],
          "bots": [],
          "accounts": {},
          "messages": {},
          "approvals": {},
          "rooms": [{
            "id": "room_1",
            "title": "发布评审",
            "pinned": true,
            "mode": "auto",
            "coordinatorId": "bot_grok",
            "goal": "请审阅发布方案",
            "isFinal": false,
            "running": true,
            "speaker": "Grok 研究员",
            "turn": 2,
            "turnLimit": 8,
            "taskCounts": {"open": 1, "working": 1, "done": 1, "failed": 0, "total": 2},
            "members": [
              {"botId": "bot_grok", "name": "Grok 研究员", "platformId": "grok", "role": "coordinator", "state": "working"},
              {"botId": "bot_gem", "name": "Gemini 审阅", "platformId": "gemini", "role": "member", "state": "done"}
            ],
            "tasks": [
              {"id": "t1", "assigneeBotId": "bot_grok", "assigneeName": "Grok 研究员", "prompt": "审阅方案", "assignedBy": "User", "state": "working"}
            ],
            "messages": [
              {"id": "m1", "author": "User", "text": "@Grok 研究员 请审阅发布方案", "createdAt": 50}
            ],
            "updatedAtMs": 50
          }]
        }
        """
        let decoded = try JSONDecoder().decode(WorkspaceSnapshot.self, from: Data(roomJson.utf8))
        let room = try XCTUnwrap(decoded.collaborationRooms.first)
        XCTAssertEqual(room.title, "发布评审")
        XCTAssertTrue(room.running)
        XCTAssertEqual(room.taskCounts.working, 1)
        XCTAssertEqual(room.members[0].platform, .grok)
        XCTAssertEqual(room.members[1].platformId, "gemini")
        XCTAssertNil(room.members[1].platform)
        XCTAssertTrue(room.messages[0].isUser)
    }

    /// Desktop syncs platformId "orca" bots/accounts/room members only to
    /// clients advertising the `orca-platform-v1` capability; this build must
    /// decode them (older builds without the case never receive them).
    func testDecodesOrcaBotAccountAndRoomMember() throws {
        let json = """
        {
          "version": 1,
          "updatedAtMs": 100,
          "hostName": "Mac",
          "selectedBotId": "bot_orca",
          "groups": [],
          "bots": [{
            "id": "bot_orca",
            "platformId": "orca",
            "name": "Orcy",
            "groupId": "group",
            "activeAccountId": "acc_orca",
            "lastActivityAt": 90
          }],
          "accounts": {
            "acc_orca": {
              "id": "acc_orca",
              "platformId": "orca",
              "displayName": "Orca",
              "handle": "mini",
              "status": "online"
            }
          },
          "messages": {},
          "approvals": {},
          "rooms": [{
            "id": "room_1",
            "title": "评审",
            "mode": "auto",
            "goal": "",
            "isFinal": false,
            "running": false,
            "turnLimit": 6,
            "taskCounts": {"open": 0, "working": 0, "done": 0, "failed": 0, "total": 0},
            "members": [
              {"botId": "bot_orca", "name": "Orcy", "platformId": "orca", "role": "member", "state": "idle"}
            ],
            "tasks": [],
            "messages": [],
            "updatedAtMs": 50
          }]
        }
        """
        let decoded = try JSONDecoder().decode(WorkspaceSnapshot.self, from: Data(json.utf8))
        let bot = try XCTUnwrap(decoded.bots.first)
        XCTAssertEqual(bot.platformId, .orca)
        XCTAssertEqual(decoded.accounts["acc_orca"]?.platformId, .orca)
        let member = try XCTUnwrap(decoded.collaborationRooms.first?.members.first)
        XCTAssertEqual(member.platformId, "orca")
        XCTAssertEqual(member.platform, .orca)

        XCTAssertEqual(PlatformId.orca.displayName, "Orca")
        XCTAssertEqual(PlatformId.orca.shortLabel, "Orca")
        XCTAssertEqual(PlatformId.orca.assetImageName, "PlatformOrca")
        XCTAssertEqual(PlatformId.orca.defaultHomeUrl, "https://orca.dev/docs/bots")
        // Orca is desktop-configured; never offer on-device account creation.
        XCTAssertFalse(PlatformId.pickerOrder.contains(.orca))
    }

    func testDesktopSnapshotReconcilesOptimisticRoomSendByID() {
        var pending = SyncedRoomMessage(id: "room-client-1", author: "User", text: "@Grok 检查一下", delivery: "sending")
        pending.isLocalRelayMessage = true
        var current = WorkspaceSnapshot.empty
        current.rooms = [SyncedRoom(id: "room_1", title: "评审", messages: [pending])]

        var incoming = WorkspaceSnapshot.empty
        incoming.rooms = [SyncedRoom(id: "room_1", title: "评审", messages: [])]
        incoming.carryLocalRelayMessages(from: current)
        XCTAssertEqual(incoming.collaborationRooms.first?.messages, [pending])
        XCTAssertEqual(incoming.withoutLocalRelayMessages.collaborationRooms.first?.messages, [])

        var confirmed = pending
        confirmed.isLocalRelayMessage = false
        confirmed.delivery = nil
        incoming.rooms = [SyncedRoom(id: "room_1", title: "评审", messages: [confirmed])]
        incoming.carryLocalRelayMessages(from: current)
        XCTAssertEqual(incoming.collaborationRooms.first?.messages, [confirmed])
    }

    func testRoomMentionAutocomplete() {
        let members = [
            SyncedRoomMember(botId: "b1", name: "Grok 研究员", platformId: "grok", role: "coordinator"),
            SyncedRoomMember(botId: "b2", name: "Muse 审阅", platformId: "meta-muse")
        ]
        XCTAssertNil(RoomMentionAutocomplete.activeQuery(in: "email@example.com"))
        XCTAssertNil(RoomMentionAutocomplete.activeQuery(in: "你好 @Grok 研究员 请"))
        XCTAssertEqual(RoomMentionAutocomplete.activeQuery(in: "请 @"), "")
        XCTAssertEqual(RoomMentionAutocomplete.activeQuery(in: "请 @gr"), "gr")

        let matches = RoomMentionAutocomplete.matchingMembers(query: "gr", members: members)
        XCTAssertEqual(matches.map(\.botId), ["b1"])
        let inserted = RoomMentionAutocomplete.insertingMention(member: members[0], into: "请 @gr")
        XCTAssertEqual(inserted, "请 @Grok 研究员 ")
    }

    func testCreateRoomRequestEncodingAndResponseDecoding() throws {
        let full = CreateRoomRequest(
            title: "  发布互审  ",
            goal: "  请交叉审阅发布方案  ",
            memberIds: ["bot_grok", "bot_muse"],
            mode: .manual,
            turnLimit: 6,
            clientRequestId: "ios_roomcreate_abc123"
        )
        let fullData = try JSONEncoder().encode(full)
        let fullObj = try XCTUnwrap(JSONSerialization.jsonObject(with: fullData) as? [String: Any])
        XCTAssertEqual(fullObj["title"] as? String, "发布互审")
        XCTAssertEqual(fullObj["goal"] as? String, "请交叉审阅发布方案")
        XCTAssertEqual(fullObj["memberIds"] as? [String], ["bot_grok", "bot_muse"])
        XCTAssertEqual(fullObj["mode"] as? String, "manual")
        XCTAssertEqual(fullObj["turnLimit"] as? Int, 6)
        XCTAssertEqual(fullObj["clientRequestId"] as? String, "ios_roomcreate_abc123")

        let minimal = CreateRoomRequest(
            title: "   ",
            goal: nil,
            memberIds: ["bot_grok", "bot_muse"],
            clientRequestId: "ios_roomcreate_minimal"
        )
        let minimalObj = try XCTUnwrap(
            JSONSerialization.jsonObject(with: JSONEncoder().encode(minimal)) as? [String: Any]
        )
        XCTAssertNil(minimalObj["title"])
        XCTAssertNil(minimalObj["goal"])
        XCTAssertEqual(minimalObj["mode"] as? String, "auto")
        XCTAssertEqual(minimalObj["turnLimit"] as? Int, 8)

        let createdJson = """
        {
          "ok": true,
          "roomId": "room_created_1",
          "room": {
            "id": "room_created_1",
            "title": "发布互审",
            "mode": "manual",
            "goal": "请交叉审阅发布方案",
            "isFinal": false,
            "running": true,
            "turnLimit": 6,
            "taskCounts": {"open": 1, "working": 0, "done": 0, "failed": 0, "total": 1},
            "members": [
              {"botId": "bot_grok", "name": "Grok", "platformId": "grok", "role": "member", "state": "waiting"},
              {"botId": "bot_muse", "name": "Muse", "platformId": "meta-muse", "role": "member", "state": "idle"}
            ],
            "tasks": [],
            "messages": [{"id": "m1", "author": "User", "text": "请交叉审阅发布方案", "createdAt": 10}],
            "updatedAtMs": 10
          }
        }
        """
        let created = try JSONDecoder().decode(CreateRoomApiResponse.self, from: Data(createdJson.utf8))
        XCTAssertTrue(created.ok)
        XCTAssertEqual(created.roomId, "room_created_1")
        XCTAssertEqual(created.room?.title, "发布互审")
        XCTAssertEqual(created.room?.turnLimit, 6)
        XCTAssertEqual(created.room?.members.count, 2)

        let errorJson = """
        {"ok":false,"code":"ineligible_bot","message":"Orcy is not eligible for collaboration rooms"}
        """
        let error = try JSONDecoder().decode(CreateRoomApiResponse.self, from: Data(errorJson.utf8))
        XCTAssertFalse(error.ok)
        XCTAssertNil(error.roomId)
        XCTAssertEqual(error.code, "ineligible_bot")
        XCTAssertEqual(error.message, "Orcy is not eligible for collaboration rooms")
    }

    func testRoomCreateCapabilityNegotiationAndLegacyCompatibility() throws {
        XCTAssertTrue(DesktopBridgeClient.syncCapabilities.contains("orca-platform-v1"))
        XCTAssertTrue(DesktopBridgeClient.syncCapabilities.contains("room-create-v1"))

        let legacyPair = try JSONDecoder().decode(
            PairApiResponse.self,
            from: Data(#"{"ok":true,"deviceId":"ios_1","deviceToken":"tok","hostName":"Old Mac","fp":"AA"}"#.utf8)
        )
        XCTAssertNil(legacyPair.capabilities)

        let updatedPair = try JSONDecoder().decode(
            PairApiResponse.self,
            from: Data(#"{"ok":true,"deviceId":"ios_1","deviceToken":"tok","capabilities":["room-create-v1"]}"#.utf8)
        )
        XCTAssertEqual(updatedPair.capabilities, ["room-create-v1"])

        let legacyWs = try JSONDecoder().decode(
            MobileWsEnvelope.self,
            from: Data(#"{"type":"snapshot"}"#.utf8)
        )
        XCTAssertNil(legacyWs.capabilities)
        let updatedWs = try JSONDecoder().decode(
            MobileWsEnvelope.self,
            from: Data(#"{"type":"snapshot","capabilities":["room-create-v1"]}"#.utf8)
        )
        XCTAssertEqual(updatedWs.capabilities, ["room-create-v1"])

        let legacyDesktop = try JSONDecoder().decode(
            PairedDesktopInfo.self,
            from: Data(
                #"{"deviceId":"ios_1","deviceToken":"tok","hostName":"Mac","activeHost":"192.168.1.2","candidateHosts":["192.168.1.2"],"port":19472,"fingerprint":"AA","pairedAtMs":1}"#.utf8
            )
        )
        XCTAssertNil(legacyDesktop.serverCapabilities)
    }

    func testRoomEligibilityExcludesOrca() {
        for platform in PlatformId.allCases {
            XCTAssertEqual(platform.supportsCollabRooms, platform != .orca, "Unexpected room eligibility for \(platform)")
        }
        XCTAssertFalse(PlatformId.orca.supportsCollabRooms)
        XCTAssertTrue(PlatformId.grok.supportsCollabRooms)
        XCTAssertTrue(PlatformId.metaMuse.supportsCollabRooms)
    }

    @MainActor
    func testRoomCreationValidationRules() {
        XCTAssertNotNil(BotArkStore.validateRoomCreation(title: "", goal: "", memberIds: ["b1"], turnLimit: 8))
        XCTAssertNotNil(BotArkStore.validateRoomCreation(
            title: "", goal: "", memberIds: ["b1", "b2", "b3", "b4", "b5", "b6", "b7"], turnLimit: 8
        ))
        XCTAssertNotNil(BotArkStore.validateRoomCreation(title: "", goal: "", memberIds: ["b1", "b1"], turnLimit: 8))
        XCTAssertNotNil(BotArkStore.validateRoomCreation(
            title: String(repeating: "a", count: 121), goal: "", memberIds: ["b1", "b2"], turnLimit: 8
        ))
        XCTAssertNotNil(BotArkStore.validateRoomCreation(
            title: "", goal: String(repeating: "g", count: 8_001), memberIds: ["b1", "b2"], turnLimit: 8
        ))
        XCTAssertNotNil(BotArkStore.validateRoomCreation(title: "", goal: "", memberIds: ["b1", "b2"], turnLimit: 0))
        XCTAssertNotNil(BotArkStore.validateRoomCreation(title: "", goal: "", memberIds: ["b1", "b2"], turnLimit: 25))
        XCTAssertNil(BotArkStore.validateRoomCreation(title: "评审", goal: "开始", memberIds: ["b1", "b2"], turnLimit: 8))
    }
}
