import Foundation
import WebKit

@MainActor
private final class GuestReply<Value> {
    var continuation: CheckedContinuation<Value, Error>?
    var watchdog: Task<Void, Never>?

    func finish(_ result: Result<Value, Error>) {
        watchdog?.cancel()
        watchdog = nil
        let callback = continuation
        continuation = nil
        callback?.resume(with: result)
    }
}

@MainActor
func boundedGuestCall<Value>(seconds: UInt64, _ start: (@escaping (Result<Value, Error>) -> Void) -> Void) async throws -> Value {
    let reply = GuestReply<Value>()
    return try await withCheckedThrowingContinuation { continuation in
        reply.continuation = continuation
        reply.watchdog = Task {
            try? await Task.sleep(nanoseconds: seconds * 1_000_000_000)
            if !Task.isCancelled { reply.finish(.failure(GuestFailure.message("后台页面响应超时。"))) }
        }
        start { result in reply.finish(result) }
    }
}

extension WKWebView {
    /// Bounded even when page JavaScript returns an unresolved Promise or navigates away.
    @MainActor func studioCall(_ body: String, arguments: [String: Any] = [:],
                               world: WKContentWorld? = nil, seconds: UInt64 = 6) async throws -> Any? {
        try await boundedGuestCall(seconds: seconds) { done in
            callAsyncJavaScript(body, arguments: arguments, in: nil, in: world ?? .page) { result in
                switch result {
                case .success(let value): done(.success(value))
                case .failure(let error): done(.failure(error))
                }
            }
        }
    }
}
