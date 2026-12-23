import type { Translation } from './index.js';

export const tr: Translation = {
  'Could not read Binance server time.': 'Binance sunucu saati okunamadı.',
  'Database is newer than this app version; update the app.':
    'Veritabanı bu uygulama sürümünden daha yeni; uygulamayı güncelleyin.',
  "Trade rejected: Daily loss limit reached (Today's loss: {0} USDT, Limit: {1} USDT). New positions can be opened tomorrow.":
    'İşlem reddedildi: Günlük zarar limitine ulaşıldı (Bugünkü zarar: {0} USDT, Limit: {1} USDT). Yeni pozisyonlar yarın açılabilir.',
  'The app closed during processing; check your Binance account.':
    'İşlem sırasında uygulama kapandı; Binance hesabınızı kontrol edin.',
  'Signal payload is too large.': 'Sinyal verisi çok büyük.',
  'Signal is not valid JSON.': 'Sinyal geçerli bir JSON değil.',
  'Missing or invalid signal field: {0}.': 'Eksik veya geçersiz sinyal alanı: {0}.',
  'Side is required for open signals.': 'Açılış sinyalleri için yön gereklidir.',
  'Signal arrived too late and was skipped ({0}s old).': 'Sinyal çok geç ulaştı ve atlandı ({0} sn gecikmeli).',
  'Signal timestamp is in the future; check your computer clock.':
    'Sinyal zaman damgası gelecekte görünüyor; bilgisayarınızın saatini kontrol edin.',
  'New trades are paused.': 'Yeni işlemler duraklatıldı.',
  'Futures trading is disabled; enable it in settings.': 'Futures işlemleri devre dışı; Ayarlar bölümünden etkinleştirin.',
  'Spot bot cannot open with SELL; use close to sell.':
    'Spot bot SELL ile pozisyon açamaz; satmak için CLOSE kullanın.',
  'The bot or its Binance account was changed; signal skipped.': 'Bot veya Binance hesabı değiştirildi; sinyal atlandı.',
  'Bot API key not found.': 'Bot API anahtarı bulunamadı.',
  'API key is inactive.': 'API anahtarı etkin değil.',
  'Bot not found or disabled.': 'Bot bulunamadı veya devre dışı.',
  'API key not found or does not belong to this user.': 'API anahtarı bulunamadı veya bu kullanıcıya ait değil.',
  'API key not found.': 'API anahtarı bulunamadı.',
  'Neither Spot nor Futures permissions have been defined for this API key.':
    'Bu API anahtarı için ne Spot ne de Futures izni tanımlanmamış.',
  'Balance could not be retrieved.. Spot: {0} | Futures: {1}': 'Bakiye alınamadı. Spot: {0} | Futures: {1}',
  'Futures permission has not been defined for this API key.': 'Bu API anahtarı için Futures izni tanımlanmamış.',
  'Open orders request failed: {0}': 'Açık emirler isteği başarısız oldu: {0}',
  'Open algo orders request failed: {0}': 'Açık algo emirleri isteği başarısız oldu: {0}',
  'Position request failed: {0}': 'Pozisyon isteği başarısız oldu: {0}',
  'Spot permission has not been defined for this API key.': 'Bu API anahtarı için Spot izni tanımlanmamış.',
  'Open spot orders request failed: {0}': 'Açık spot emirleri isteği başarısız oldu: {0}',
  'Could not fetch live price: trade not opened.': 'Canlı fiyat alınamadı: işlem açılmadı.',
  'Signal price ({0}) differs from live price ({1}) by more than {2}%: trade not opened.':
    'Sinyal fiyatı ({0}), canlı fiyattan ({1}) %{2} oranından fazla sapıyor: işlem açılmadı.',
  'No open position to close ({0}).': 'Kapatılacak açık pozisyon yok ({0}).',
  'Trade rejected: signal is missing side (BUY or SELL).': 'İşlem reddedildi: sinyalde yön (BUY veya SELL) eksik.',
  'Could not read account position mode.': 'Hesap pozisyon modu okunamadı.',
  'Trade rejected: Another open position exists for {0} (#{1} {2}); close it first.':
    'İşlem reddedildi: {0} için başka bir açık pozisyon var (#{1} {2}); önce onu kapatın.',
  'Trade rejected: An open position already exists for this symbol ({0} {1}) and DCA is not enabled.':
    'İşlem reddedildi: Bu sembol için zaten açık bir pozisyon var ({0} {1}) ve DCA etkin değil.',
  'Trade rejected: {0} position just closed; entry skipped.':
    'İşlem reddedildi: {0} pozisyonu az önce kapandı; giriş atlandı.',
  'DCA rejected: Maximum total DCA budget reached ({0} / {1} USDT).':
    'DCA reddedildi: En fazla toplam DCA bütçesine ulaşıldı ({0} / {1} USDT).',
  'DCA rejected: Maximum DCA order count reached (Current: {0}, Limit: {1}).':
    'DCA reddedildi: En fazla DCA emir sayısına ulaşıldı (Mevcut: {0}, Limit: {1}).',
  'Trade rejected: Maximum active API position limit reached (Current Open API: {0}, Limit: {1}).':
    'İşlem reddedildi: En fazla etkin API pozisyonu limitine ulaşıldı (Mevcut Açık API: {0}, Limit: {1}).',
  'Trade rejected: Maximum active LONG position limit reached (Current Open LONG: {0}, Limit: {1}).':
    'İşlem reddedildi: En fazla etkin LONG pozisyonu limitine ulaşıldı (Mevcut Açık LONG: {0}, Limit: {1}).',
  'Trade rejected: Maximum active SHORT position limit reached (Current Open SHORT: {0}, Limit: {1}).':
    'İşlem reddedildi: En fazla etkin SHORT pozisyonu limitine ulaşıldı (Mevcut Açık SHORT: {0}, Limit: {1}).',
  'Trade rejected: Exceeds maximum total API budget limit (Current: {0} USDT, Added: {1} USDT, Limit: {2} USDT).':
    'İşlem reddedildi: En fazla toplam API bütçe limitini aşıyor (Mevcut: {0} USDT, Eklenen: {1} USDT, Limit: {2} USDT).',
  'Trade rejected: Account already has a position for {0} not opened by this bot ({1}).':
    'İşlem reddedildi: Hesapta {0} için bu bot tarafından açılmamış bir pozisyon zaten var ({1}).',
  'Could not create position record; order not sent.': 'Pozisyon kaydı oluşturulamadı; emir gönderilmedi.',
  'Could not load position record; order not sent.': 'Pozisyon kaydı yüklenemedi; emir gönderilmedi.',
  'Could not read open orders.': 'Açık emirler okunamadı.',
  'Could not read exchange position ({0}).': 'Borsa pozisyonu okunamadı ({0}).',
  'Exchange position mode changed; could not read position.': 'Borsa pozisyon modu değişti; pozisyon okunamadı.',
  'Trade rejected: {0} has an open position with different leverage/margin settings; changing them would affect that position.':
    'İşlem reddedildi: {0} için farklı kaldıraç/marjin ayarlarına sahip açık bir pozisyon var; bunları değiştirmek o pozisyonu etkiler.',
  'Trade rejected: Could not set {0} leverage to {1}x {2} ({3}). Order not sent.':
    'İşlem reddedildi: {0} kaldıracı {1}x {2} olarak ayarlanamadı ({3}). Emir gönderilmedi.',
  'Could not read order history.': 'Emir geçmişi okunamadı.',
  'Order history is too long to read.': 'Emir geçmişi okunamayacak kadar uzun.',
  'Filled order not visible on exchange ({0} #{1}).': 'Gerçekleşen emir borsada görünmüyor ({0} #{1}).',
  'Could not cancel pending entry order for {0}.': '{0} için bekleyen giriş emri iptal edilemedi.',
  'Position is too small for a TP order.': 'Pozisyon, kâr al emri için çok küçük.',
  'Entry order status is still unknown; try again shortly.':
    'Giriş emrinin durumu hâlâ bilinmiyor; biraz sonra tekrar deneyin.',
  'Position did not fully close (remaining {0}).': 'Pozisyon tamamen kapanmadı (kalan {0}).',
  'account already has a position not opened by this bot':
    'hesapta bu bot tarafından açılmamış bir pozisyon zaten var',
  'API key not found; the position may still be open on the exchange.':
    'API anahtarı bulunamadı; pozisyon borsada hâlâ açık olabilir.',
  '{0} order history is too long; could not compare.': '{0} emir geçmişi çok uzun; karşılaştırılamadı.',
  '{0} order history could not be read.': '{0} emir geçmişi okunamadı.',
  'No coins left to sell; position record closed only.': 'Satılacak coin kalmadı; yalnızca pozisyon kaydı kapatıldı.',
  'Trade rejected: An open SPOT position already exists for this symbol ({0}) and DCA is not enabled.':
    'İşlem reddedildi: Bu sembol için zaten açık bir SPOT pozisyonu var ({0}) ve DCA etkin değil.',
  'Trade rejected: Maximum active SPOT position limit reached (Current: {0}, Limit: {1}).':
    'İşlem reddedildi: En fazla etkin SPOT pozisyonu limitine ulaşıldı (Mevcut: {0}, Limit: {1}).',
  'Trade rejected: Maximum active SPOT (LONG) position limit reached (Current: {0}, Limit: {1}).':
    'İşlem reddedildi: En fazla etkin SPOT (LONG) pozisyonu limitine ulaşıldı (Mevcut: {0}, Limit: {1}).',
  'Trade rejected: Exceeds maximum total SPOT budget limit (Current: {0} USDT, Added: {1} USDT, Limit: {2} USDT).':
    'İşlem reddedildi: En fazla toplam SPOT bütçe limitini aşıyor (Mevcut: {0} USDT, Eklenen: {1} USDT, Limit: {2} USDT).',
  'Trade rejected: the result of the previous buy order for {0} is not known yet.':
    'İşlem reddedildi: {0} için önceki alış emrinin sonucu henüz bilinmiyor.',
  'Entry order just partially filled; try closing again once the position updates.':
    'Giriş emri az önce kısmen gerçekleşti; pozisyon güncellendikten sonra tekrar kapatmayı deneyin.',
  'The result of the buy order is not known yet; try closing again in a few minutes.':
    'Alış emrinin sonucu henüz bilinmiyor; birkaç dakika sonra tekrar kapatmayı deneyin.',
  'Entry timeout reached; position closed in records because the API key was not found.':
    'Giriş zaman aşımına ulaşıldı; API anahtarı bulunamadığı için pozisyon kayıtlarda kapatıldı.',
  'Filled entry order not yet recorded; waiting for reconciliation.':
    'Gerçekleşen giriş emri henüz kaydedilmedi; mutabakat bekleniyor.',
  'Entry timeout reached; pending entry orders were canceled and the position was closed ({0} - {1}).':
    'Giriş zaman aşımına ulaşıldı; bekleyen giriş emirleri iptal edildi ve pozisyon kapatıldı ({0} - {1}).',
  'Close timeout reached; position closed in records only because the API key was not found.':
    'Kapanış zaman aşımına ulaşıldı; API anahtarı bulunamadığı için pozisyon yalnızca kayıtlarda kapatıldı.',
  'This position is no longer open (Current status: {0}).': 'Bu pozisyon artık açık değil (Mevcut durum: {0}).',
  'Position not found or does not belong to this user.': 'Pozisyon bulunamadı veya bu kullanıcıya ait değil.',
  'Associated API key not found.': 'İlişkili API anahtarı bulunamadı.',
  'No open futures position opened by the app for {0}.':
    '{0} için uygulama tarafından açılmış açık bir futures pozisyonu yok.',
  'No open spot position opened by the app for {0}.':
    '{0} için uygulama tarafından açılmış açık bir spot pozisyonu yok.',
  'Windows did not confirm that the key was saved. Please try again.':
    'Windows, anahtarın kaydedildiğini onaylamadı. Lütfen tekrar deneyin.',
  'Take profit and stop loss orders already on Binance keep working. New signals, closing signals and time limits do not work until you open Alert2Trade again.':
    "Binance üzerinde halihazırda bulunan kâr al ve stop-loss emirleri çalışmaya devam eder. Alert2Trade'i yeniden açana kadar yeni sinyaller, kapatma sinyalleri ve süre limitleri çalışmaz.",
  'Open Alert2Trade': "Alert2Trade'i aç",
  'Binance does not recognise this key. Check that you copied it fully and chose the right account type.':
    'Binance bu anahtarı tanımıyor. Tamamını kopyaladığınızdan ve doğru hesap türünü seçtiğinizden emin olun.',
  'Connect your Binance account first.': 'Önce Binance hesabınızı bağlayın.',
  'This bot no longer exists.': 'Bu bot artık mevcut değil.',
  'Connection to Binance is down. Trying again.': 'Binance bağlantısı kesildi. Tekrar deneniyor.',
  '{0} {1}: result unknown. Check your orders on Binance.':
    '{0} {1}: sonuç bilinmiyor. Binance üzerindeki emirlerinizi kontrol edin.',
  'This computer cannot store keys safely, so no key was created.':
    'Bu bilgisayar anahtarları güvenli bir şekilde saklayamıyor, bu nedenle anahtar oluşturulmadı.',
  'Binance did not accept this key: {0}': 'Binance bu anahtarı kabul etmedi: {0}',
  'This key can withdraw money. Turn off withdrawals for it on Binance, then try again.':
    'Bu anahtar para çekme yetkisine sahip. Binance üzerinde bu anahtarın Withdrawals (para çekme) yetkisini kapatın ve tekrar deneyin.',
  'This key cannot trade. Turn on spot or futures trading for it on Binance, then try again.':
    'Bu anahtar işlem yapamıyor. Binance üzerinde bu anahtar için Spot veya Futures yetkisini açın ve tekrar deneyin.',
  'This key cannot trade.': 'Bu anahtar işlem yapamıyor.',
  'Confirm that you want to trade with real money.': 'Gerçek para ile işlem yapmak istediğinizi onaylayın.',
  'This computer cannot store keys safely, so the key was not saved.':
    'Bu bilgisayar anahtarları güvenli bir şekilde saklayamıyor, bu nedenle anahtar kaydedilmedi.',
  'Accept the risk notice first.': 'Önce risk bildirimini kabul edin.',
  'Create a key first.': 'Önce bir anahtar oluşturun.',
  'Close the open positions first, then change the account.': 'Önce açık pozisyonları kapatın, ardından hesabı değiştirin.',
  'Close the open positions first, then remove the account.': 'Önce açık pozisyonları kapatın, ardından hesabı kaldırın.',
  'The position could not be closed.': 'Pozisyon kapatılamadı.',
  'Turn on futures first.': 'Önce futures işlemlerini açın.',
  'Your Binance key is not allowed to trade futures.': 'Binance anahtarınızın futures işlemi yapma yetkisi yok.',
  'Your Binance key is not allowed to trade spot.': 'Binance anahtarınızın spot işlemi yapma yetkisi yok.',
  'This bot has an open position. Close it before changing the market.':
    'Bu botun açık bir pozisyonu var. Piyasayı değiştirmeden önce kapatın.',
  'A TradingView alert arrived but could not be used: {0} Copy the alert message again from the bot.':
    'Bir TradingView alarmı geldi ancak kullanılamadı: {0} Alarm mesajını bottan tekrar kopyalayın.',
  'Not understood. Send for example: BUY ETH or CLOSE ETH':
    'Anlaşılamadı. Örneğin şunu gönderin: BUY ETH veya CLOSE ETH',
  'Not understood: "bot" with the bot name is missing.': 'Anlaşılamadı: bot adıyla birlikte "bot" alanı eksik.',
  'No default bot is chosen. Choose one in Settings.': 'Varsayılan bot seçilmemiş. Ayarlar bölümünden bir tane seçin.',
  '{0} is switched off.': '{0} kapalı.',
  'Skipped: the same signal was already handled.': 'Atlandı: aynı sinyal daha önce işlendi.',
  'Not done: {0}': 'Yapılamadı: {0}',
  'Accept the futures risk notice first.': 'Önce futures risk bildirimini kabul edin.',
  'Your Binance key is not allowed to trade futures. Turn on futures for it on Binance and connect again.':
    'Binance anahtarınızın futures işlemi yapma yetkisi yok. Binance üzerinde bu anahtar için Futures yetkisini açın ve yeniden bağlanın.',
  'This setting is not available on this computer.': 'Bu ayar bu bilgisayarda kullanılamıyor.',
  'This bot has an open position. Close it first.': 'Bu botun açık bir pozisyonu var. Önce kapatın.',
  'This computer cannot store keys safely, so the code was not saved.':
    'Bu bilgisayar anahtarları güvenli bir şekilde saklayamıyor, bu nedenle kod kaydedilmedi.',
  'Could not connect to ngrok.': 'ngrok bağlantısı kurulamadı.',
  'TradingView is not connected yet.': 'TradingView henüz bağlı değil.',
  'The test did not arrive: {0}': 'Test ulaşmadı: {0}',
  'This computer cannot store keys safely, so the token was not saved.':
    'Bu bilgisayar anahtarları güvenli bir şekilde saklayamıyor, bu nedenle token kaydedilmedi.',
  'This does not look like a BotFather token.': 'Bu bir BotFather tokenına benzemiyor.',
  'Connect Telegram first.': "Önce Telegram'ı bağlayın.",
  'Alert2Trade is closing.': 'Alert2Trade kapanıyor.',
  'Invalid input.': 'Geçersiz giriş.',
  'Signal not done': 'Sinyal işlenemedi',
  '{0} is not protected': '{0} korunmuyor',
  'The address answered ({0}), but the test did not reach this app.':
    'Adres yanıt verdi ({0}), ancak test bu uygulamaya ulaşmadı.',
  'Telegram did not accept this token. Copy it again from BotFather.':
    "Telegram bu tokenı kabul etmedi. BotFather'dan tekrar kopyalayın.",
  'Another program is already using this Telegram bot. Create a separate bot for this app.':
    'Başka bir program bu Telegram botunu zaten kullanıyor. Bu uygulama için ayrı bir bot oluşturun.',
  'Could not reach Telegram. Check your internet connection.': "Telegram'a ulaşılamadı. İnternet bağlantınızı kontrol edin.",
  'Connected to Alert2Trade. Send a signal like: BUY ETH':
    "Alert2Trade'e bağlandı. Şöyle bir sinyal gönderin: BUY ETH",
  'The ngrok part of the app could not start on this computer.{0}':
    'Uygulamanın ngrok bölümü bu bilgisayarda başlatılamadı.{0}',
  'This ngrok account is already in use on another computer. Close it there first.':
    'Bu ngrok hesabı başka bir bilgisayarda zaten kullanılıyor. Önce orada kapatın.',
  'ngrok reports that this address or the monthly free quota is in use. Check your ngrok dashboard.':
    'ngrok bu adresin veya aylık ücretsiz kotanın kullanıldığını bildiriyor. ngrok panelinizi kontrol edin.',
  'ngrok did not accept this code. Copy it again from the ngrok page.':
    'ngrok bu kodu kabul etmedi. ngrok sayfasından tekrar kopyalayın.',
  'ngrok refused the connection.{0}': 'ngrok bağlantıyı reddetti.{0}',
  'Could not reach ngrok. Check your internet connection; some office networks block it.{0}':
    "ngrok'a ulaşılamadı. İnternet bağlantınızı kontrol edin; bazı ofis ağları bunu engeller.{0}",
  'Details: {0}': 'Ayrıntılar: {0}',
  '[SPOT] {0} setup failed: {1}': '[SPOT] {0} kurulumu başarısız: {1}',
  '[FUTURES] {0}: {1}': '[FUTURES] {0}: {1}',
  '[SPOT] {0}': '[SPOT] {0}',
  'Invalid {0}.': 'Geçersiz {0}.',
  'Done: {0} with {1}': 'Tamamlandı: {1} ile {0}',
  'There is no bot named "{0}".': '"{0}" adlı bir bot yok.',
  'There is more than one bot named "{0}".': '"{0}" adlı birden fazla bot var.',
  'Result unknown, check Binance: {0}': "Sonuç bilinmiyor, Binance'i kontrol edin: {0}",
  '{0} is not fully protected: {1} Check it on Binance.':
    '{0} tam olarak korunmuyor: {1} Binance üzerinden kontrol edin.',
  '{0} is not fully protected. Check it on Binance.': '{0} tam olarak korunmuyor. Binance üzerinden kontrol edin.',
  'A position is not protected': 'Bir pozisyon korunmuyor',
  '{0}: {1} Check it on Binance now.': '{0}: {1} Hemen Binance üzerinden kontrol edin.',
  '{0} closed': '{0} kapatıldı',
  'Result: {0} USDT': 'Sonuç: {0} USDT',
  '{0} protection partially set.': '{0} koruması kısmen ayarlandı.',
  '1 position is still open.': '1 pozisyon hâlâ açık.',
  '{0} positions are still open.': '{0} pozisyon hâlâ açık.',
  'Keep running': 'Çalışmaya devam et',
  'Quit anyway': 'Yine de çık',
  Quit: 'Çıkış',
  'Alert2Trade could not start': 'Alert2Trade başlatılamadı',
  'Take profit shares must add up to 100%.': 'Kâr al paylarının toplamı %100 olmalıdır.',
  'Break-even needs at least two take profits.': 'Başabaş özelliği en az iki kâr al hedefi gerektirir.',
  'Futures take profit and trailing activation must be below 100%.': 'Vadeli işlemlerde kâr alma ve izleyen stop etkinleştirme oranları %100 altında olmalıdır.',
  'Trailing stop is available for futures only.': 'İzleyen stop yalnızca futures işlemlerde kullanılabilir.',
  'This stop is too far for the chosen leverage: the position could be liquidated first.':
    'Bu stop-loss seçilen kaldıraç için çok uzak: pozisyon bundan önce likide olabilir.',
  'The stop loss must be below the current price ({0}).':
    'Zarar durdur (SL) güncel fiyatın ({0}) altında olmalıdır.',
  'The stop loss must be above the current price ({0}).':
    'Zarar durdur (SL) güncel fiyatın ({0}) üstünde olmalıdır.',
  'Take profits must be above the current price ({0}).':
    'Kâr al (TP) hedefleri güncel fiyatın ({0}) üstünde olmalıdır.',
  'Take profits must be below the current price ({0}).':
    'Kâr al (TP) hedefleri güncel fiyatın ({0}) altında olmalıdır.',
  'This stop is too far: the position would be liquidated first, at {0}.':
    'Bu zarar durdur çok uzak: pozisyon daha önce, {0} fiyatında likide olur.',
  'Each part must be worth at least {0} USDT. Use fewer or bigger parts.':
    'Her parça en az {0} USDT değerinde olmalıdır. Daha az veya daha büyük parçalar kullanın.',
  'Nothing has been bought for this position yet.': 'Bu pozisyon için henüz bir alım yapılmadı.',
  'An order of this position is being filled right now. Try again in a moment.':
    'Bu pozisyonun bir emri şu anda gerçekleşiyor. Biraz sonra tekrar deneyin.',
  'The position changed just now. Check it and try again.':
    'Pozisyon az önce değişti. Kontrol edip tekrar deneyin.',
  'The position is not in enough profit yet to move the stop to the entry price.':
    'Zarar durdur emrini giriş fiyatına taşımak için pozisyon henüz yeterli kârda değil.',
  'Limit close orders are already waiting for more than the position has left. Cancel them first.':
    'Bekleyen limit kapatma emirleri pozisyonda kalandan daha fazla. Önce onları iptal edin.',
  'The limit price must be above the current price ({0}). To sell now, use the market price.':
    'Limit fiyat güncel fiyatın ({0}) üstünde olmalıdır. Şimdi satmak için piyasa fiyatını kullanın.',
  'There is no stop loss on Binance for this position. Set it first.':
    "Bu pozisyon için Binance'te zarar durdur (SL) emri yok. Önce onu koyun.",
  'This order is no longer open.': 'Bu emir artık açık değil.',
  'This position is no longer open.': 'Bu pozisyon artık açık değil.',
  'The orders were not changed: {0}': 'Emirler değiştirilmedi: {0}',
  'The orders could not be changed and the old ones could not be put back: {0} Check it on Binance now.':
    'Emirler değiştirilemedi ve eskileri geri konulamadı: {0} Hemen Binance üzerinden kontrol edin.',
  'Stop loss set by you: {0}.': 'Zarar durdur (SL) emrini siz ayarladınız: {0}.',
  'Take profit set by you: {0} for {1}.': 'Kâr al (TP) emrini siz ayarladınız: {1} için {0}.',
  'Take profits removed by you.': 'Kâr al (TP) emirlerini siz kaldırdınız.',
  'Limit close order placed: {0} for {1}.': 'Limit kapatma emri verildi: {1} için {0}.',
  'Limit close order canceled: {0}.': 'Limit kapatma emri iptal edildi: {0}.',
  'Entry shares must add up to 100%.': 'Giriş payları toplamda %100 olmalıdır.',
  'Short positions are available for futures only.': 'Short pozisyonlar yalnızca futures için kullanılabilir.',
  'USDT.D protection is off for this bot.': 'Bu bot için USDT.D koruması kapalı.',
  'Counted: {0} of {1} USDT.D alerts.': 'Sayıldı: {1} USDT.D alarmından {0} tanesi geldi.',
  'USDT.D protection closed {0} positions.': 'USDT.D koruması {0} pozisyon kapattı.',
  'USDT.D protection could not close everything. {0}': 'USDT.D koruması hepsini kapatamadı. {0}',
  'Entry timeout reached; unfilled order canceled.': 'Giriş süresi doldu; dolmayan emir iptal edildi.',
  'Binance does not know this symbol.': 'Binance bu sembolü tanımıyor.',
};
