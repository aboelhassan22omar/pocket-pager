import Foundation

/// Talks to the same API as the web customer page.
struct PagerAPI {
    /// From Info.plist `PagerBaseURL` (https://$PAGER_DOMAIN at generate time).
    static var baseURL: URL {
        #if DEBUG
        // CI runs the app against a local server: `-ppBase http://127.0.0.1:3000`.
        if let raw = UserDefaults.standard.string(forKey: "ppBase"), let url = URL(string: raw), url.host != nil {
            return url
        }
        #endif
        if let raw = Bundle.main.object(forInfoDictionaryKey: "PagerBaseURL") as? String,
           let url = URL(string: raw), url.host != nil {
            return url
        }
        return URL(string: "https://example.com")!
    }

    var base: URL = PagerAPI.baseURL

    // Every customer call is scoped to the branch from /s/{branch}: an order id is only
    // valid under the branch that issued it.
    private func branch(_ id: String) -> String { "api/b/\(id)" }

    func shop(_ id: String) async throws -> Shop {
        try await send(branch(id), method: "GET", body: nil)
    }

    func order(shopId: String, id: String) async throws -> Order {
        try await send("\(branch(shopId))/orders/\(id)", method: "GET", body: nil)
    }

    func claim(shopId: String, n: String?, k: String?) async throws -> Order {
        var body: [String: String] = [:]
        if let n { body["n"] = n }
        if let k { body["k"] = k }
        return try await send("\(branch(shopId))/claim", method: "POST", body: try JSONEncoder().encode(body))
    }

    func subscribeLiveActivity(shopId: String, orderId: String, token: String, app: String) async throws {
        let body = SubscribeBody(orderId: orderId, payload: .init(token: token, app: app))
        let _: OK = try await send("\(branch(shopId))/subscribe", method: "POST", body: try JSONEncoder().encode(body))
    }

    /// This phone's loyalty card at the branch (its device cookie rides on URLSession.shared).
    func loyalty(shopId: String) async throws -> LoyaltyCard {
        try await send("\(branch(shopId))/loyalty", method: "GET", body: nil)
    }

    /// The Apple Wallet card file of this phone at the branch.
    func walletPass(shopId: String) async throws -> Data {
        var request = URLRequest(url: base.appendingPathComponent("\(branch(shopId))/wallet.pkpass"))
        request.timeoutInterval = 15
        let (data, response) = try await URLSession.shared.data(for: request)
        guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw PagerError(message: "مفيش كارت") }
        return data
    }

    func reviewClick(shopId: String, orderId: String) async throws {
        let _: OK = try await send("\(branch(shopId))/orders/\(orderId)/review-click", method: "POST", body: nil)
    }

    struct LoyaltyCard: Decodable {
        let enabled: Bool
        let stamps: Int?
        let rewards: Int?
        let wallet: Bool?
    }

    private struct OK: Decodable {
        let ok: Bool
    }

    private struct SubscribeBody: Encodable {
        struct Payload: Encodable {
            let token: String
            let app: String
        }

        let orderId: String
        var kind: String = "live_activity"
        let payload: Payload
    }

    private func send<T: Decodable>(_ path: String, method: String, body: Data?) async throws -> T {
        var request = URLRequest(url: base.appendingPathComponent(path))
        request.httpMethod = method
        request.timeoutInterval = 15
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if let body {
            request.httpBody = body
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await URLSession.shared.data(for: request)
        } catch {
            throw PagerError(message: "مفيش اتصال بالإنترنت. جرّب تاني")
        }
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(status) else {
            let message = (try? JSONDecoder().decode(APIErrorBody.self, from: data))?.error
            throw PagerError(message: message ?? "حصلت مشكلة. جرّب تاني")
        }
        return try JSONDecoder().decode(T.self, from: data)
    }
}
