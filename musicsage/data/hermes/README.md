# Canal de controle do Sage

Este diretório é a interface entre um agente (Hermes) e o **Sage**, o servidor
de curadoria e download de música. Não há API a chamar: tudo acontece por
arquivos markdown nesta pasta, que é um bind mount do container do Sage
(`./musicsage/data` no host → `/data` no container).

## O que o Sage faz

O Sage é um servidor Node que junta quatro peças:

| Peça | Papel |
|---|---|
| **Plex** (servidor de mídia) | biblioteca de origem: artistas, álbuns, faixas, histórico de play |
| **Stormbringer** | busca e baixa **torrents** (música, filme, série) via Jackett + WebTorrent |
| **TideCaller** | baixa do **Tidal** em FLAC via streamrip (álbum inteiro ou faixa avulsa) |
| **Transporter** | move o que foi baixado para a biblioteca do Plex, já organizado em `Artista/Álbum (Ano)/` |

Fluxo de um download: **busca → fila → download → Transporter → biblioteca**.
O Transporter roda automaticamente quando um download conclui (toggle
`autoTransporter` na interface).

## Os arquivos

| Arquivo | Quem escreve | Permissão | Para quê |
|---|---|---|---|
| `README.md` | Sage | 0644 | este contrato (regerado a cada boot — não edite) |
| `requests.md` | **Hermes** | **0666** | a fila de pedidos |
| `done.md` | Sage | 0644 | histórico append-only do que concluiu |
| `status.md` | Sage | 0644 | estado atual: biblioteca, fila, pendentes, erros |

O diretório é `0777` e o `requests.md` é `0666` de propósito: o Sage roda
como root dentro do container, então sem isso os arquivos nasceriam
`root:root 0644` no host e você não conseguiria escrever. A pasta precisa ser
gravável (não só o arquivo) porque gravar por tmp+rename — o que a maioria dos
editores e agentes faz — exige permissão de escrita no **diretório**.

O Sage reaplica essas permissões a cada boot e as preserva ao reescrever o
`requests.md`, então você não perde a escrita quando um pedido é concluído.
Se mesmo assim der "permission denied", veja se a pasta no host não está num
filesystem que ignora chmod (CIFS/exFAT) — nesse caso ajuste no `mount`.

## Como pedir um download

Adicione linhas em `requests.md` como itens de lista de tarefa:

```markdown
- [ ] Radiohead — Creep
- [ ] Miles Davis — So What #track
- [ ] Radiohead — OK Computer #album
- [ ] Pink Floyd — Wish You Were Here #torrent
- [ ] https://tidal.com/browse/track/12345678
- [ ] https://tidal.com/browse/album/77654321
```

**Separador artista/título**: `—`, `–`, `-`, `|` ou `:` — qualquer um serve.
Sem separador, a linha inteira vira uma busca livre.

**Origem padrão: Tidal.** Um pedido sem tag vai para o Tidal, porque o Tidal
cobre os dois casos (faixa e álbum), é lossless e não tem ambiguidade de versão.
O torrent é o fallback para o que não está no Tidal — e por isso precisa ser
pedido de propósito com `#torrent`.

**Tags opcionais** (no fim da linha, `#tag` ou `(tag)`):

| Tag | Efeito |
|---|---|
| `#track` | é uma faixa só — sempre Tidal, porque torrent não distribui faixa avulsa |
| `#album` | é um álbum inteiro (continua no Tidal, salvo `#torrent`) |
| `#tidal` | explicita a origem Tidal (já é o padrão) |
| `#torrent` | **muda a origem para torrent** (Jackett) — use quando não está no Tidal |

Sem `#track` nem `#album`, o tipo fica "não informado" e a interface oferece
as duas buscas. Tagear ajuda, mas nada trava por falta de tag: cada pedido tem
os botões 🌊 Tidal e ⚡ Torrent, e a interface mostra **por que** ele caiu na
rota que caiu.

**Link do Tidal** colado direto funciona e é o caminho mais preciso: não há
ambiguidade sobre qual versão baixar. Link de faixa
(`/track/ID`) baixa uma música só, e ela cai na mesma estrutura de pastas de
um álbum, que é o que o Transporter sabe organizar.

## O que acontece depois

1. O pedido aparece no card **"Pedidos do Hermes"**, aba Downloads da interface.
2. Um humano clica para disparar — a busca já vem preenchida. Downloads de
   torrent **não** são automáticos de propósito: a escolha entre versões
   (FLAC vs 320, edição, remaster) precisa de julgamento.
3. Quando o download conclui, o Sage **remove a linha** de `requests.md` e
   grava o registro em `done.md` com data e origem.
4. `status.md` é reescrito periodicamente — é lá que você confere o resultado.

Marcar uma linha como `- [x]` à mão também a arquiva: na próxima leitura ela
sai do `requests.md` e vai para o `done.md` como "marcado à mão".

## Limites que valem saber

- **Faixa avulsa por torrent não funciona.** Torrents são álbuns. Faixa só sai
  pelo Tidal — é por isso que `#track` nunca vai para o torrent.
- **O Tidal não tem tudo.** Se a busca voltar vazia, o log diz
  `"<query>" → nenhuma faixa` e o caminho é marcar `#torrent` no pedido (ou
  clicar em ⚡ Torrent na interface).
- **Tidal precisa de token OAuth válido.** Se expirou, o download falha com
  "Token Tidal inválido" e o erro aparece em `status.md`; um humano precisa
  refazer o login na interface.
- **Torrent depende do Jackett** estar de pé e com indexers configurados.
- O Sage **não apaga nada** da biblioteca nem do `requests.md` além da linha
  exata que concluiu.
