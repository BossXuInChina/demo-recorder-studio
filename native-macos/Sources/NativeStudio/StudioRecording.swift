import AppKit
import StudioCore

extension StudioController {
    private func journalWrite(_ operation: @escaping (DesktopJournal) throws -> Void) {
        guard let journal else { return }
        journalQueue.async { [weak self] in
            do { try operation(journal) }
            catch {
                Task { @MainActor [weak self] in
                    guard let self, self.journal === journal else { return }
                    self.journal = nil
                    self.state["error"] = "无法继续保存恢复日志，请及时停止并保存本次访谈。"
                    self.publish()
                }
            }
        }
    }

    func requireIdle() throws {
        if phase == "recording" { throw AppFailure("请先结束当前访谈，再调整作战室。录制期间可以切换室内的 Demo。") }
    }

    func discard() async throws {
        try requireIdle()
        if failedArchive {
            guard await confirm("当前访谈尚未归档，要继续吗？",accept:"继续") else { throw AppFailure("已保留当前访谈。") }
            failedArchive = false; recordingID = nil
        }
    }

    func resetState() {
        let windowFull = window.styleMask.contains(.fullScreen)
        state = Self.fresh(); state["windowFullscreen"] = windowFull
        events = []; used = []; recordingID = nil; failedArchive = false; journal = nil
        captureDiagnostics = [:]; desktopSteps = []
    }

    func closeGuest() {
        leaveFullscreen()
        guest?.close(); guest?.webView.removeFromSuperview(); guest = nil
    }

    func goHome() async throws {
        try await discard()
        closeGuest()
        roomID = nil
        quick = []
        resetState()
        try refreshRooms()
        notifyMobileRoomUpdated()
    }

    func switchRoom(_ id: String?) async throws {
        try await discard()
        if let id, !rooms.contains(where:{ $0["id"] as? String == id }) { throw AppFailure("找不到作战室。") }
        roomID = id
        try await reconcileRoomMutation(previewChanged:true)
    }

    func reconcileRoomMutation(previewChanged: Bool = false) async throws {
        try refreshRooms()
        if previewChanged { try await openFirstRoomDemo() }
        notifyMobileRoomUpdated()
    }

    private func openFirstRoomDemo() async throws {
        var firstError: Error?
        for ref in refs where ref["available"] as? Bool != false {
            do { try await showDemo(ref,force:true); return }
            catch { if firstError == nil { firstError = error } }
        }
        closeGuest(); resetState()
        try refreshRooms()
        if let firstError { state["error"] = firstError.localizedDescription }
    }

    func loadInputs(_ urls: [URL]) async throws {
        guard !urls.isEmpty else { return }
        try await discard()
        let target = roomID
        let added = try await dataWork { try $0.importDemos(urls,roomId:target) }
        guard let first = added.first else { return }
        if roomID == nil { quick += added }
        lastDirectory = urls[0].deletingLastPathComponent()
        try refreshRooms(); try await showDemo(first); notifyMobileRoomUpdated()
    }

