# Honk!

App para Windows 10/11 (64 bits) que grava **tela + câmera + microfone**, edita e exporta videoaulas leves em MP4, e envia direto para o painel de aulas da **Comunidade MDE**.

O Honk! é o novo nome do **Gravador de Aulas**. Na primeira vez que abre, ele já traz o que o app antigo tinha neste computador (layouts, intro, transição, logo, preferências e as chaves do MDE e da OpenAI); as aulas continuam na mesma pasta. O app antigo pode ser desinstalado depois.

## Instalar (equipe)

1. Rode `Honk-Setup-<versão>.exe`. O Windows pode mostrar "O Windows protegeu o computador": clique em **Mais informações → Executar assim mesmo** (o instalador não tem assinatura digital).
2. Ao abrir pela primeira vez, o app já vem com os layouts, a intro, o vídeo de transição e as configurações padrão da equipe.
3. Escolha sua tela, câmera e microfone.
4. Em **Configurações → Comunidade MDE**, cole a **sua** chave de API (Admin → Chaves de API no painel do MDE) e clique em **Salvar e testar**.

Se a câmera ou o microfone não aparecerem: Configurações do Windows → Privacidade → Câmera/Microfone → permitir que **aplicativos da área de trabalho** acessem.

## Recursos

- **Nome da aula**: antes de cada gravação o app pergunta o nome da aula. A pasta fica "Nome da aula - 2026-11-14 12h01"; o vídeo exportado e a aula enviada ao MDE levam só o nome. Ao renomear (na galeria ou no título do editor), a pasta mantém a data.
- **Gravação**: layouts horizontais (16:9) e verticais (9:16), cada um com seus ajustes; troca de layout ao vivo (`Alt+Shift+1…9`); 1 arquivo ou 3 (final + câmera + tela); **selecionar só uma área da tela**; logo/marca d'água; áudio do computador; contagem regressiva; barra flutuante que não aparece no vídeo; o PC não dorme durante a gravação; avisos de pouco espaço em disco e de microfone sem som.
- **Roteiro**: janela flutuante com rolagem automática (teleprompter), invisível na gravação.
- **Sincronia da voz com a boca**: calibre cada câmera uma vez batendo palmas (Configurações → Gravação). O atraso medido é compensado já na gravação, então os arquivos saem sincronizados.
- **Editor**: abre na hora (prévia leve gravada junto); cortes reais; remover pausas com respiro ajustável; achar vícios ("ééé") com um classificador que aprende com as respostas (`X`/`Del`); desfocar áreas sensíveis (senhas, chaves de API) com `B`: a duração é achada sozinha e ajustada numa faixa azul; zoom na tela (`Alt+Shift+Z` na gravação, onde está o mouse, ou `Shift+Z` no editor) com entrada e saída suaves, numa faixa verde; só a tela aproxima (gravada à parte), a câmera fica como está; marcas de erro feitas durante a gravação (`Alt+Shift+M`) com `N` para ir à próxima; faixa de miniaturas; rascunho salvo sozinho; transições "alguns momentos depois"; intro automática; `J`/`K`/`L` (voltar / pausar / acelerar).
- **Transcrição e textos**: ao terminar a gravação, a aula é transcrita no próprio computador (Whisper, pelo Python com `faster-whisper`; usa a placa de vídeo NVIDIA quando há) e salva em `Transcrição.txt` na pasta da aula. Com a chave da OpenAI cadastrada em Configurações, o app escreve 10 ideias de título, uma descrição (até 450 caracteres) e um resumo (até 100) em `Títulos, descrição e resumo.txt`, junto com a lista de ferramentas, sites, materiais e prompts citados na aula (marcando o que foi prometido), para pôr os links. Pode ser desligado; na galeria, qualquer aula pode ser transcrita pelo menu. Requer `pip install faster-whisper` (para a placa de vídeo, as bibliotecas CUDA vêm do PyTorch com CUDA ou dos pacotes `nvidia-cublas-cu12`/`nvidia-cudnn-cu12`).
- **Revisão dos cortes**: `P` toca a aula pulando a seleção, para ouvir o corte antes de fazê-lo; `↑`/`↓` passam de corte em corte; dois cliques selecionam o trecho inteiro entre dois cortes; as barras de zoom e desfoque podem ser arrastadas para outro momento; arrastar até a borda rola a linha do tempo.
- **Gravação à prova de queda**: se o app ou o computador cair no meio de uma gravação, na próxima abertura a aula é remontada a partir do que já estava no disco, com o nome, as marcas de erro, as transições e os zooms, e aparece na Galeria como rascunho.
- **Exportar mais rápido** (Configurações → Vídeo final): cerca de 40% menos tempo, com letras pequenas um pouco menos nítidas.
- **Em descanso**: minimizado e sem gravar, o app solta a câmera, o microfone e a captura da tela; fechar o app encerra tudo o que ele estava fazendo (avisa antes se houver uma exportação em andamento).
- **Vídeo sobre o próprio app**: Configurações → Gravação → "Mostrar o Honk! na gravação" faz a janela do Honk!, a barra de gravação e a moldura do zoom aparecerem no vídeo (normalmente o app se esconde da captura). O roteiro continua escondido, e um aviso no topo lembra que a opção está ligada.
- **Layouts**: 10 modelos horizontais e 8 verticais em "Novo".
- **Vídeo final**: H.264 compacto (≈100–500 MB por hora), áudio nivelado em −16 LUFS sem estourar. A exportação pode continuar em segundo plano (dá para gravar a próxima aula enquanto isso) e avisa na barra de tarefas quando termina.
- **Galeria**: assistir, editar, renomear, excluir e ver o status de envio ao MDE.

## Atalhos

