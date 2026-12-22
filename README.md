# om30-vortex

Userscripts para facilitar o registro de visitas no Vortex e o lançamento de chamados no GLPI.

## Pré-requisitos

Instale o [Tampermonkey](https://www.tampermonkey.net/) no navegador e permita a execução de userscripts nas configurações da extensão e do navegador.
## Scripts disponíveis

### [Vortex — rascunho persistente e offline](https://raw.githubusercontent.com/otowm/om30-vortex/main/vortex-rascunho-offline.user.js)

Versão **1.8.2**. Os apontamentos do "Histórico desta unidade" (painel e faixa) expandem ao toque com os detalhes completos; as visitas também expandem e "Ver todo o histórico" abre uma janela sobreposta com as visitas da unidade (sem sair da Nova Visita), com "Abrir ficha completa" em nova aba.

- **Minhas Visitas** também abre na hora com a cópia guardada (só a lista; ao abrir uma visita, fotos e assinaturas vêm do servidor) e mostra “atualizando…”, “atualizado às HH:mm” ou “cópia de dd/MM HH:mm”.

- **Base local**: guarda no aparelho (por usuário e cliente, sem fotos nem assinaturas, por 7 dias) as listas de visitas, histórico, apontamentos e resoluções que o app já busca. O Histórico e a lista de visitas abrem na hora com a cópia e se atualizam sozinhos quando chegam os dados novos; no Histórico aparece “atualizando…”, “atualizado às HH:mm” ou, sem internet, “cópia de dd/MM HH:mm”. Os dados ficam só no aparelho.
- **Histórico desta unidade** na Nova Visita: ao escolher a unidade (etapa 2), um quadro mostra os apontamentos abertos com a criticidade (resolvidos ocultos, com “mostrar resolvidos”), as 3 últimas visitas com **Ver todo o histórico** (abre o Histórico já buscando a unidade) e as resoluções recolhidas. Nas etapas seguintes, uma faixa “🏥 Unidade · N abertos” abre o mesmo resumo. Funciona offline com o que já foi guardado.
- **Resolver** no apontamento aberto registra a resolução (resolutividade, título opcional e descrição) vinculada a ele, como a tela Resoluções. Sem internet fica “pendente de envio” e é enviada uma única vez quando a conexão volta.
- Guarda até 30 rascunhos por usuário durante 30 dias. Abra **Rascunhos** na home ou na nuvenzinha para retomar, ver fotos ou excluir.
- Na Nova Visita, toque no **disquete ao lado de Avançar** para guardar a ficha neste aparelho e começar outra. Aguarde a nova ficha aparecer. Se a gravação completa não for confirmada, a ficha permanece aberta.
- **Finalizar e Gerar PDF** coloca a visita na fila da nuvenzinha mesmo com internet. Acompanhe o envio ou tente novamente pela nuvem. Até a confirmação, a visita fica pendente no aparelho. O PDF fica disponível no Histórico após a confirmação.
- Na nuvenzinha, **Pendentes de envio (N)** conta a fila do aparelho. Toque na unidade para conferir horários, descrição, fotos, assinaturas, tentativas e erros, ou baixar a ficha completa em JSON. A lista oculta fichas que não correspondem à sessão. Quando o Vortex omite o ID do técnico, a comparação usa o nome. O arquivo contém dados pessoais e não é criptografado. Consultar e baixar não altera a fila.
- Em **Ajustar horários**, confira a data e preencha o início e o término reais. Para atendimentos de outro dia, o término é obrigatório no ajuste. Marque **Terminou no dia seguinte** se atravessou a meia-noite. Confira a duração e toque em **Usar este horário**. A ficha recarrega. Confira o período acima de **Finalizar**. O relógio do site pode continuar contando até agora; o ajuste é aplicado ao gravar a pendência. Não altera fichas já enfileiradas.
- Em Agendar, abre o formulário de “Novo Agendamento” como modal, em vez de no fim da página. Esc ou um clique fora recarregam a página para fechar.
- No bloco de fotos/evidências, **Ver fotos (N)** ao lado do título abre as fotos ampliadas. O X da miniatura e o **Remover** do visualizador pedem confirmação antes de excluir.
- Na lista de unidades da Nova Visita, um campo de busca filtra as opções (sem diferenciar acentos e maiúsculas), e a lista não volta mais ao topo ao rolar no celular.
- Na assinatura expandida, **Assinar na horizontal** gira a tela (Android, em tela cheia). Onde o navegador não deixa travar a orientação (iPhone, por exemplo), aparece “Gire o celular para a horizontal”. O traço não se perde ao girar.
- Recupera as unidades do cache quando a busca falha. A pílula de pendências mostra os apontamentos da unidade e a data da última consulta.
- Câmera em alta resolução: o app abria a câmera em 640×480; o script pede 1920×1440 e a foto sai com até 1600 px.
- Na Nova Visita, o formulário "Relatório de Atendimento Técnico - Saúde" já vem escolhido. Depois de finalizar, o script aguarda o toque em **Avançar** para selecionar o formulário da próxima ficha, evitando iniciar o relógio e criar um rascunho vazio.
- Prepara o app para abrir offline e direciona o login para a página de acesso do cliente.

Abra o sistema com internet antes de usar o modo offline, para preparar o cache.

### [Vortex — lançar visita no GLPI](https://raw.githubusercontent.com/otowm/om30-vortex/main/vortex-glpi.user.js)

Versão **1.11.0**. O menu "Configurar outro aparelho" mostra um QR code (gerado no próprio aparelho) e um link que configuram a sincronização em outro aparelho sem digitar URL e token. A caixa "GLPI pendente" e as etiquetas de Minhas Visitas abrem na hora, a partir de uma cópia enxuta da lista de visitas guardada no aparelho (atualizada em segundo plano).

Na 1.11.0, a descrição de chamados novos vem organizada: tabela de identificação, observações em destaque com o texto original, checklist em tabela e rodapé com o técnico e o link da ficha.

Na 1.10.1, lançar uma visita sua (recente ou recém-finalizada) monta o chamado na hora, sem esperar o Vortex enviar a ficha completa.

- Prepara um chamado com os dados da visita, incluindo título, descrição, data, duração, localização, categoria e atores.
- Usa o título “Tipo - Motivo - Unidade”, sem repetir motivo e data no corpo da descrição. Motivos longos são abreviados para respeitar os 255 caracteres do título.
- Oferece o lançamento ao finalizar a visita e no detalhe de uma ficha.
- Abre o GLPI imediatamente, enquanto consulta a ficha no Vortex. A tela fica bloqueada com um indicador de carregamento até o chamado estar pronto para revisão.
- Salva rascunhos do GLPI e permite continuar o preenchimento depois.
- Mostra pendências e vínculos com chamados em Minhas Visitas.
- Sincronização opcional entre aparelhos: no menu do Tampermonkey, **Configurar sincronização** pede o endereço `https://` do servidor e o token (testa a conexão antes de salvar); **Sincronizar agora** força um ciclo. Os vínculos ficha↔chamado e os descartes de “provável” são enviados ao servidor após alguns segundos de qualquer mudança e puxados ao abrir, ao voltar à aba (no máximo a cada 5 minutos) e ao sincronizar.
- Sem servidor configurado, nada muda e nenhuma requisição é feita. Falhas de rede só mantêm a fila e aparecem como “Servidor: sem conexão (N pendentes)” ao lado da hora de sincronização; token recusado para as tentativas até reconfigurar. O script tem `@connect ts.net` (Tailscale); outro domínio exige permitir o acesso quando o Tampermonkey perguntar.
- Inclui “Ficha Vortex: ID”, com o ID clicável. O link filtra o Histórico pela data e pelo nome da unidade; com o script ativo no Vortex, tenta abrir a ficha correspondente.

Revise os dados e clique em **Adicionar** no GLPI. O script não envia o chamado automaticamente.

Ao lançar novamente uma ficha que já tem rascunho, o script retoma esse rascunho e preserva suas edições. Links já gravados em chamados antigos não são alterados.

## Como instalar

1. Instale e ative o Tampermonkey.
2. Clique no nome do script desejado acima.
3. Confirme a instalação na tela do Tampermonkey.
4. Recarregue o Vortex e, para a integração, o GLPI.

Os dois scripts podem ser usados juntos ou separadamente.

## Como atualizar

Os scripts têm endereços de atualização apontando para este repositório. Use a opção de verificar atualizações do Tampermonkey ou abra novamente o link de instalação e confirme a atualização.

Se você instalou uma versão local anterior à publicação no GitHub, atualize uma vez pelos links acima para configurar a origem das próximas atualizações.