    func showDemo(_ ref: JSONObject, force: Bool = false) async throws {
        guard let id = ref["id"] as? String, let version = ref["versionId"] as? String,
              let entry = ref["entryId"] as? String else { throw AppFailure("Demo 关联无效。") }
        if !force && state["entryId"] as? String == id && state["previewReady"] as? Bool == true { return }
        let entries = try await dataWork { try $0.snapshotEntries(version) }
        guard let path = entries.first(where:{ $0["id"] as? String == entry })?["path"] as? String else {
            throw AppFailure("该版本中找不到已保存的 Demo 入口。")
        }
        let (config,url) = try schemes.demoConfiguration(version:version,path:path)
        let next = try GuestEngine(configuration:config,entryURL:url,scripts:schemes.native)
        let active = phase == "recording", old = guest, previous = state
        do {
            try await next.load()
            if active {
                guard let recordingID, events.count < 29999 else { throw AppFailure("请先结束当前访谈，再切换 Demo。") }
                let sequence = used.contains(where:{ $0["id"] as? String == id }) ? used : used+[ref]
                try store.bindSession(recordingID,roomId:roomID,demos:sequence)
                await old?.flushAndDrain(); used = sequence
            }
        } catch { next.close(); throw error }
        closeGuest()
        if !active { resetState() }
        guest = next
        next.webView.isHidden = true
        content.addSubview(next.webView, positioned:.above, relativeTo:host)
        let alias = ref["alias"] as? String ?? "本地 Demo"
        state["title"] = alias; state["entryId"] = id; state["previewReady"] = true
        let engine = next
        next.onEvent = { [weak self, weak engine] item, trace in
            guard let self, self.guest === engine, self.phase == "recording" else { return nil }
            if self.events.count >= 30000 {
                if !self.actionBusy {
                    self.actionBusy = true
                    Task { defer { self.actionBusy = false; self.publish(); self.settleClose() }
                        do { try await self.finishRecording(); self.state["error"] = "已达到单次访谈 30,000 个步骤上限。" }
                        catch { self.state["error"] = error.localizedDescription }
                    }
                }
                return nil
            }
            var event = item
            event["demoKey"] = id; event["demoName"] = self.state["title"] as? String ?? alias
            let index = self.events.count
            self.events.append(event)
            let evidence = trace.flatMap { DesktopTrace.step(index,event:event,version:version,raw:$0) }
            if let evidence { self.desktopSteps.append(evidence) }
            self.journalWrite { try $0.append(index:index,event:event,trace:evidence) }
            self.publish()
            return index
        }
        next.onCaptureStatus = { [weak self, weak engine] index, cause in
            guard let self, self.guest === engine else { return }
            self.captureDiagnostics[index] = ["index":index,"capture":["status":cause.rawValue]]
            self.journalWrite { try $0.append(index:index,capture:cause) }
        }
        next.onFrame = { [weak self, weak engine] index, bytes in
            guard let self, self.guest === engine, let id = self.recordingID else { return }
            _ = try self.store.writeFrame(id,index:index,data:bytes)
        }
        next.onPage = { [weak self, weak engine] page in
            guard let self, self.guest === engine, self.phase == "recording", self.events.last?["type"] as? String == "switch" else { return }
            for key in ["view","pageId","pageSource","viewportW","viewportH"] {
                if let value = page[key] { self.events[self.events.count-1][key] = value }
            }
            let index = self.events.count-1, event = self.events[index]
            self.journalWrite { try $0.append(index:index,event:event) }
            self.publish()
        }
        next.onDropFiles = { [weak host] board in host?.receiveFiles(from:board) ?? false }
        next.onEscape = { [weak self] in
            guard let self, self.full else { return false }
            self.leaveFullscreen()
            return true
        }
        next.onTerminated = { [weak self, weak engine] in
            guard let self, self.guest === engine else { return }
            self.state["previewReady"] = false; self.leaveFullscreen(); self.guest?.webView.isHidden = true
            Task {
                if self.phase == "recording" { try? await self.finishRecording() }
                self.state["error"] = "预览进程已退出，请重新打开 Demo。"; self.publish()
            }
        }
        if active {
            applyBounds()
            let event: JSONObject = ["type":"switch","at":Date().timeIntervalSince1970*1000, "via":"manual",
                "fromDemoKey":previous["entryId"] ?? "", "fromDemoName":previous["title"] ?? "",
                "demoKey":id,"demoName":alias,"view":"演示页面","target":alias,"result":"切换 Demo",
                "viewportW":next.webView.bounds.width,"viewportH":next.webView.bounds.height]
            events.append(event)
            let index = events.count-1
            journalWrite { try $0.append(index:index,event:event) }
            try await next.setRecording(true); next.capture(index:index)
        } else { state["phase"] = "ready" }
        try refreshRooms()
        if roomID == nil, previous["suggestedTitle"] as? String != state["suggestedTitle"] as? String { notifyMobileRoomUpdated() }
        applyBounds(); publish()
    }

