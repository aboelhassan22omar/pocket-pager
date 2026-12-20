import Foundation
import PassKit

/// Apple Wallet loyalty card («كارت الولاء»): the first time this phone has a point at a branch,
/// iOS asks once to add the card (its own system prompt, no button of ours). After that the card
/// updates itself in Wallet with every point (the server pushes to it).
@MainActor
enum WalletOffer {
    private static func key(_ shopId: String) -> String { "walletOffered:\(shopId)" }

    static func offerIfDue(shopId: String, api: PagerAPI) async {
        let defaults = UserDefaults.standard
        guard PKAddPassesViewController.canAddPasses(), !defaults.bool(forKey: key(shopId)) else { return }
        guard let card = try? await api.loyalty(shopId: shopId), card.enabled, card.wallet == true,
              (card.stamps ?? 0) + (card.rewards ?? 0) > 0,
              let data = try? await api.walletPass(shopId: shopId),
              let pass = try? PKPass(data: data) else { return }
        let library = PKPassLibrary()
        defaults.set(true, forKey: key(shopId))
        guard !library.containsPass(pass) else { return }
        library.addPasses([pass]) { _ in }
    }
}
