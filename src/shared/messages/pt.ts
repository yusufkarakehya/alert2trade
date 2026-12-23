import type { Translation } from './index.js';

export const pt: Translation = {
  'Could not read Binance server time.': 'Não foi possível ler a hora do servidor da Binance.',
  'Database is newer than this app version; update the app.': 'O banco de dados é mais recente que esta versão do aplicativo; atualize o aplicativo.',
  "Trade rejected: Daily loss limit reached (Today's loss: {0} USDT, Limit: {1} USDT). New positions can be opened tomorrow.":
    'Operação rejeitada: limite de perda diária atingido (Perda de hoje: {0} USDT, Limite: {1} USDT). Novas posições poderão ser abertas amanhã.',
  'The app closed during processing; check your Binance account.':
    'O aplicativo fechou durante o processamento; verifique sua conta na Binance.',
  'Signal payload is too large.': 'Os dados do sinal são grandes demais.',
  'Signal is not valid JSON.': 'O sinal não é um JSON válido.',
  'Missing or invalid signal field: {0}.': 'Campo do sinal ausente ou inválido: {0}.',
  'Side is required for open signals.': 'O lado da operação é obrigatório para sinais de abertura.',
  'Signal arrived too late and was skipped ({0}s old).': 'O sinal chegou tarde demais e foi ignorado ({0}s de atraso).',
  'Signal timestamp is in the future; check your computer clock.':
    'A data/hora do sinal está no futuro; verifique o relógio do seu computador.',
  'New trades are paused.': 'Novas operações estão pausadas.',
  'Futures trading is disabled; enable it in settings.': 'Operações em futuros estão desativadas; ative em Configurações.',
  'Spot bot cannot open with SELL; use close to sell.': 'Um bot spot não pode abrir com SELL; use CLOSE para vender.',
  'The bot or its Binance account was changed; signal skipped.': 'O bot ou a conta da Binance dele foi alterado; sinal ignorado.',
  'Bot API key not found.': 'API Key do bot não encontrada.',
  'API key is inactive.': 'A API Key está inativa.',
  'Bot not found or disabled.': 'Bot não encontrado ou desativado.',
  'API key not found or does not belong to this user.': 'API Key não encontrada ou não pertence a este usuário.',
  'API key not found.': 'API Key não encontrada.',
  'Neither Spot nor Futures permissions have been defined for this API key.':
    'Nem a permissão de Spot nem a de Futures foi definida para esta API Key.',
  'Balance could not be retrieved.. Spot: {0} | Futures: {1}': 'Não foi possível obter o saldo. Spot: {0} | Futuros: {1}',
  'Futures permission has not been defined for this API key.': 'A permissão de Futures não foi definida para esta API Key.',
  'Open orders request failed: {0}': 'Falha ao consultar ordens abertas: {0}',
  'Open algo orders request failed: {0}': 'Falha ao consultar ordens algorítmicas abertas: {0}',
  'Position request failed: {0}': 'Falha ao consultar posições: {0}',
  'Spot permission has not been defined for this API key.': 'A permissão de Spot não foi definida para esta API Key.',
  'Open spot orders request failed: {0}': 'Falha ao consultar ordens spot abertas: {0}',
  'Could not fetch live price: trade not opened.': 'Não foi possível obter o preço ao vivo: operação não aberta.',
  'Signal price ({0}) differs from live price ({1}) by more than {2}%: trade not opened.':
    'O preço do sinal ({0}) difere do preço ao vivo ({1}) em mais de {2}%: operação não aberta.',
  'No open position to close ({0}).': 'Nenhuma posição aberta para fechar ({0}).',
  'Trade rejected: signal is missing side (BUY or SELL).': 'Operação rejeitada: falta o lado no sinal (BUY ou SELL).',
  'Could not read account position mode.': 'Não foi possível ler o modo de posição da conta.',
  'Trade rejected: Another open position exists for {0} (#{1} {2}); close it first.':
    'Operação rejeitada: já existe outra posição aberta para {0} (#{1} {2}); feche-a primeiro.',
  'Trade rejected: An open position already exists for this symbol ({0} {1}) and DCA is not enabled.':
    'Operação rejeitada: já existe uma posição aberta para este par ({0} {1}) e o DCA não está ativado.',
  'Trade rejected: {0} position just closed; entry skipped.':
    'Operação rejeitada: a posição em {0} acabou de ser fechada; entrada ignorada.',
  'DCA rejected: Maximum total DCA budget reached ({0} / {1} USDT).':
    'DCA rejeitado: orçamento máximo total de DCA atingido ({0} / {1} USDT).',
  'DCA rejected: Maximum DCA order count reached (Current: {0}, Limit: {1}).':
    'DCA rejeitado: número máximo de ordens DCA atingido (Atual: {0}, Limite: {1}).',
  'Trade rejected: Maximum active API position limit reached (Current Open API: {0}, Limit: {1}).':
    'Operação rejeitada: limite máximo de posições ativas via API atingido (Abertas via API: {0}, Limite: {1}).',
  'Trade rejected: Maximum active LONG position limit reached (Current Open LONG: {0}, Limit: {1}).':
    'Operação rejeitada: limite máximo de posições LONG ativas atingido (LONG abertas: {0}, Limite: {1}).',
  'Trade rejected: Maximum active SHORT position limit reached (Current Open SHORT: {0}, Limit: {1}).':
    'Operação rejeitada: limite máximo de posições SHORT ativas atingido (SHORT abertas: {0}, Limite: {1}).',
  'Trade rejected: Exceeds maximum total API budget limit (Current: {0} USDT, Added: {1} USDT, Limit: {2} USDT).':
    'Operação rejeitada: excede o orçamento máximo total via API (Atual: {0} USDT, Adicionado: {1} USDT, Limite: {2} USDT).',
  'Trade rejected: Account already has a position for {0} not opened by this bot ({1}).':
    'Operação rejeitada: a conta já tem uma posição em {0} que não foi aberta por este bot ({1}).',
  'Could not create position record; order not sent.':
    'Não foi possível criar o registro da posição; ordem não enviada.',
  'Could not load position record; order not sent.':
    'Não foi possível carregar o registro da posição; ordem não enviada.',
  'Could not read open orders.': 'Não foi possível ler as ordens abertas.',
  'Could not read exchange position ({0}).': 'Não foi possível ler a posição na corretora ({0}).',
  'Exchange position mode changed; could not read position.':
    'O modo de posição na corretora mudou; não foi possível ler a posição.',
  'Trade rejected: {0} has an open position with different leverage/margin settings; changing them would affect that position.':
    'Operação rejeitada: {0} tem uma posição aberta com configurações diferentes de alavancagem/margem; alterá-las afetaria essa posição.',
  'Trade rejected: Could not set {0} leverage to {1}x {2} ({3}). Order not sent.':
    'Operação rejeitada: não foi possível definir a alavancagem de {0} para {1}x {2} ({3}). Ordem não enviada.',
  'Could not read order history.': 'Não foi possível ler o histórico de ordens.',
  'Order history is too long to read.': 'O histórico de ordens é longo demais para ser lido.',
  'Filled order not visible on exchange ({0} #{1}).': 'Ordem executada não está visível na corretora ({0} #{1}).',
  'Could not cancel pending entry order for {0}.': 'Não foi possível cancelar a ordem de entrada pendente para {0}.',
  'Position is too small for a TP order.': 'A posição é pequena demais para uma ordem de take-profit.',
  'Entry order status is still unknown; try again shortly.':
    'O status da ordem de entrada ainda é desconhecido; tente novamente em instantes.',
  'Position did not fully close (remaining {0}).': 'A posição não foi totalmente fechada (restante: {0}).',
  'account already has a position not opened by this bot': 'a conta já tem uma posição que não foi aberta por este bot',
  'API key not found; the position may still be open on the exchange.':
    'API Key não encontrada; a posição ainda pode estar aberta na corretora.',
  '{0} order history is too long; could not compare.':
    'O histórico de ordens de {0} é longo demais; não foi possível comparar.',
  '{0} order history could not be read.': 'Não foi possível ler o histórico de ordens de {0}.',
  'No coins left to sell; position record closed only.':
    'Não há moedas restantes para vender; apenas o registro da posição foi fechado.',
  'Trade rejected: An open SPOT position already exists for this symbol ({0}) and DCA is not enabled.':
    'Operação rejeitada: já existe uma posição spot aberta para este par ({0}) e o DCA não está ativado.',
  'Trade rejected: Maximum active SPOT position limit reached (Current: {0}, Limit: {1}).':
    'Operação rejeitada: limite máximo de posições spot ativas atingido (Atual: {0}, Limite: {1}).',
  'Trade rejected: Maximum active SPOT (LONG) position limit reached (Current: {0}, Limit: {1}).':
    'Operação rejeitada: limite máximo de posições spot (LONG) ativas atingido (Atual: {0}, Limite: {1}).',
  'Trade rejected: Exceeds maximum total SPOT budget limit (Current: {0} USDT, Added: {1} USDT, Limit: {2} USDT).':
    'Operação rejeitada: excede o orçamento máximo total de spot (Atual: {0} USDT, Adicionado: {1} USDT, Limite: {2} USDT).',
  'Trade rejected: the result of the previous buy order for {0} is not known yet.':
    'Operação rejeitada: o resultado da ordem de compra anterior para {0} ainda é desconhecido.',
  'Entry order just partially filled; try closing again once the position updates.':
    'A ordem de entrada acabou de ser executada parcialmente; tente fechar novamente assim que a posição atualizar.',
  'The result of the buy order is not known yet; try closing again in a few minutes.':
    'O resultado da ordem de compra ainda é desconhecido; tente fechar novamente em alguns minutos.',
  'Entry timeout reached; position closed in records because the API key was not found.':
    'Tempo limite de entrada atingido; posição fechada apenas nos registros porque a API Key não foi encontrada.',
  'Filled entry order not yet recorded; waiting for reconciliation.':
    'Ordem de entrada executada ainda não registrada; aguardando conciliação.',
  'Entry timeout reached; pending entry orders were canceled and the position was closed ({0} - {1}).':
    'Tempo limite de entrada atingido; as ordens de entrada pendentes foram canceladas e a posição foi fechada ({0} - {1}).',
  'Close timeout reached; position closed in records only because the API key was not found.':
    'Tempo limite de fechamento atingido; posição fechada apenas nos registros porque a API Key não foi encontrada.',
  'This position is no longer open (Current status: {0}).': 'Esta posição não está mais aberta (Status atual: {0}).',
  'Position not found or does not belong to this user.': 'Posição não encontrada ou não pertence a este usuário.',
  'Associated API key not found.': 'API Key associada não encontrada.',
  'No open futures position opened by the app for {0}.': 'Nenhuma posição de futuros aberta pelo aplicativo para {0}.',
  'No open spot position opened by the app for {0}.': 'Nenhuma posição spot aberta pelo aplicativo para {0}.',
  'Windows did not confirm that the key was saved. Please try again.':
    'O Windows não confirmou que a chave foi salva. Tente novamente.',
  'Take profit and stop loss orders already on Binance keep working. New signals, closing signals and time limits do not work until you open Alert2Trade again.':
    'As ordens de take-profit e stop-loss que já estão na Binance continuam funcionando. Novos sinais, sinais de fechamento e limites de tempo não funcionam até você abrir o Alert2Trade novamente.',
  'Open Alert2Trade': 'Abrir Alert2Trade',
  'Binance does not recognise this key. Check that you copied it fully and chose the right account type.':
    'A Binance não reconhece esta chave. Verifique se você a copiou por completo e escolheu o tipo de conta certo.',
  'Connect your Binance account first.': 'Conecte sua conta da Binance primeiro.',
  'This bot no longer exists.': 'Este bot não existe mais.',
  'Connection to Binance is down. Trying again.': 'A conexão com a Binance caiu. Tentando novamente.',
  '{0} {1}: result unknown. Check your orders on Binance.': '{0} {1}: resultado desconhecido. Verifique suas ordens na Binance.',
  'This computer cannot store keys safely, so no key was created.':
    'Este computador não consegue armazenar chaves com segurança, portanto nenhuma chave foi criada.',
  'Binance did not accept this key: {0}': 'A Binance não aceitou esta chave: {0}',
  'This key can withdraw money. Turn off withdrawals for it on Binance, then try again.':
    'Esta chave tem permissão para sacar dinheiro. Desative Withdrawals (saques) para ela na Binance e tente novamente.',
  'This key cannot trade. Turn on spot or futures trading for it on Binance, then try again.':
    'Esta chave não pode operar. Ative as permissões de Spot ou Futures para ela na Binance e tente novamente.',
  'This key cannot trade.': 'Esta chave não pode operar.',
  'Confirm that you want to trade with real money.': 'Confirme que você deseja operar com dinheiro real.',
  'This computer cannot store keys safely, so the key was not saved.':
    'Este computador não consegue armazenar chaves com segurança, portanto a chave não foi salva.',
  'Accept the risk notice first.': 'Aceite o aviso de risco primeiro.',
  'Create a key first.': 'Crie uma chave primeiro.',
  'Close the open positions first, then change the account.': 'Feche as posições abertas primeiro e depois troque a conta.',
  'Close the open positions first, then remove the account.': 'Feche as posições abertas primeiro e depois remova a conta.',
  'The position could not be closed.': 'Não foi possível fechar a posição.',
  'Turn on futures first.': 'Ative futuros primeiro.',
  'Your Binance key is not allowed to trade futures.': 'Sua chave da Binance não tem permissão para operar futuros.',
  'Your Binance key is not allowed to trade spot.': 'Sua chave da Binance não tem permissão para operar spot.',
  'This bot has an open position. Close it before changing the market.':
    'Este bot tem uma posição aberta. Feche-a antes de mudar o mercado.',
  'A TradingView alert arrived but could not be used: {0} Copy the alert message again from the bot.':
    'Um alerta do TradingView chegou, mas não pôde ser usado: {0} Copie a mensagem de alerta novamente no bot.',
  'Not understood. Send for example: BUY ETH or CLOSE ETH': 'Não entendido. Envie, por exemplo: BUY ETH ou CLOSE ETH',
  'Not understood: "bot" with the bot name is missing.': 'Não entendido: falta "bot" com o nome do bot.',
  'No default bot is chosen. Choose one in Settings.': 'Nenhum bot padrão selecionado. Escolha um em Configurações.',
  '{0} is switched off.': '{0} está desativado.',
  'Skipped: the same signal was already handled.': 'Ignorado: o mesmo sinal já foi processado.',
  'Not done: {0}': 'Não concluído: {0}',
  'Accept the futures risk notice first.': 'Aceite o aviso de risco de futuros primeiro.',
  'Your Binance key is not allowed to trade futures. Turn on futures for it on Binance and connect again.':
    'Sua chave da Binance não tem permissão para operar futuros. Ative Futures para ela na Binance e conecte novamente.',
  'This setting is not available on this computer.': 'Esta configuração não está disponível neste computador.',
  'This bot has an open position. Close it first.': 'Este bot tem uma posição aberta. Feche-a primeiro.',
  'This computer cannot store keys safely, so the code was not saved.':
    'Este computador não consegue armazenar chaves com segurança, portanto o código não foi salvo.',
  'Could not connect to ngrok.': 'Não foi possível conectar ao ngrok.',
  'TradingView is not connected yet.': 'O TradingView ainda não está conectado.',
  'The test did not arrive: {0}': 'O teste não chegou: {0}',
  'This computer cannot store keys safely, so the token was not saved.':
    'Este computador não consegue armazenar chaves com segurança, portanto o token não foi salvo.',
  'This does not look like a BotFather token.': 'Isto não parece um token do BotFather.',
  'Connect Telegram first.': 'Conecte o Telegram primeiro.',
  'Alert2Trade is closing.': 'O Alert2Trade está fechando.',
  'Invalid input.': 'Entrada inválida.',
  'Signal not done': 'Sinal não concluído',
  '{0} is not protected': '{0} está sem proteção',
  'The address answered ({0}), but the test did not reach this app.':
    'O endereço respondeu ({0}), mas o teste não chegou a este aplicativo.',
  'Telegram did not accept this token. Copy it again from BotFather.':
    'O Telegram não aceitou este token. Copie-o novamente no BotFather.',
  'Another program is already using this Telegram bot. Create a separate bot for this app.':
    'Outro programa já está usando este bot do Telegram. Crie um bot separado para este aplicativo.',
  'Could not reach Telegram. Check your internet connection.':
    'Não foi possível conectar ao Telegram. Verifique sua conexão com a internet.',
  'Connected to Alert2Trade. Send a signal like: BUY ETH': 'Conectado ao Alert2Trade. Envie um sinal como: BUY ETH',
  'The ngrok part of the app could not start on this computer.{0}':
    'O componente ngrok do aplicativo não pôde ser iniciado neste computador.{0}',
  'This ngrok account is already in use on another computer. Close it there first.':
    'Esta conta do ngrok já está em uso em outro computador. Feche lá primeiro.',
  'ngrok reports that this address or the monthly free quota is in use. Check your ngrok dashboard.':
    'O ngrok informa que este endereço ou a cota mensal gratuita já está em uso. Verifique seu painel do ngrok.',
  'ngrok did not accept this code. Copy it again from the ngrok page.':
    'O ngrok não aceitou este código. Copie-o novamente na página do ngrok.',
  'ngrok refused the connection.{0}': 'O ngrok recusou a conexão.{0}',
  'Could not reach ngrok. Check your internet connection; some office networks block it.{0}':
    'Não foi possível conectar ao ngrok. Verifique sua conexão com a internet; algumas redes corporativas bloqueiam o acesso.{0}',
  'Details: {0}': 'Detalhes: {0}',
  '[SPOT] {0} setup failed: {1}': '[SPOT] Falha na configuração de {0}: {1}',
  '[FUTURES] {0}: {1}': '[FUTURES] {0}: {1}',
  '[SPOT] {0}': '[SPOT] {0}',
  'Invalid {0}.': '{0} inválido.',
  'Done: {0} with {1}': 'Concluído: {0} com {1}',
  'There is no bot named "{0}".': 'Não existe nenhum bot chamado "{0}".',
  'There is more than one bot named "{0}".': 'Existe mais de um bot chamado "{0}".',
  'Result unknown, check Binance: {0}': 'Resultado desconhecido, verifique na Binance: {0}',
  '{0} is not fully protected: {1} Check it on Binance.': '{0} não está totalmente protegida: {1} Verifique na Binance.',
  '{0} is not fully protected. Check it on Binance.': '{0} não está totalmente protegida. Verifique na Binance.',
  'A position is not protected': 'Uma posição está sem proteção',
  '{0}: {1} Check it on Binance now.': '{0}: {1} Verifique na Binance agora.',
  '{0} closed': '{0} fechada',
  'Result: {0} USDT': 'Resultado: {0} USDT',
  '{0} protection partially set.': 'Proteção de {0} definida parcialmente.',
  '1 position is still open.': '1 posição ainda está aberta.',
  '{0} positions are still open.': '{0} posições ainda estão abertas.',
  'Keep running': 'Continuar rodando',
  'Quit anyway': 'Sair mesmo assim',
  'Quit': 'Sair',
  'Alert2Trade could not start': 'O Alert2Trade não pôde ser iniciado',
  'Take profit shares must add up to 100%.': 'As parcelas de take-profit devem somar 100%.',
  'Break-even needs at least two take profits.': 'O ponto de equilíbrio (break-even) precisa de pelo menos dois alvos de take-profit.',
  'Futures take profit and trailing activation must be below 100%.': 'Em futuros, a realização de lucro e a ativação do trailing stop devem ser inferiores a 100%.',
  'Trailing stop is available for futures only.': 'O trailing stop está disponível apenas para futuros.',
  'This stop is too far for the chosen leverage: the position could be liquidated first.':
    'Este stop-loss está longe demais para a alavancagem escolhida: a posição pode ser liquidada antes.',
  'The stop loss must be below the current price ({0}).':
    'O stop-loss deve ficar abaixo do preço atual ({0}).',
  'The stop loss must be above the current price ({0}).':
    'O stop-loss deve ficar acima do preço atual ({0}).',
  'Take profits must be above the current price ({0}).':
    'Os alvos de take-profit devem ficar acima do preço atual ({0}).',
  'Take profits must be below the current price ({0}).':
    'Os alvos de take-profit devem ficar abaixo do preço atual ({0}).',
  'This stop is too far: the position would be liquidated first, at {0}.':
    'Este stop está longe demais: a posição seria liquidada antes, em {0}.',
  'Each part must be worth at least {0} USDT. Use fewer or bigger parts.':
    'Cada parte deve valer pelo menos {0} USDT. Use menos partes ou partes maiores.',
  'Nothing has been bought for this position yet.':
    'Ainda nada foi comprado para esta posição.',
  'An order of this position is being filled right now. Try again in a moment.':
    'Uma ordem desta posição está sendo executada agora mesmo. Tente novamente em instantes.',
  'The position changed just now. Check it and try again.':
    'A posição mudou agora há pouco. Verifique e tente novamente.',
  'The position is not in enough profit yet to move the stop to the entry price.':
    'A posição ainda não tem lucro suficiente para mover o stop para o preço de entrada.',
  'Limit close orders are already waiting for more than the position has left. Cancel them first.':
    'Já existem ordens limite de fechamento aguardando por mais do que resta na posição. Cancele-as primeiro.',
  'The limit price must be above the current price ({0}). To sell now, use the market price.':
    'O preço limite deve ficar acima do preço atual ({0}). Para vender agora, use o preço de mercado.',
  'There is no stop loss on Binance for this position. Set it first.':
    'Não há stop loss na Binance para esta posição. Defina-o primeiro.',
  'This order is no longer open.': 'Esta ordem não está mais aberta.',
  'This position is no longer open.': 'Esta posição não está mais aberta.',
  'The orders were not changed: {0}': 'As ordens não foram alteradas: {0}',
  'The orders could not be changed and the old ones could not be put back: {0} Check it on Binance now.':
    'Não foi possível alterar as ordens e as antigas não puderam ser recolocadas: {0} Verifique na Binance agora.',
  'Stop loss set by you: {0}.': 'Stop-loss definido por você: {0}.',
  'Take profit set by you: {0} for {1}.': 'Take-profit definido por você: {0} para {1}.',
  'Take profits removed by you.': 'Alvos de take-profit removidos por você.',
  'Limit close order placed: {0} for {1}.': 'Ordem limite de fechamento enviada: {0} para {1}.',
  'Limit close order canceled: {0}.': 'Ordem limite de fechamento cancelada: {0}.',
  'Entry shares must add up to 100%.': 'As partes da entrada devem somar 100%.',
  'Short positions are available for futures only.': 'Posições short estão disponíveis apenas em futuros.',
  'USDT.D protection is off for this bot.': 'A proteção USDT.D está desativada para este bot.',
  'Counted: {0} of {1} USDT.D alerts.': 'Contados: {0} de {1} alertas USDT.D.',
  'USDT.D protection closed {0} positions.': 'A proteção USDT.D fechou {0} posições.',
  'USDT.D protection could not close everything. {0}': 'A proteção USDT.D não conseguiu fechar tudo. {0}',
  'Entry timeout reached; unfilled order canceled.': 'O tempo de entrada acabou; a ordem não executada foi cancelada.',
  'Binance does not know this symbol.': 'A Binance não conhece este símbolo.',
};