| Atalho | Ação |
| --- | --- |
| `Alt+Shift+R` | Iniciar / parar a gravação |
| `Alt+Shift+P` | Pausar / continuar |
| `Alt+Shift+1…9` | Trocar de layout |
| `Alt+Shift+Z` | Zoom onde está o mouse (de novo para sair) |
| `F14` / `F13` (dial de um controle) | Com o zoom ligado: mais / menos zoom |
| `Alt+Shift+M` | Marcar um erro |
| `Alt+Shift+T` | Marcar uma transição (o editor já a coloca na pausa mais próxima) |
| `Espaço`, `J`/`K`/`L` | Editor: tocar, voltar, pausar, acelerar |
| `P`, `Del` | Editor: ouvir como fica sem a seleção, remover a seleção |
| `↑`/`↓`, `Enter` | Editor: corte anterior/próximo, ouvir o corte em foco |
| `Q`, `W`, `T` | Editor: cortar início/fim, inserir transição |
| `N`, `M`, `X` | Editor: próximo erro/vício, pôr ou tirar uma marca, "não é vício" |
| `Shift+Z`, `B` | Editor: zoom na tela, desfocar uma área |
| `?` | Editor: todos os atalhos |

## Controle (Ulanzi Dial)

O Honk! pode ser controlado por um **Ulanzi Dial (D100H)**. Em `extras/ulanzi/Honk - Ulanzi Dial.ulanziDeckProfile` há uma pré-definição pronta: no Ulanzi Studio, com o Dial selecionado, importe esse arquivo como perfil. O Ulanzi Studio precisa estar aberto para os botões funcionarem.

| Controle | Gravando | No editor (janela do Honk! na frente) |
| --- | --- | --- |
| Botão de cima, esquerda | Liga/desliga o zoom onde está o mouse | Marcar um zoom |
| Botão de cima, meio | Marca um erro | Põe ou tira uma marca |
| Botão de cima, direita | Marca uma transição | Transição na agulha |
| Girar o dial | Com o zoom ligado: mais ou menos zoom, centrado onde o mouse está | Anda no vídeo (devagar: quadro a quadro; rápido: mais longe). Com um zoom selecionado: o tamanho dele |
| Apertar o dial | Liga/desliga o zoom | Toca e pausa; com um trecho selecionado, ouve como fica sem ele |
| Apertar e girar o dial | | Zoom da linha do tempo |
| Lateral "Segurar + girar: layout" | Troca de layout | Seleciona um trecho a partir da agulha |
| Lateral "Segurar + girar: erros e cortes" | | Passa pelos erros e vícios (ou pelos cortes) |
| Lateral "Remover" | | Remove a seleção |
| Lateral "Desfazer" | | Desfaz |

O tamanho de cada clique do dial no zoom fica em Configurações → Gravação → "Passo do dial no zoom" (5%, 10% ou 25%). Cada giro fica registrado com o momento, o tamanho e a posição do mouse: o vídeo final aproxima, afasta e muda de lugar como foi feito na gravação. No editor, o zoom pode ser movido e redimensionado por inteiro, e "Sem movimento" o deixa fixo, como terminou.

Os três botões de cima enviam os atalhos de sempre (`Alt+Shift+Z`, `Alt+Shift+M`, `Alt+Shift+T`). O dial e os botões laterais enviam `F13` a `F23`, teclas que nenhum teclado tem e por isso não atrapalham outros programas; qualquer outro controle que envie essas teclas funciona igual. Para refazer o arquivo: `python scripts/make-ulanzi-profile.py`.

## Mac

O Honk! também roda em macOS 13 ou mais novo. Um app de Mac só pode ser compilado num Mac, então há dois caminhos:

- **Num Mac**: com o Node.js 20+ instalado, na pasta do projeto, `npm install` e depois `npm run dist:mac`. O `.dmg` sai em `dist/`.
- **No GitHub**: em Actions → "Honk! para Mac" → Run workflow. Os `.dmg` (chip Apple e Intel) ficam nos artefatos da execução.

O app não tem assinatura da Apple (isso exige uma conta de desenvolvedor paga). Na primeira vez o macOS bloqueia a abertura: abra Ajustes do Sistema → Privacidade e Segurança e clique em **Abrir Mesmo Assim**. Depois, permita **Gravação de Tela e Áudio do Sistema**, **Câmera** e **Microfone** quando o sistema pedir, e abra o Honk! de novo. Sem assinatura, o macOS volta a pedir essas permissões a cada versão nova instalada.

Diferenças em relação ao Windows:

- Os atalhos são os mesmos, com a tecla Option (⌥, marcada "alt") no lugar de Alt, e Command (⌘) no lugar de Ctrl dentro do app.
- O som do computador vem pelo próprio macOS (13 ou mais novo), sem instalar nada.
- A transcrição usa o Python do Mac (`python3` com `faster-whisper`), no processador.
- O instalador gerado no GitHub não leva a intro e a transição da equipe (elas não ficam no repositório): configure-as em Configurações.

## Desenvolvimento

```bash
npm install
npm start                         # roda o app
node scripts/export-defaults.js   # usa as configurações deste PC como padrão da equipe
npm run dist                      # gera o instalador em dist/
npm run dist:beta                 # instalador beta, que convive com a versão instalada
npm run dist:mac                  # .dmg para macOS (só funciona num Mac)
```

`build/defaults/` guarda os padrões que vão no instalador (layouts, preferências e as mídias de intro/transição/logo). As mídias não ficam no repositório: rode `node scripts/export-defaults.js` no PC com as configurações desejadas antes de gerar o instalador.

Requisitos para desenvolver: Node.js 20+ e Windows 10/11 (o app usa captura de tela e APIs do Windows).

## Licença

[MIT](LICENSE)
