# Alert2Trade

Alert2Trade is a free, open-source desktop app that places orders on your Binance account from your TradingView alerts and Telegram messages. It runs on your own computer: there is no Alert2Trade server, no Alert2Trade account, and no built-in signals or strategies.

![Alert2Trade dashboard with sample data](docs/dashboard.png)

## What it does

- Opens and closes **spot** and **futures** positions from your own alerts, and places the stop-loss and take-profit orders on Binance.
- Lets you change the stop-loss and take-profits, move the stop to break-even, or close at market or limit price from the app.
- Shows a price chart with your entry, stop, and take-profit lines, all open orders on your account, your trade history, and results per bot.
- Limits risk per bot with a max daily loss, and stops all new trades with one button.

## Download

| System | File |
| --- | --- |
| Windows 10/11 | [Alert2Trade-Setup-\<version\>.exe](https://github.com/yusufkarakehya/alert2trade/releases/latest) |
| Mac (Apple silicon) | [Alert2Trade-\<version\>-mac-arm64.dmg](https://github.com/yusufkarakehya/alert2trade/releases/latest) |
| Mac (Intel) | [Alert2Trade-\<version\>-mac-x64.dmg](https://github.com/yusufkarakehya/alert2trade/releases/latest) |
| Linux 64-bit | [Alert2Trade-\<version\>-linux-x86_64.AppImage](https://github.com/yusufkarakehya/alert2trade/releases/latest) |

The first time you open the app:

- **Windows**: The installer is not signed with a paid certificate, so Windows may warn you. Click **More info**, then **Run anyway**.
- **macOS**: The app is signed and notarized by Apple. Drag it to **Applications**, open it, and click **Open** if macOS asks.
- **Linux**: Make the file executable before running it. A system keyring (such as GNOME Keyring or KWallet) is needed, otherwise Alert2Trade will not save keys.

You can check your download against `SHA256SUMS.txt` on the [release page](https://github.com/yusufkarakehya/alert2trade/releases/latest).

## Set up in 4 steps

When you open Alert2Trade for the first time, a setup wizard walks you through four screens:

1. **Safety & Risk**: Read the risk notice, check the box, and click **Accept and continue**.
2. **Binance**: Start with **Demo account (recommended)** to test with virtual funds. Click **Create key** to generate a key pair: Alert2Trade keeps the private key on your computer and gives you a public key to copy. On Binance, click **Create API**, choose **Self-generated**, and paste the public key. Turn on **Reading**, **Spot**, and **Futures** (if you want futures), and keep **Withdrawals** OFF. Paste the Binance API Key into Alert2Trade and click **Connect Binance**. (Classic keys with an API Secret also work.)
3. **Signals**: Connect **TradingView**, **Telegram**, or both, or click **Skip for now** and connect them later in **Settings**.
   - **TradingView**: Paste an authtoken from your own free ngrok account to get a Webhook URL, then click **Test connection**. TradingView webhooks require a TradingView plan that includes them. Some office networks block ngrok.
   - **Telegram**: Create a bot with BotFather, paste its token, and send the one-time pairing code to that bot in a private chat or channel.
4. **First Bot**: Set your trade size (USDT), stop-loss (%), optional take-profit, and max daily loss (USDT), then click **Create bot**. Copy the alert messages into TradingView (you can open **Alert messages** again anytime on the **Bots** screen).

## Telegram messages

Only private chats and channels linked with a pairing code are accepted (groups are ignored). Short commands go to your default bot: the first bot you create, until you choose another in **Settings**. To use a different bot, add its name to the end.

```text
BUY ETH
SELL ETH
CLOSE ETH
BUY ETH My bot

{"bot": "My bot", "symbol": "BTCUSDT", "action": "open", "side": "buy"}
{"bot": "My bot", "symbol": "BTCUSDT", "action": "close"}
```

Short commands are not case-sensitive. `ETH` means `ETHUSDT`; you can also write the full pair. The reply tells you which bot ran the command. In JSON, `side` accepts `buy`, `sell`, `long`, or `short`, and `action` defaults to `open`. Spot bots open with `BUY` and close with `CLOSE`. Futures symbols ending in `.P` (such as `BTCUSDT.P`) are also accepted.

## Good to know

- Your computer must be on and Alert2Trade must be running to receive new signals, closing signals, and time-limit closes. Closing the window leaves Alert2Trade running in the system tray.
- Alert2Trade keeps your computer from falling asleep on its own while it runs (you can turn this off in **Settings**). A laptop still sleeps when you close its lid. The **Help** page in the app shows the sleep settings for Windows, macOS, and Linux.
- The app is available in English, Spanish, Portuguese, Russian, and Turkish. Choose the language at the top of the setup wizard or in **Settings**.
- Stop-loss and take-profit orders sit on Binance and keep working even when Alert2Trade is closed.
- Alert2Trade only manages positions that it opened. Trades you place by hand on Binance are not touched.
- Do not trade the same coin and direction by hand while a bot is in a position.
- A free ngrok account includes 20,000 requests per month.
- If Binance does not answer an order request, Alert2Trade does not resend the order. It checks Binance to see what happened and alerts you if the result is unknown.
- Futures trading is off until you confirm the risk warning and enable it.

## Your keys and data

- Your Binance keys and service tokens are stored encrypted on this computer using your operating system's secure storage.
- With the generated key, the private key never leaves your computer. Your Binance API key is used only with Binance, your ngrok authtoken only with ngrok, and your bot token only with Telegram.
- Signals travel through ngrok or Telegram when you connect them.
- Alert2Trade collects no analytics.
- The app asks GitHub whether a newer version exists. Updates are only installed when you choose to update.

## Risk

- You can lose all your money, and losses can happen faster with leverage.
- Alert2Trade gives no financial advice.
- This software is provided "as is", with no warranty.
- You are responsible for following the laws of your country and Binance's terms.
- Try the Binance Demo account first before risking real money.

## Build from source

Requires Node.js 22.

```bash
npm ci        # install dependencies
npm start     # build and start the app
npm test      # run tests
npm run dist  # build installers
```

## License

Apache-2.0 (see [LICENSE](LICENSE)).

Alert2Trade is an independent project, not affiliated with or endorsed by Binance, TradingView, Telegram, or ngrok. Their names belong to their owners.
