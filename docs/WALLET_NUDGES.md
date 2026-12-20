# «فكّر العميل بيك»: the loyalty card reaches out

Owner's brief: 2026-12-20. The customer installs nothing: both messages travel on the loyalty card in the phone's wallet.

## What the customer gets
- **«انت قريب»:** near the branch, the card shows on the lock screen with the owner's line.
  - The phone decides this from the branch's place on the card. The customer's location never reaches the server.
  - **iPhone:** Apple Wallet `locations` + `relevantText`. Apple sets the distance (about 100 m for a store card) and may skip it.
  - **Android:** Google Wallet «Nearby» from the class's `merchantLocations`. The customer must allow Google Wallet the location all the time. Google writes the alert's words, not the owner.
- **«بقالنا كتير ما شفناكش»:** after `miss_days` (default 14) with no number taken at the branch, again every `miss_days` while still away.
  - Only for customers who ticked «ابعتولي رسالة على الكارت لو غبت عنكم» on their order page (off until they tick it; they can untick it there).
  - Only between 11:00 and 21:00, branch time. The job runs every 30 minutes (`runNudges`, src/nudge.js).
  - **iPhone:** a `news` field on the card's back changes (the owner's words and the date), and its `changeMessage` makes Wallet show a notification.
  - **Android:** `addMessage` with `TEXT_AND_NOTIFY` (Google allows 3 a day per card).

## The owner
«المميزات» ← «فكّر العميل بيك» (needs «كارت الولاء» on):
- the near line and the away message (60 characters each; empty = the default words);
- how many days away (7–60);
- «حدد مكان الفرع»: without the branch's place there is no «انت قريب».

Changing the place, the name or the words redraws every card of the branch.

## The apps
- The customer page no longer carries the `apple-itunes-app` banner: customers are never offered the store app.
- The QR still opens the App Clip on an iPhone through its Advanced App Clip Experience (see APPCLIP_LIVE_ACTIVITY_FIX.md), which needs no banner.
- The iPhone app opens on the managers' side. It shows a customer's order only when it is opened from an order link or the QR.
- The Google Play app is managers-only already.

## Turning Google Wallet on (once)
1. Create the issuer at pay.google.com/business/console (free). Copy the **Issuer ID**.
2. In Google Cloud, in any project:
   1. Enable the **Google Wallet API**.
   2. Create a **service account** and download its **JSON key**.
3. Back in the Pay & Wallet Console ← **Users**: add the service account's email as a user.
4. On the server:
   1. Put the key in `./secrets/google-wallet.json`.
   2. Set `GOOGLE_WALLET_ISSUER_ID=<the id>` and `GOOGLE_WALLET_KEY_PATH=/secrets/google-wallet.json` in `.env`.
   3. Restart the server.
5. Before customers outside the issuer's test users can save the card, ask Google for **publishing access** in the console.
   - Google reviews the card. Its brand rules ask for the official «Add to Google Wallet» button artwork in place of our text button.

Apple Wallet stays as before: on once its Pass Type ID certificate is set (the "Wallet config" workflow).
