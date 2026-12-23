import type { Translation } from './index.js';

export const es: Translation = {
  'Could not read Binance server time.': 'No se pudo leer la hora del servidor de Binance.',
  'Database is newer than this app version; update the app.':
    'La base de datos es más reciente que esta versión de la aplicación; actualiza la aplicación.',
  "Trade rejected: Daily loss limit reached (Today's loss: {0} USDT, Limit: {1} USDT). New positions can be opened tomorrow.":
    'Operación rechazada: se alcanzó el límite de pérdida diaria (pérdida de hoy: {0} USDT, límite: {1} USDT). Podrás abrir nuevas posiciones mañana.',
  'The app closed during processing; check your Binance account.':
    'La aplicación se cerró durante el procesamiento; revisa tu cuenta de Binance.',
  'Signal payload is too large.': 'El contenido de la señal es demasiado grande.',
  'Signal is not valid JSON.': 'La señal no es un JSON válido.',
  'Missing or invalid signal field: {0}.': 'Falta un campo en la señal o no es válido: {0}.',
  'Side is required for open signals.': 'La dirección es obligatoria para las señales de apertura.',
  'Signal arrived too late and was skipped ({0}s old).': 'La señal llegó demasiado tarde y se omitió ({0} s de retraso).',
  'Signal timestamp is in the future; check your computer clock.':
    'La marca de tiempo de la señal está en el futuro; comprueba el reloj de tu equipo.',
  'New trades are paused.': 'Las nuevas operaciones están pausadas.',
  'Futures trading is disabled; enable it in settings.':
    'Las operaciones de futuros están desactivadas; actívalas en Configuración.',
  'Spot bot cannot open with SELL; use close to sell.':
    'Un bot de spot no puede abrir con SELL; usa CLOSE para vender.',
  'The bot or its Binance account was changed; signal skipped.':
    'El bot o su cuenta de Binance cambiaron; señal omitida.',
  'Bot API key not found.': 'No se encontró la API Key del bot.',
  'API key is inactive.': 'La API Key está inactiva.',
  'Bot not found or disabled.': 'Bot no encontrado o desactivado.',
  'API key not found or does not belong to this user.': 'No se encontró la API Key o no pertenece a este usuario.',
  'API key not found.': 'No se encontró la API Key.',
  'Neither Spot nor Futures permissions have been defined for this API key.':
    'Esta API Key no tiene permisos definidos para spot ni para futuros.',
  'Balance could not be retrieved.. Spot: {0} | Futures: {1}':
    'No se pudo obtener el saldo. Spot: {0} | Futuros: {1}',
  'Futures permission has not been defined for this API key.':
    'No se ha definido el permiso de futuros para esta API Key.',
  'Open orders request failed: {0}': 'Error al consultar órdenes abiertas: {0}',
  'Open algo orders request failed: {0}': 'Error al consultar órdenes algorítmicas abiertas: {0}',
  'Position request failed: {0}': 'Error al consultar la posición: {0}',
  'Spot permission has not been defined for this API key.':
    'No se ha definido el permiso de spot para esta API Key.',
  'Open spot orders request failed: {0}': 'Error al consultar órdenes abiertas de spot: {0}',
  'Could not fetch live price: trade not opened.':
    'No se pudo obtener el precio en vivo: la operación no se abrió.',
  'Signal price ({0}) differs from live price ({1}) by more than {2}%: trade not opened.':
    'El precio de la señal ({0}) difiere del precio en vivo ({1}) en más de un {2}%: la operación no se abrió.',
  'No open position to close ({0}).': 'No hay ninguna posición abierta para cerrar ({0}).',
  'Trade rejected: signal is missing side (BUY or SELL).':
    'Operación rechazada: a la señal le falta la dirección (BUY o SELL).',
  'Could not read account position mode.': 'No se pudo leer el modo de posición de la cuenta.',
  'Trade rejected: Another open position exists for {0} (#{1} {2}); close it first.':
    'Operación rechazada: ya existe otra posición abierta para {0} (#{1} {2}); ciérrala primero.',
  'Trade rejected: An open position already exists for this symbol ({0} {1}) and DCA is not enabled.':
    'Operación rechazada: ya existe una posición abierta para este símbolo ({0} {1}) y DCA no está activado.',
  'Trade rejected: {0} position just closed; entry skipped.':
    'Operación rechazada: la posición de {0} acaba de cerrarse; entrada omitida.',
  'DCA rejected: Maximum total DCA budget reached ({0} / {1} USDT).':
    'DCA rechazado: se alcanzó el presupuesto total máximo de DCA ({0} / {1} USDT).',
  'DCA rejected: Maximum DCA order count reached (Current: {0}, Limit: {1}).':
    'DCA rechazado: se alcanzó el número máximo de órdenes DCA (actual: {0}, límite: {1}).',
  'Trade rejected: Maximum active API position limit reached (Current Open API: {0}, Limit: {1}).':
    'Operación rechazada: se alcanzó el límite máximo de posiciones activas por API (abiertas actualmente: {0}, límite: {1}).',
  'Trade rejected: Maximum active LONG position limit reached (Current Open LONG: {0}, Limit: {1}).':
    'Operación rechazada: se alcanzó el límite máximo de posiciones LONG activas (LONG abiertas actualmente: {0}, límite: {1}).',
  'Trade rejected: Maximum active SHORT position limit reached (Current Open SHORT: {0}, Limit: {1}).':
    'Operación rechazada: se alcanzó el límite máximo de posiciones SHORT activas (SHORT abiertas actualmente: {0}, límite: {1}).',
  'Trade rejected: Exceeds maximum total API budget limit (Current: {0} USDT, Added: {1} USDT, Limit: {2} USDT).':
    'Operación rechazada: supera el límite máximo de presupuesto total por API (actual: {0} USDT, añadido: {1} USDT, límite: {2} USDT).',
  'Trade rejected: Account already has a position for {0} not opened by this bot ({1}).':
    'Operación rechazada: la cuenta ya tiene una posición en {0} no abierta por este bot ({1}).',
  'Could not create position record; order not sent.':
    'No se pudo crear el registro de la posición; orden no enviada.',
  'Could not load position record; order not sent.':
    'No se pudo cargar el registro de la posición; orden no enviada.',
  'Could not read open orders.': 'No se pudieron leer las órdenes abiertas.',
  'Could not read exchange position ({0}).': 'No se pudo leer la posición en el exchange ({0}).',
  'Exchange position mode changed; could not read position.':
    'Cambió el modo de posición en el exchange; no se pudo leer la posición.',
  'Trade rejected: {0} has an open position with different leverage/margin settings; changing them would affect that position.':
    'Operación rechazada: {0} tiene una posición abierta con otra configuración de apalancamiento o margen; cambiarla afectaría a esa posición.',
  'Trade rejected: Could not set {0} leverage to {1}x {2} ({3}). Order not sent.':
    'Operación rechazada: no se pudo configurar el apalancamiento de {0} a {1}x {2} ({3}). Orden no enviada.',
  'Could not read order history.': 'No se pudo leer el historial de órdenes.',
  'Order history is too long to read.': 'El historial de órdenes es demasiado largo para leerlo.',
  'Filled order not visible on exchange ({0} #{1}).':
    'La orden ejecutada no aparece en el exchange ({0} #{1}).',
  'Could not cancel pending entry order for {0}.':
    'No se pudo cancelar la orden de entrada pendiente para {0}.',
  'Position is too small for a TP order.': 'La posición es demasiado pequeña para una orden de take-profit.',
  'Entry order status is still unknown; try again shortly.':
    'El estado de la orden de entrada aún es desconocido; inténtalo de nuevo en unos momentos.',
  'Position did not fully close (remaining {0}).':
    'La posición no se cerró por completo (restante: {0}).',
  'account already has a position not opened by this bot':
    'la cuenta ya tiene una posición no abierta por este bot',
  'API key not found; the position may still be open on the exchange.':
    'No se encontró la API Key; es posible que la posición siga abierta en el exchange.',
  '{0} order history is too long; could not compare.':
    'El historial de órdenes de {0} es demasiado largo; no se pudo comparar.',
  '{0} order history could not be read.': 'No se pudo leer el historial de órdenes de {0}.',
  'No coins left to sell; position record closed only.':
    'No quedan monedas por vender; solo se cerró el registro de la posición.',
  'Trade rejected: An open SPOT position already exists for this symbol ({0}) and DCA is not enabled.':
    'Operación rechazada: ya existe una posición spot abierta para este símbolo ({0}) y DCA no está activado.',
  'Trade rejected: Maximum active SPOT position limit reached (Current: {0}, Limit: {1}).':
    'Operación rechazada: se alcanzó el límite máximo de posiciones spot activas (actual: {0}, límite: {1}).',
  'Trade rejected: Maximum active SPOT (LONG) position limit reached (Current: {0}, Limit: {1}).':
    'Operación rechazada: se alcanzó el límite máximo de posiciones spot (LONG) activas (actual: {0}, límite: {1}).',
  'Trade rejected: Exceeds maximum total SPOT budget limit (Current: {0} USDT, Added: {1} USDT, Limit: {2} USDT).':
    'Operación rechazada: supera el límite máximo de presupuesto total de spot (actual: {0} USDT, añadido: {1} USDT, límite: {2} USDT).',
  'Trade rejected: the result of the previous buy order for {0} is not known yet.':
    'Operación rechazada: aún no se conoce el resultado de la orden de compra anterior para {0}.',
  'Entry order just partially filled; try closing again once the position updates.':
    'La orden de entrada acaba de ejecutarse parcialmente; intenta cerrar de nuevo cuando se actualice la posición.',
  'The result of the buy order is not known yet; try closing again in a few minutes.':
    'Aún no se conoce el resultado de la orden de compra; intenta cerrar de nuevo en unos minutos.',
  'Entry timeout reached; position closed in records because the API key was not found.':
    'Se alcanzó el tiempo límite de entrada; la posición se cerró en los registros porque no se encontró la API Key.',
  'Filled entry order not yet recorded; waiting for reconciliation.':
    'Orden de entrada ejecutada aún no registrada; esperando conciliación.',
  'Entry timeout reached; pending entry orders were canceled and the position was closed ({0} - {1}).':
    'Se alcanzó el tiempo límite de entrada; se cancelaron las órdenes de entrada pendientes y se cerró la posición ({0} - {1}).',
  'Close timeout reached; position closed in records only because the API key was not found.':
    'Se alcanzó el tiempo límite de cierre; la posición se cerró solo en los registros porque no se encontró la API Key.',
  'This position is no longer open (Current status: {0}).':
    'Esta posición ya no está abierta (estado actual: {0}).',
  'Position not found or does not belong to this user.':
    'Posición no encontrada o no pertenece a este usuario.',
  'Associated API key not found.': 'No se encontró la API Key asociada.',
  'No open futures position opened by the app for {0}.':
    'No hay ninguna posición abierta de futuros abierta por la aplicación para {0}.',
  'No open spot position opened by the app for {0}.':
    'No hay ninguna posición abierta de spot abierta por la aplicación para {0}.',
  'Windows did not confirm that the key was saved. Please try again.':
    'Windows no confirmó que la clave se haya guardado. Inténtalo de nuevo.',
  'Take profit and stop loss orders already on Binance keep working. New signals, closing signals and time limits do not work until you open Alert2Trade again.':
    'Las órdenes de take-profit y stop-loss que ya están en Binance siguen funcionando. Las nuevas señales, las señales de cierre y los límites de tiempo no funcionarán hasta que vuelvas a abrir Alert2Trade.',
  'Open Alert2Trade': 'Abrir Alert2Trade',
  'Binance does not recognise this key. Check that you copied it fully and chose the right account type.':
    'Binance no reconoce esta clave. Comprueba que la copiaste completa y que elegiste el tipo de cuenta correcto.',
  'Connect your Binance account first.': 'Conecta primero tu cuenta de Binance.',
  'This bot no longer exists.': 'Este bot ya no existe.',
  'Connection to Binance is down. Trying again.': 'Se perdió la conexión con Binance. Reintentando.',
  '{0} {1}: result unknown. Check your orders on Binance.':
    '{0} {1}: resultado desconocido. Revisa tus órdenes en Binance.',
  'This computer cannot store keys safely, so no key was created.':
    'Este equipo no puede guardar claves de forma segura, por lo que no se creó ninguna clave.',
  'Binance did not accept this key: {0}': 'Binance no aceptó esta clave: {0}',
  'This key can withdraw money. Turn off withdrawals for it on Binance, then try again.':
    'Esta clave puede retirar dinero. Desactiva los retiros en Binance y vuelve a intentarlo.',
  'This key cannot trade. Turn on spot or futures trading for it on Binance, then try again.':
    'Esta clave no puede operar. Activa las operaciones de spot o futuros en Binance y vuelve a intentarlo.',
  'This key cannot trade.': 'Esta clave no puede operar.',
  'Confirm that you want to trade with real money.': 'Confirma que quieres operar con dinero real.',
  'This computer cannot store keys safely, so the key was not saved.':
    'Este equipo no puede guardar claves de forma segura, por lo que la clave no se guardó.',
  'Accept the risk notice first.': 'Acepta primero el aviso de riesgo.',
  'Create a key first.': 'Crea primero una clave.',
  'Close the open positions first, then change the account.':
    'Cierra primero las posiciones abiertas y luego cambia la cuenta.',
  'Close the open positions first, then remove the account.':
    'Cierra primero las posiciones abiertas y luego quita la cuenta.',
  'The position could not be closed.': 'No se pudo cerrar la posición.',
  'Turn on futures first.': 'Activa primero futuros.',
  'Your Binance key is not allowed to trade futures.':
    'Tu clave de Binance no tiene permiso para operar futuros.',
  'Your Binance key is not allowed to trade spot.':
    'Tu clave de Binance no tiene permiso para operar spot.',
  'This bot has an open position. Close it before changing the market.':
    'Este bot tiene una posición abierta. Ciérrala antes de cambiar el mercado.',
  'A TradingView alert arrived but could not be used: {0} Copy the alert message again from the bot.':
    'Llegó una alerta de TradingView, pero no se pudo usar: {0} Vuelve a copiar el mensaje de alerta del bot.',
  'Not understood. Send for example: BUY ETH or CLOSE ETH':
    'No se entendió. Envía por ejemplo: BUY ETH o CLOSE ETH',
  'Not understood: "bot" with the bot name is missing.':
    'No se entendió: falta "bot" con el nombre del bot.',
  'No default bot is chosen. Choose one in Settings.':
    'No hay ningún bot predeterminado. Elige uno en Configuración.',
  '{0} is switched off.': '{0} está desactivado.',
  'Skipped: the same signal was already handled.': 'Omitida: esta misma señal ya se procesó.',
  'Not done: {0}': 'No completada: {0}',
  'Accept the futures risk notice first.': 'Acepta primero el aviso de riesgo de futuros.',
  'Your Binance key is not allowed to trade futures. Turn on futures for it on Binance and connect again.':
    'Tu clave de Binance no tiene permiso para operar futuros. Activa futuros en Binance y vuelve a conectarla.',
  'This setting is not available on this computer.': 'Este ajuste no está disponible en este equipo.',
  'This bot has an open position. Close it first.': 'Este bot tiene una posición abierta. Ciérrala primero.',
  'This computer cannot store keys safely, so the code was not saved.':
    'Este equipo no puede guardar claves de forma segura, por lo que el código no se guardó.',
  'Could not connect to ngrok.': 'No se pudo conectar con ngrok.',
  'TradingView is not connected yet.': 'TradingView aún no está conectado.',
  'The test did not arrive: {0}': 'La prueba no llegó: {0}',
  'This computer cannot store keys safely, so the token was not saved.':
    'Este equipo no puede guardar claves de forma segura, por lo que el token no se guardó.',
  'This does not look like a BotFather token.': 'Esto no parece un token de BotFather.',
  'Connect Telegram first.': 'Conecta Telegram primero.',
  'Alert2Trade is closing.': 'Alert2Trade se está cerrando.',
  'Invalid input.': 'Entrada no válida.',
  'Signal not done': 'Señal no completada',
  '{0} is not protected': '{0} no tiene protección',
  'The address answered ({0}), but the test did not reach this app.':
    'La dirección respondió ({0}), pero la prueba no llegó a esta aplicación.',
  'Telegram did not accept this token. Copy it again from BotFather.':
    'Telegram no aceptó este token. Vuelve a copiarlo desde BotFather.',
  'Another program is already using this Telegram bot. Create a separate bot for this app.':
    'Otro programa ya está usando este bot de Telegram. Crea un bot aparte para esta aplicación.',
  'Could not reach Telegram. Check your internet connection.':
    'No se pudo conectar con Telegram. Comprueba tu conexión a internet.',
  'Connected to Alert2Trade. Send a signal like: BUY ETH':
    'Conectado a Alert2Trade. Envía una señal como: BUY ETH',
  'The ngrok part of the app could not start on this computer.{0}':
    'El componente ngrok de la aplicación no pudo iniciarse en este equipo.{0}',
  'This ngrok account is already in use on another computer. Close it there first.':
    'Esta cuenta de ngrok ya está en uso en otro equipo. Ciérrala allí primero.',
  'ngrok reports that this address or the monthly free quota is in use. Check your ngrok dashboard.':
    'ngrok informa que esta dirección o la cuota mensual gratuita está en uso. Revisa tu panel de ngrok.',
  'ngrok did not accept this code. Copy it again from the ngrok page.':
    'ngrok no aceptó este código. Vuelve a copiarlo desde la página de ngrok.',
  'ngrok refused the connection.{0}': 'ngrok rechazó la conexión.{0}',
  'Could not reach ngrok. Check your internet connection; some office networks block it.{0}':
    'No se pudo conectar con ngrok. Comprueba tu conexión a internet; algunas redes de oficina lo bloquean.{0}',
  'Details: {0}': 'Detalles: {0}',
  '[SPOT] {0} setup failed: {1}': '[SPOT] Error al configurar {0}: {1}',
  '[FUTURES] {0}: {1}': '[FUTURES] {0}: {1}',
  '[SPOT] {0}': '[SPOT] {0}',
  'Invalid {0}.': '{0} no válido.',
  'Done: {0} with {1}': 'Listo: {0} con {1}',
  'There is no bot named "{0}".': 'No existe ningún bot llamado "{0}".',
  'There is more than one bot named "{0}".': 'Hay más de un bot llamado "{0}".',
  'Result unknown, check Binance: {0}': 'Resultado desconocido, revisa Binance: {0}',
  '{0} is not fully protected: {1} Check it on Binance.':
    '{0} no tiene protección completa: {1} Revísalo en Binance.',
  '{0} is not fully protected. Check it on Binance.':
    '{0} no tiene protección completa. Revísalo en Binance.',
  'A position is not protected': 'Una posición no tiene protección',
  '{0}: {1} Check it on Binance now.': '{0}: {1} Revísalo en Binance ahora.',
  '{0} closed': 'Posición {0} cerrada',
  'Result: {0} USDT': 'Resultado: {0} USDT',
  '{0} protection partially set.': 'Protección de {0} configurada parcialmente.',
  '1 position is still open.': '1 posición sigue abierta.',
  '{0} positions are still open.': '{0} posiciones siguen abiertas.',
  'Keep running': 'Seguir ejecutando',
  'Quit anyway': 'Salir de todas formas',
  'Quit': 'Salir',
  'Alert2Trade could not start': 'Alert2Trade no pudo iniciarse',
  'Take profit shares must add up to 100%.': 'Los porcentajes de take-profit deben sumar 100%.',
  'Break-even needs at least two take profits.':
    'El punto de equilibrio necesita al menos dos objetivos de take-profit.',
  'Futures take profit and trailing activation must be below 100%.': 'En futuros, la toma de ganancias y la activación del trailing stop deben ser inferiores al 100%.',
  'Trailing stop is available for futures only.': 'El trailing stop solo está disponible para futuros.',
  'This stop is too far for the chosen leverage: the position could be liquidated first.':
    'Este stop-loss está demasiado lejos para el apalancamiento elegido: la posición podría liquidarse antes.',
  'The stop loss must be below the current price ({0}).':
    'El stop-loss debe estar por debajo del precio actual ({0}).',
  'The stop loss must be above the current price ({0}).':
    'El stop-loss debe estar por encima del precio actual ({0}).',
  'Take profits must be above the current price ({0}).':
    'Los objetivos de take-profit deben estar por encima del precio actual ({0}).',
  'Take profits must be below the current price ({0}).':
    'Los objetivos de take-profit deben estar por debajo del precio actual ({0}).',
  'This stop is too far: the position would be liquidated first, at {0}.':
    'Este stop está demasiado lejos: la posición se liquidaría antes, en {0}.',
  'Each part must be worth at least {0} USDT. Use fewer or bigger parts.':
    'Cada parte debe valer al menos {0} USDT. Usa menos partes o partes más grandes.',
  'Nothing has been bought for this position yet.':
    'Todavía no se ha comprado nada para esta posición.',
  'An order of this position is being filled right now. Try again in a moment.':
    'Una orden de esta posición se está ejecutando ahora mismo. Inténtalo de nuevo en un momento.',
  'The position changed just now. Check it and try again.':
    'La posición acaba de cambiar. Revísala e inténtalo de nuevo.',
  'The position is not in enough profit yet to move the stop to the entry price.':
    'La posición aún no tiene suficiente ganancia para mover el stop al precio de entrada.',
  'Limit close orders are already waiting for more than the position has left. Cancel them first.':
    'Ya hay órdenes límite de cierre esperando por más de lo que queda de la posición. Cancélalas primero.',
  'The limit price must be above the current price ({0}). To sell now, use the market price.':
    'El precio límite debe estar por encima del precio actual ({0}). Para vender ahora, usa el precio de mercado.',
  'There is no stop loss on Binance for this position. Set it first.':
    'No hay stop loss en Binance para esta posición. Configúralo primero.',
  'This order is no longer open.': 'Esta orden ya no está abierta.',
  'This position is no longer open.': 'Esta posición ya no está abierta.',
  'The orders were not changed: {0}': 'Las órdenes no se cambiaron: {0}',
  'The orders could not be changed and the old ones could not be put back: {0} Check it on Binance now.':
    'No se pudieron cambiar las órdenes ni volver a colocar las anteriores: {0} Revísalo en Binance ahora.',
  'Stop loss set by you: {0}.': 'Stop-loss configurado por ti: {0}.',
  'Take profit set by you: {0} for {1}.': 'Take-profit configurado por ti: {0} para {1}.',
  'Take profits removed by you.': 'Objetivos de take-profit eliminados por ti.',
  'Limit close order placed: {0} for {1}.': 'Orden límite de cierre colocada: {0} para {1}.',
  'Limit close order canceled: {0}.': 'Orden límite de cierre cancelada: {0}.',
  'Entry shares must add up to 100%.': 'Las partes de la entrada deben sumar el 100%.',
  'Short positions are available for futures only.': 'Las posiciones short solo están disponibles en futuros.',
  'USDT.D protection is off for this bot.': 'La protección USDT.D está desactivada para este bot.',
  'Counted: {0} of {1} USDT.D alerts.': 'Contadas: {0} de {1} alertas USDT.D.',
  'USDT.D protection closed {0} positions.': 'La protección USDT.D cerró {0} posiciones.',
  'USDT.D protection could not close everything. {0}': 'La protección USDT.D no pudo cerrar todo. {0}',
  'Entry timeout reached; unfilled order canceled.': 'Se agotó el tiempo de entrada; se canceló la orden sin ejecutar.',
  'Binance does not know this symbol.': 'Binance no conoce este símbolo.',
};