    func beginRecording(_ name: String, suggestedAlias: String? = nil) async throws {
        try await discard()
        guard let guest, ["ready","stopped"].contains(phase), state["previewReady"] as? Bool == true,
              let ref = refs.first(where:{ $0["id"] as? String == state["entryId"] as? String }) else { throw AppFailure("请先选择可录制的 Demo。") }
        let started = isoNow()
        let draft = try store.beginSession(roomId:roomID,name:name,entry:ref,startedAt:started,activeDemoAlias:suggestedAlias)
        journal = draft.journal
        used = [ref]; recordingID = draft.id; events = []; captureDiagnostics = [:]; desktopSteps = []
        state["phase"] = "recording"; state["startedAt"] = started; state["endedAt"] = NSNull()
        state["archiveId"] = NSNull(); state["sessionTitle"] = draft.title
        state["frames"] = []; state["reconstructed"] = []; state["replayIssues"] = []; state["frameDiagnostics"] = []
        do { try await guest.setRecording(true) }
        catch {
            try await finishRecording()
            throw error
        }
        try refreshRooms(); publish()
    }

    private var recordingReport: JSONObject {
        ["schemaVersion":4,"demoId":used.first?["alias"] ?? state["title"] ?? "本地 Demo",
            "sessionTitle":state["sessionTitle"] ?? "", "startedAt":state["startedAt"] ?? NSNull(),
            "endedAt":state["endedAt"] ?? NSNull(), "events":events]
    }

    func currentReport() throws -> JSONObject { try StudioReport.normalize(recordingReport) }

    func finishRecording() async throws {
        if let finalization { return try await finalization.value }
        guard let id = recordingID else { return }
        // Stop, close and a WebContent-process termination can reach this point together.
        let work = Task { try await finalize(id) }
        finalization = work
        defer { finalization = nil; settleClose() }
        try await work.value
    }

    private func finalize(_ id: String) async throws {
        if phase == "recording" {
            await guest?.flushAndDrain()
            state["phase"] = "stopped"
            state["endedAt"] = isoNow()
        }
        do {
            await withCheckedContinuation { continuation in journalQueue.async { continuation.resume() } }
            let report = recordingReport
            let diagnostics = Array(captureDiagnostics.values), trace = desktopSteps
            let saved = try await dataWork { store in
                try store.finishSession(id,report:report,frameDiagnostics:diagnostics,desktopSteps:trace)
                return try store.openSession(id)
            }
            state["archiveId"] = id; state["origin"] = "recorded"
            copyMedia(saved)
            events = try StudioReport.eventsWithHints(saved)
            state["demoId"] = (saved["report"] as? JSONObject)?["demoId"]
            recordingID = nil; failedArchive = false; journal = nil
            let missing = events.count-(saved["frames"] as? [Int] ?? []).count
            if missing > 0 { state["error"] = "已保存访谈。\(missing) 个步骤未取得现场截图，行为记录已保留。" }
        } catch {
            failedArchive = true; state["error"] = "自动归档未完成，请导出本次记录。"+error.localizedDescription
            publish(); throw error
        }
        publish()
    }

    func copyMedia(_ saved: JSONObject) {
        for key in ["frames","reconstructed","demos","provenance","replayIssues","frameDiagnostics","shareOmitFrom"] {
            state[key] = saved[key] ?? NSNull()
        }
    }
    func archivedView(_ id: String) async throws -> JSONObject {
        let saved = try await dataWork { try $0.openSession(id) }
        let report = saved["report"] as? JSONObject ?? [:]
        var view = Self.fresh()
        view["rooms"] = rooms; view["roomId"] = saved["roomId"] ?? NSNull(); view["phase"] = "review"
        view["defaultRoomId"] = state["defaultRoomId"]
        view["archiveId"] = id; view["title"] = saved["title"]; view["sessionTitle"] = saved["title"]
        view["entryId"] = report["demoId"]; view["demoId"] = report["demoId"]; view["startedAt"] = report["startedAt"]; view["endedAt"] = report["endedAt"]
        view["events"] = try StudioReport.eventsWithHints(saved)
        for key in ["origin","frames","reconstructed","demos","provenance","replayIssues","frameDiagnostics","shareOmitFrom","recovered","archiveWarning"] {
            view[key] = saved[key] ?? NSNull()
        }
        return view
    }
}
