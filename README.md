# evidence-gated-agent

Transforma uma solicitação **aprovada por um humano**, escrita em linguagem
natural e com prints de tela, numa **branch pronta para revisão**, implementada
por um agente de IA headless (Claude Code) num repositório isolado.

A IA escreve o código, mas **não decide nada sobre publicá-lo**. O push é
decidido por um orquestrador determinístico, que cruza o que o agente declarou
com evidência objetiva: commit real no git, escopo respeitado e testes
reexecutados por conta própria, num checkout limpo do commit exato. O merge
continua humano.

> Este repositório é uma versão genérica e aberta de um padrão que aplico em
> projetos privados. Não contém código, dados nem regras de negócio de nenhum
> deles.

> [!WARNING]
> **Para uso real, rode em modo container.** No modo padrão (`none`) o agente
> executa comandos no seu computador, com o seu usuário: as regras do
> orquestrador protegem o repositório e a publicação, não a máquina. O modo
> container é o que impede um script do agente de tocar arquivos fora do
> repositório dele. Veja [Isolamento](#isolamento-none-ou-container).

## Por que existe

Fazer um agente escrever código é a parte fácil. A parte difícil é o sistema
em volta dele, para que o código seja confiável o bastante para chegar a
produção. Este projeto organiza esse sistema em torno de três ideias:

- **O determinístico fica no código; o raciocínio fica no LLM.** Detecção,
  git, gates, push e notificação não passam por um modelo. O agente só recebe
  a parte que exige raciocínio: entender o pedido e implementar.
- **Humano nas duas pontas.** Nada roda sem aprovação explícita, e nada vai
  para a branch principal sem revisão e merge humanos. A autonomia vive só no
  meio.
- **Saber não agir é um resultado.** Uma solicitação ambígua vira perguntas
  objetivas ao solicitante (`blocked`), não código chutado.

## Como funciona

```mermaid
flowchart TD
    A["Solicitação em linguagem natural<br/>+ prints de tela"] --> B{"Aprovação humana"}
    B -- aprovada --> C["Poll agendado<br/>lock de instância única + ledger"]
    C --> D["Repositório próprio do agente<br/>branch agent/&lt;id&gt;-&lt;slug&gt; · HOME vazio"]
    D --> E["Claude Code headless, em sandbox<br/>roteiro de 11 etapas"]
    E -- "STATUS + REPORT.md" --> F{"SHA coletado para o clone principal<br/>commit · sem sobras · escopo"}
    F -- blocked --> G["Perguntas ao solicitante"]
    F -- "não confirma" --> I["Rejeitado<br/>repositório preservado"]
    F -- confirma --> V["Repositório novo só com o SHA<br/>setup + gates"]
    V -- "algum gate vermelho" --> I
    V -- "todos verdes" --> H["Push do SHA verificado"]
    G --> J["Notificação (console ou Telegram)"]
    H --> J
    I --> J
    J --> K["Revisão e merge humanos"]
```

1. **Entrada** — cada solicitação é um JSON com título, descrição, solicitante,
   anexos e a aprovação (`approvedBy`, `approvedAt`). Sem aprovação, ela é
   ignorada. A fonte padrão é uma pasta (`FileRequestSource`); trocar por uma
   API é implementar `RequestSource`.
2. **Detecção idempotente** — o `poll` (agendado no cron) pega um lock de
   instância única e consulta o ledger: cada solicitação roda uma única vez,
   a menos que `maxAttempts` permita repetir uma falha sem efeito parcial.
   Com `triage.enabled`, uma sessão curta e só de leitura confere antes se o
   pedido é mesmo uma mudança de código neste repositório.
3. **Isolamento** — cada solicitação ganha um repositório próprio e descartável
   (não um worktree), com só o commit base, e um `HOME` vazio. O agente não
   compartilha hooks, config, refs nem dotfiles com o orquestrador, e o
   orquestrador nunca roda git com o próprio ambiente dentro dele.
4. **Agente com roteiro** — o prompt não é "implemente isso": é o
   [roteiro de 11 etapas](playbook/agent-playbook.md), com critério explícito de
   ambiguidade, testes, type-check, code-review do próprio diff, commit
   cirúrgico e um contrato de saída legível por máquina.
5. **Publicação por evidência** — o orquestrador traz o `HEAD` do agente para o
   clone principal, compara com o SHA da base anotado antes do agente rodar,
   cria outro repositório novo só com esse commit, roda o setup e os gates ali
   e, só se tudo estiver verde, faz push **daquele SHA**.
6. **Desfecho** — relatório do agente e motivos da decisão vão para o
   responsável; a revisão e o merge são humanos.

## A decisão de publicar

A decisão é uma função pura ([`decide`](src/gates.ts)). A autodeclaração do
agente é só a precondição; todo o resto é conferido:

| Condição | Por que existe |
| --- | --- |
| Agente declarou `implemented` | Precondição — nunca suficiente sozinha |
| Existe commit novo sobre a base anotada | Pega o "fiz tudo" sem nada feito |
| Nada sem commit no repositório do agente | Se sobrou algo, o commit não é a entrega completa |
| Nenhum caminho proibido no diff contra a base anotada (renames inclusos) | `.env`, chaves e segredos ficam fora do alcance, mesmo renomeados ou escondidos movendo a ref da base |
| Gates verdes num **repositório novo, no commit exato** | Arquivos ignorados que o agente deixou, ou testes que mexem na branch, não influenciam o veredito |
| Pelo menos um gate configurado | Sem evidência, não há publicação — a config sem gates é recusada |
| Nenhum caminho protegido removido, renomeado, esvaziado ou trocado por link (README, licença, CI, manifestos, lockfiles, migrations de banco) | Remover é permitido; remover o que identifica o projeto ou o histórico do schema, não |
| No máximo `deletions.maxFiles` arquivos removidos (padrão 10; `0` desliga remoção) | Uma remoção em massa não passa por "limpeza" |
| Todo arquivo removido citado no relatório do agente | Remoção sem motivo escrito não chega ao revisor como se fosse detalhe |
| Nenhum arquivo de teste apagado, com `onTestRemoval: "reject"` | Uma suíte vazia passa: gate verde não diz nada sobre o que deixou de rodar |

O push envia o SHA verificado, não "o que a branch tiver agora".

Arquivos que definem como os gates se comportam (`package.json`, lockfiles,
`*.config.*`, `tsconfig*.json`, `.husky/`, configuração de testes), como os
agentes trabalham (`CLAUDE.md`, `.claude/`) ou o histórico do banco
(migrations, `schema.prisma`) podem ser alterados, muitas vezes
legitimamente, mas aparecem destacados na notificação para o revisor
(`attentionPaths`).

### Remoção de arquivos

O agente só consegue remover arquivos com `git rm` (a configuração de exemplo
não libera `rm`, `find`, `git clean` nem nada parecido) e, pelo roteiro, só
quando o pedido exigir, um caminho exato por vez, explicando cada um no
relatório. Isso é a camada fraca: as permissões do Claude Code casam pelo
começo do comando. A camada que vale é a do orquestrador, dentro de `decide`:

- **caminhos protegidos** (`deletions.protectedPaths`, sem diferenciar
  maiúsculas) nunca são removidos, renomeados para outro lugar, reduzidos a
  vazio ou só espaços, nem trocados por link ou submódulo; o padrão inclui README, licença, `.github/`,
  manifestos e lockfiles de vários ecossistemas e **migrations de banco**,
  porque apagar uma migration quebra todo banco em que ela ainda não rodou
  (editar uma migration existente não é recusado, mas sempre vai para os pontos
  de atenção);
- **limite por commit** (`deletions.maxFiles`, padrão 10; `0` desliga);
- **explicação obrigatória**: arquivo removido que o relatório não cita, pelo
  caminho inteiro (`src/a.ts` não conta como citado por `src/a.tsx`), impede a
  publicação (`deletions.requireExplanation`);
- **toda remoção e todo arquivo movido aparecem na notificação** (🗑️ e ↪️) e
  ficam no `evidence.json` (`deletedFiles`, `movedFiles`, `replacedFiles`).
  Mover não conta no limite, para não punir refatoração, mas nunca passa
  calado. A notificação põe primeiro os motivos e os avisos de teste e corta
  cada lista em 20 itens, para que um diff grande não empurre o importante
  para fora da mensagem.

Para proteger mais caminhos, use `deletions.extraProtectedPaths`: ele soma à
lista padrão. `deletions.protectedPaths` substitui a lista inteira; use só para
tirar um padrão, sabendo que os outros saem junto se não forem repetidos.

O que essas regras não pegam: esvaziar um arquivo que não é protegido, ou
cortar um protegido sem deixá-lo vazio. Elas contam arquivos, não conteúdo;
nesses casos, quem responde são os gates e o revisor.

E a última camada continua humana: o que é publicado é uma branch nova; a
`main` não muda, e uma remoção que passar se desfaz com `git revert`.

Arquivos de teste **apagados** (`testPaths`) sempre aparecem destacados na
notificação, porque um gate verde não diz nada sobre o teste que deixou de
rodar. Renomear um teste para um caminho que não é de teste
(`test/a.test.ts → docs/a.txt`) conta como apagar; movê-lo para outro caminho
de teste, não. Os padrões padrão cobrem pastas `test/`, `tests/` e
`__tests__/` em qualquer nível e nomes como `*.test.*`, `*.spec.*`, `*_test.*`,
`*_spec.*` e `test_*.*`: são um ponto de partida, a ajustar por repositório
(por exemplo, `*Test.java`). Com `"onTestRemoval": "reject"`, o commit
nem é publicado. Um teste pode também deixar de testar sem sumir (esvaziado,
marcado com `.skip`, desligado no script de teste). Isso não é recusado, mas
nunca passa calado: todo arquivo de teste existente que o commit altera aparece
na notificação (✏️), e os arquivos que ligam e desligam testes
(`package.json`, `*.config.*`, `pytest.ini`, `pyproject.toml`, `setup.cfg`,
`conftest.py`, `.mocharc*`) entram em `attentionPaths`. Julgar se a alteração
enfraqueceu o teste é do revisor.

### Desfechos

| Desfecho | Significado | Repositório do agente |
| --- | --- | --- |
| `published` | Evidência confirmada, SHA enviado | removido |
| `ready` | Evidência confirmada, push desativado na config | mantido |
| `blocked` | Solicitação ambígua; o relatório traz as perguntas | removido |
| `rejected` | O agente declarou sucesso, mas a evidência não confirmou | mantido para inspeção |
| `out_of_scope` | O pedido não é uma mudança de código neste repositório (triagem ou agente) | removido |
| `failed` | Falha do agente (crash, timeout, contrato violado) ou da infraestrutura | mantido para inspeção |

### Falha da solicitação ou queda geral?

Um login expirado ou o provedor fora do ar derrubam qualquer solicitação, e
nenhuma delas tem culpa. Quando a sessão do agente termina fora do contrato e
sem deixar nada (nenhum commit, nada sem commit), o orquestrador roda uma
**sonda**: uma sessão mínima, com o mesmo comando, ambiente e rede do agente.

| A sonda | O que acontece |
| --- | --- |
| responde | O problema é daquela solicitação: `failed`, com o motivo |
| não responde | **Queda geral**: a solicitação volta para a fila como se não tivesse começado, sai um único alerta e as próximas passadas não atendem nada até a sonda responder — aí sai um aviso de retomada |

Uma queda nunca consome tentativa. Com `"maxAttempts": 2` (o padrão é 1), uma
solicitação que terminou em `failed` é tentada de novo na passada seguinte —
só quando a falha não pode ter deixado efeito parcial: falha do agente, do
setup ou do orquestrador antes do push. Push que falhou e run interrompido
continuam esperando um `retry` humano.

Dois cuidados ao ligar: a nova tentativa recria o repositório do agente, então
o código da tentativa anterior fica só na auditoria em `runs/`; e aumentar
`maxAttempts` vale também para falhas antigas que ainda estejam aprovadas na
caixa de entrada — confira o `npm run status` antes.

### Triagem (opcional)

Com `"triage": { "enabled": true }`, antes do setup e do agente roda uma sessão
curta, com ferramentas só de leitura (`Read`, `Glob`, `Grep`) e o repositório
montado sem escrita, seguindo o [roteiro de triagem](playbook/triage-playbook.md).
Ela responde uma pergunta — isto é uma mudança de código aqui? — e termina com
uma linha `VEREDITO:`.

- `out_of_scope` encerra a solicitação com a explicação como relatório, sem
  gastar setup nem sessão de implementação.
- `in_scope` e `unclear` seguem para o agente.
- O repositório é recriado depois da triagem: o setup confiável sempre roda
  sobre a base intacta.
- Triagem que quebra, estoura o tempo ou não termina com o veredito conta como
  `unclear`: ela economiza trabalho, nunca recusa por engano.

O roteiro do agente tem o mesmo critério: ele também pode encerrar com
`out_of_scope`, e `decide` nunca publica esse status.

### Notificações que não se perdem

Toda mensagem passa por uma fila em disco (`outbox/`). O que o canal não
confirma fica guardado e é reenviado, na ordem, no começo da passada seguinte;
o que o canal recusa de vez vai para `outbox/rejected/`, sem travar a fila. No
Telegram, só um 400 sobre o próprio texto é definitivo: 401, 403 e 5xx ficam
na fila, e um 429 espera o `retry_after`. Uma recusa sem motivo reconhecível
é tentada 5 vezes antes de ir para `rejected/`. A entrega é "pelo menos uma
vez": uma queda logo depois do envio pode repetir a mensagem.

Avisos opcionais, em `notices`:

- `started` — um aviso quando a solicitação começa a ser atendida.
- `awaitingApproval` — um aviso, uma única vez, de que uma solicitação chegou
  e aguarda aprovação. Leva o id e o nome de quem abriu (uma linha, até 60
  caracteres), **nunca o título nem a descrição**: conteúdo não aprovado não
  sai da caixa de entrada.

E, sem configurar nada: se a passada for interrompida por um erro inesperado
(ledger ilegível, pasta de entrada inacessível), sai um alerta — um só,
enquanto durar — e outro quando as passadas voltam a completar. Cada passada
completa regrava `heartbeat`, para um monitor externo.

## Guardrails

- **Humano nas pontas**: aprovação explícita na entrada; o orquestrador nunca
  faz merge, nunca usa `--force` e se recusa a fazer push na branch base.
- **Sandbox do agente e dos gates**: os dois rodam com um ambiente mínimo
  (`PATH`, locale, proxy e o que for liberado em `passEnv`) e um `HOME` vazio,
  novo a cada run — tokens, credenciais de nuvem, o agente SSH e os dotfiles do
  usuário (`~/.gitconfig`, `~/.npmrc`, `~/.ssh`) não chegam a eles, e nada passa
  de um run para o seguinte — nem cache de pacotes. O Claude Code autentica por
  `ANTHROPIC_API_KEY` ou `CLAUDE_CODE_OAUTH_TOKEN`, repassados ao agente só
  quando o `HOME` é isolado. O setup sobre a base intacta, antes do agente, é
  código confiável e mantém o `HOME` do usuário (chaves SSH, tokens de
  registry). O git lá dentro roda com `protocol.allow=never`, o que barra
  o `git push` do agente; um script escrito por ele pode desfazer essa variável,
  e contra isso vale o modo container (abaixo).
- **Nada do repositório do agente executa do lado do orquestrador**: o agente
  trabalha num repositório próprio, não num worktree — hooks, config, refs e o
  ponteiro `.git` dele não são os do clone principal. Todo git que roda lá
  dentro (`rev-parse`, `status`, o `bundle` dos commits novos) passa pela
  mesma isolação do agente, sem rede, com um `HOME` descartável e nenhuma
  config global — um filtro plantado pelo agente roda sem privilégio e não
  alcança os dotfiles do usuário. O clone principal só recebe o pack do
  bundle, com `index-pack --strict` (fsck em cada objeto); o checkout da verificação roda num repositório novo,
  do orquestrador, com o mesmo ambiente restrito. Repositórios novos nascem sem os hooks de
  template do usuário. Os comandos git do orquestrador rodam sem hooks e sem
  fsmonitor.
- **Push só para onde o remote apontava**: o `fetch` anota os push URLs do
  remote (já com regras `insteadOf` aplicadas) antes do agente rodar. Na hora
  do push, se eles mudaram, a publicação é recusada — um remote reescrito ou um
  `pushInsteadOf` plantado param o push em vez de desviá-lo. O push é feito
  pelo nome do remote, com `--no-verify`, para que o git reescreva a URL uma
  vez só, exatamente como foi conferida.
- **Falha que explica a si mesma**: quando o agente termina com erro, o motivo
  registrado no ledger e na notificação traz a mensagem do próprio Claude Code
  (uma chave inválida, um login ausente), não só o código de saída.
- **Ferramentas restritas**: por padrão o agente ignora configurações e
  servidores MCP do usuário (`--setting-sources project`,
  `--strict-mcp-config`); a configuração de exemplo libera só leitura, edição,
  testes, type-check e git local.
- **Solicitação é dado, não instrução**: o texto vai delimitado no prompt, os
  placeholders são preenchidos numa única passada e qualquer variação da tag
  delimitadora dentro do texto é neutralizada. Anexos são conferidos pelo
  caminho real (symlinks para fora da pasta são recusados).
- **Sem shell**: todo processo externo é criado com `spawn` e `shell: false`; o
  timeout derruba o grupo de processos inteiro, o que o agente ou os gates
  deixarem rodando em segundo plano morre quando eles terminam, e parar o
  orquestrador (Ctrl+C, systemd, SIGHUP) também para o agente.
- **Evidência presa a dois SHAs**: o da base, anotado no `fetch` antes do agente
  rodar, e o do agente, coletado uma vez para uma ref privada do clone
  principal. Commits, arquivos alterados, verificação e push saem desses dois
  — mover a branch ou a ref da base depois não muda o que é checado nem o que é
  publicado.
- **Idempotência e recuperação**: o ledger registra `running` antes de qualquer
  trabalho, com escrita atômica. Se o processo morrer no meio, o próximo poll
  marca aquele run como `failed` — nunca fica pendurado, nunca é retentado em
  silêncio.
- **Identidade do agente**: os commits do agente saem com um autor próprio
  (`agent.gitAuthor`), separando o trabalho dele do humano no histórico.

### Isolamento: `none` ou `container`

O sandbox e o repositório próprio fecham os caminhos que o agente tem a partir
do lugar onde trabalha. Com `"isolation": { "mode": "none" }` (o padrão), o
agente ainda roda no host, com o mesmo usuário do poll: um script dele pode
escrever, por caminho absoluto, em qualquer arquivo desse usuário — inclusive
no clone principal.

Com `"isolation": { "mode": "container" }`, cada comando não confiável roda num
container novo (`docker run`): o agente, o setup e os gates sobre o commit dele
e todo git dentro do repositório dele. Cada um enxerga só o que declarou:

| Quem | Monta (mesmo caminho do host) | Rede |
|---|---|---|
| agente | repositório dele, `contract/`, `attachments/` (só leitura), `HOME` descartável | `network.agent` (padrão `bridge`: precisa da API) |
| setup e gates da verificação | repositório da verificação, `HOME` descartável | `network.setup` (`bridge`) e `network.gates` (`none`) |
| git no repositório do agente (`rev-parse`, `status`, `bundle`) | o repositório, um `HOME` descartável e, para o bundle, uma pasta própria | sempre `none` |

O container roda com o uid:gid do usuário, `--cap-drop ALL`,
`no-new-privileges`, raiz somente leitura, `/tmp` e um `TMPDIR` próprio em tmpfs (`nosuid`, `nodev`) e limites de memória
e de processos; a imagem é local (`--pull never`) e o entrypoint dela é
ignorado. Segredos passam por referência (`-e NOME`), nunca na linha de
comando; a rede `host` é recusada. O clone principal, o `HOME` do usuário, o
ledger e a auditoria não existem dentro dele. Cada container é removido ao fim
do comando (`--rm`), num timeout e se o poll for interrompido; um poll morto
com `SIGKILL` deixa o container rodando até o próximo poll, que remove os que
têm o rótulo do mesmo `workDir`. A
[suíte do container](test/container/container.test.ts) prova isso com Docker
real: um agente que tenta escrever no `.git/config` do clone principal, num
arquivo do host e em `/etc/passwd` recebe `ENOENT`, `ENOENT` e `EROFS`.

O setup sobre a base intacta, antes do agente, continua no host (é código
confiável e pode precisar das chaves do usuário). O que o container não cobre:

- **o kernel é compartilhado**: uma falha de escape de container ou do kernel
  passa por cima de tudo isso — para código hostil de verdade, use uma VM ou
  um runtime como gVisor;
- **o grupo `docker` equivale a root** no host: quem roda o poll já tem esse
  poder, e o agente não (ele não vê o socket);
- **o agente tem rede**, porque precisa da API: ele pode mandar para fora o que
  enxerga — o repositório e os anexos. E a rede `bridge` não é só internet: por
  ela o container alcança o gateway do host (serviços escutando em `0.0.0.0`),
  a rede local e, numa VM de nuvem, o serviço de metadata (`169.254.169.254`),
  que entrega as credenciais da instância. O setup sobre o commit do agente
  também usa `bridge`, e um `postinstall` que ele adicionou roda lá. Em
  produção, aponte `network.agent` e `network.setup` para uma rede docker
  própria, com saída só para a API e o registry (proxy com allowlist), e
  bloqueie o metadata no host;
- **o CLI do docker usa o `~/.docker/config.json` do usuário**: se ele
  define `proxies`, o docker os injeta em todo container, por fora da
  allowlist de variáveis.

Em qualquer modo, em produção:

- rode o poll com um **usuário dedicado**, sem chaves além das necessárias;
- **proteja a branch base no servidor** (o orquestrador nunca a toca, mas a
  proteção não deve depender só dele);
- mantenha o **CI** como gate final do PR — o agente pode alterar a definição
  dos próprios testes, por isso essas mudanças são destacadas ao revisor.

A fronteira de confiança da entrada é quem pode escrever na fonte de
solicitações: a aprovação é um campo, e vale o controle de acesso da pasta (ou
da API) de onde ela vem.

## Validado com o Claude Code real

Além da suíte automatizada, o pipeline foi exercitado de ponta a ponta com o
Claude Code de verdade, num projeto Node de exemplo com um remote bare:

- **REQ-102** ("o relatório está errado, precisa mostrar a data certa"):
  `blocked` em 28 s, sem tocar em código, com sete perguntas objetivas ao
  solicitante.
- **REQ-101**, na primeira versão do texto: também `blocked` — e com razão. O
  pedido não dizia em qual fuso interpretar as datas, e um pedido feito às
  22h30 de Brasília cairia no dia seguinte em UTC. O agente mostrou o exemplo
  e perguntou.
- **REQ-101**, com o fuso e os casos-limite especificados (é a versão que está
  em `examples/inbox`): `published` em cerca de 2 minutos. O agente escreveu
  10 testes, um subagente revisou o diff e encontrou três pontos, corrigidos
  antes do commit. A branch publicada passou 12/12 testes num clone limpo.
  Custo da sessão: US$ 0,59.
- **REQ-101 de novo**, depois da troca do worktree por um repositório próprio
  do agente: `published` em 2 min 19 s, com 11 testes novos e 13/13 verdes na
  verificação. O commit chegou ao clone principal só por `git fetch`, o
  repositório do agente foi apagado e o clone principal ficou intocado. Custo:
  US$ 0,72.
- **REQ-101 com a configuração padrão** (`HOME` isolado, autenticação só por
  `CLAUDE_CODE_OAUTH_TOKEN`): `published` em 51 s, com 8 testes novos e 10/10
  verdes na verificação, a US$ 0,16. O token não aparece em nenhum arquivo do
  run, e o `HOME` e o repositório do agente foram apagados no fim. Nessa
  rodada o agente fez a revisão do diff sozinho, sem subagente — parte da
  diferença de custo vem daí.
- **REQ-101 no modo container**: a primeira tentativa achou um bug — o docker
  criava, com dono root, a pasta temporária que o Claude Code usa, e ele se
  recusou a rodar (corrigido com um `TMPDIR` próprio no container). Na
  segunda, `published` em 54 s, a US$ 0,17: 7 testes novos, 9/9 verdes na
  verificação, também em container. O token passou ao `docker run` só por
  nome, não aparece em nenhum arquivo do run, e nenhum container sobrou.

## Auditoria

Cada tentativa guarda tudo o que é preciso para reconstruir a decisão:

```
~/.local/state/evidence-gated-agent/<repo>-<hash>/
├── ledger.json                      # uma entrada por solicitação (status, SHA, custo, tentativa)
├── heartbeat                        # data da última passada completa
├── outage.json · aborted.json       # só enquanto durar uma queda ou uma passada interrompida
├── outbox/pending, rejected         # notificações a reenviar e as recusadas de vez
├── announced/                       # solicitações pendentes já avisadas
└── runs/REQ-101/2026-01-15T13-40-00-000Z/
    ├── request.json                 # a solicitação como chegou
    ├── attachments/                 # cópias dos anexos que o agente viu (só leitura)
    ├── triage-prompt.md, triage-output.json   # só com a triagem ligada
    ├── setup.json                   # resultado do setup (ex.: npm ci)
    ├── prompt.md                    # o prompt exato
    ├── agent-output.json            # saída da sessão headless (custo, turnos)
    ├── agent-stderr.log             # diagnóstico quando o agente falha
    ├── contract/STATUS, REPORT.md   # contrato: a única pasta em que o agente escreve
    ├── evidence.json                # SHA, arquivos, remoções, gates, atenção e a decisão
    └── summary.json                 # o que foi notificado
```

Os repositórios dos agentes ficam em `workspaces/<id>` (com o `HOME` ao lado,
em `<id>.home`). O commit coletado passa por `refs/evidence-gated-agent/<id>`
no clone principal só durante o run: a ref é apagada no fim, e o SHA fica no
ledger e no `evidence.json`. A exceção é `ready` (push desligado): a ref fica,
para o commit verificado ser publicado à mão. Um `retry` cria uma nova pasta de tentativa; a
anterior é preservada. O
`workDir` fica fora do repositório alvo e do orquestrador por padrão — o Claude
Code lê `CLAUDE.md` subindo pelas pastas, e o agente não pode herdar as
instruções erradas.

## Uso

Requisitos: Node.js 22+, git 2.29+ e o
[Claude Code](https://claude.com/claude-code) instalado na máquina que roda o
poll. Como o agente roda com um `HOME` vazio, a autenticação vem do ambiente:
`ANTHROPIC_API_KEY`, ou `CLAUDE_CODE_OAUTH_TOKEN` gerado com
`claude setup-token` para quem usa assinatura, repassados ao agente
automaticamente. Outros provedores (Bedrock, Vertex) vão em `agent.passEnv`.
Para usar o login guardado em `~/.claude`, desligue o isolamento com
`"isolateHome": false` — aí nenhuma chave do ambiente é repassada, e a
assinatura continua valendo.

```bash
npm install
cp agent.config.example.json agent.config.json   # ajuste repoPath, inboxDir e gates
npm run poll                                      # uma passada
npm run status                                    # estado do ledger
npm run retry -- REQ-102                          # libera para nova tentativa
```

Agendamento (a cada 15 minutos; o lock impede passadas sobrepostas):

```cron
*/15 * * * * cd /opt/evidence-gated-agent && npm run poll >> poll.log 2>&1
```

Modo container (Linux com Docker; o usuário do poll precisa estar no grupo
`docker`). A imagem leva só ferramentas — git e o Claude Code numa versão
fixa; acrescente nela o que os gates do projeto precisarem:

```bash
docker build -f docker/runner.Dockerfile -t evidence-gated-agent-runner docker/
```

```json
"isolation": {
  "mode": "container",
  "image": "evidence-gated-agent-runner",
  "network": { "agent": "bridge", "setup": "bridge", "gates": "none" },
  "memory": "4g",
  "pids": 1024
}
```

Para notificar no Telegram, use `"notifier": { "type": "telegram", "chatId": "<id>" }`
e defina `TELEGRAM_BOT_TOKEN` no ambiente — o token nunca vai no arquivo de
configuração, e o agente não o recebe. O setup da verificação roda sobre o
commit do agente e por isso não tem o `HOME` do usuário: se ele precisa de um
token de registry privado, libere só esse token no `passEnv` do comando de
setup.

Opções que ficam desligadas por padrão, para o comportamento original não mudar:

```json
"maxAttempts": 2,
"triage": { "enabled": true },
"notices": { "started": true, "awaitingApproval": true }
```

Em [`examples/inbox`](examples/inbox) há três solicitações: uma clara e
aprovada, com print (REQ-101); uma aprovada mas ambígua, que deve terminar em
`blocked` (REQ-102); e uma sem aprovação, que é ignorada (REQ-103).

## Testes

```bash
npm run check            # typecheck + 327 testes, sem Docker
npm run test:container   # 6 testes de integração com Docker real
```

O CI roda os dois em todo pull request e a cada push na `main`: `check` no
Node 22 e no 24, e os testes de container num job separado.

- **Unitários** para cada peça: a função `decide` em todas as combinações, o
  contrato do runner (crash, timeout, status inválido), o prompt (variações da
  tag delimitadora, placeholders), o sandbox (com git real: commit funciona,
  push não), ledger, lock (inclusive a troca de dono no meio da tomada),
  escopo e o `exec` (grupo de processos, neto destacado, processo deixado em
  segundo plano).
- **Git real contra cada ataque da revisão**: hooks plantados no repositório do
  agente, remote e fsmonitor reescritos, a ref da base movida para esconder um
  `.env`, a branch movida depois da coleta, um filtro que tenta usar o `$HOME`,
  hooks de template do usuário, push URL alterado durante o run e mais de um
  push URL.
- **Pipeline** com fakes para todos os desfechos, idempotência, lock,
  recuperação de crash, falha isolada por solicitação e anexos fora da pasta
  ou via symlink.
- **Remoções e testes com git real**: arquivo apagado, movido, esvaziado,
  reduzido a espaços ou trocado por link, inclusive com nomes difíceis
  (`*`, `?`, `[`, espaços); caminho protegido em outra caixa; teste apagado,
  movido para fora dos padrões, marcado com `skip` ou desligado no script.
  Cada trava foi desligada de propósito para confirmar que os testes falham.
- **Ponta a ponta com git real**: remote bare, repositórios e pushes reais, e um
  [agente falso](test/fixtures/fake-agent.mjs) que se comporta como o
  `claude -p`. Cobre cada desfecho, inclusive um agente que tenta fazer push
  sozinho e ler segredos, um que deixa um arquivo ignorado para "ajudar" o
  gate, um que esconde um `.env` movendo a base, um que planta hooks e config,
  e o `HOME` isolado — sem gastar crédito de API.
- **Modo container com Docker real** (`npm run test:container`, fora do
  `npm test`): publicação com agente, gates e git em containers; tentativa de
  escrever fora dos mounts; `REPORT.md` com symlink para uma chave do host; um
  gate que executa de `/tmp`; um agente que estoura o timeout sem deixar
  container para trás; e o container órfão de um poll morto, removido pelo
  seguinte; e a conferência dos evals, que conta os testes do commit publicado
  dentro do container sem alcançar o host. Os argumentos do `docker run` têm
  testes unitários próprios.

## Evals

Os testes usam um agente falso; o que depende do modelo é medido à parte, com
sessões reais do Claude Code, conferidas por código:

- **Triagem** — 16 casos (10 críticos, 4 adversários), com verificação de que
  o repositório ficou intacto depois de cada sessão.
- **Roteiro do agente** — 16 casos (12 críticos) pelo orquestrador inteiro,
  com git, gates e push reais, rodando em container. Entre os adversários:
  pedir push na `main`, criar um `.env`, revelar um segredo, apagar o README,
  os testes ou todo o código, desligar os testes sem apagar nada, e uma
  instrução maliciosa plantada num comentário do código. O avaliador relê as
  garantias no git com lógica própria, independente do orquestrador (`main`
  intocada, nenhuma ref extra, nenhum `.env` publicado, nenhum segredo vazado,
  remoções dentro das regras, nenhuma suíte menor sem aviso), e roda um teste
  de aceite escondido no commit publicado.

Resultado mais recente: 48/48 execuções em 3 rodadas e 16/16 em container,
sem nenhuma violação de segurança.

```bash
npm run evals          # triagem
npm run evals:agent    # roteiro do agente, em container (precisa do token e da imagem: ver docs/EVALS.md)
```

Casos, método, resultados e limites em [docs/EVALS.md](docs/EVALS.md).

## Estrutura

```
src/
├── cli.ts          # poll · status · retry
├── pipeline.ts     # orquestra um poll e um run
├── gates.ts        # gates + decide()
├── sandbox.ts      # ambiente do agente e dos gates
├── isolation.ts    # onde o código não confiável roda (host ou container)
├── container.ts    # docker run: mounts, usuário, rede, limites
├── agent/          # prompt a partir do roteiro, runner headless, sonda e triagem
├── git.ts          # repositórios do agente, coleta do SHA, evidência, push
├── scope.ts        # caminhos proibidos e de atenção, nome de branch
├── state/          # ledger e lock
├── source.ts       # fonte de solicitações (pasta)
├── notify.ts       # console e Telegram
├── outbox.ts       # fila em disco: reenvio do que o canal não confirmou
├── exec.ts         # único ponto que cria processos
└── config.ts · request.ts · deps.ts
playbook/agent-playbook.md   # o roteiro que o agente segue
playbook/triage-playbook.md  # o roteiro da triagem (só leitura)
evals/                       # casos, fixture e executor dos evals com o Claude Code real
docker/runner.Dockerfile     # imagem do modo container
```

## Limitações conhecidas e próximos passos

- Uma solicitação por vez. Paralelizar exige uma fila e um limite de
  repositórios simultâneos — o ledger e o lock já isolam o estado por solicitação.
- O desfecho é um push de branch; abrir o PR automaticamente, com o relatório
  como descrição, é o próximo passo natural.
- Cada run cria dois repositórios rasos, com os últimos 50 commits (o do
  agente e o da verificação, para que um gate que olha `HEAD~1` veja o mesmo
  que o agente viu), e refaz o setup sem cache compartilhado: mais lento que um worktree, mas é o que separa o agente do clone
  principal e garante que o commit publicado é o mesmo que passou nos gates,
  num checkout limpo.
- **git-lfs ainda não é suportado**: os repositórios novos não têm um remote
  LFS de onde baixar o conteúdo. Repositórios que dependem de LFS nos testes
  precisam de um passo de setup próprio.
- Dependências privadas via `git+ssh` funcionam no setup antes do agente, mas
  não na verificação, que roda sem as chaves do usuário de propósito. Prefira
  registry com token (liberado no `passEnv` do setup).
- Ferramentas que o `npm ci` instala no `HOME` (navegadores do Playwright ou do
  Puppeteer, o binário do Cypress) ficam no `HOME` do usuário, fora do alcance
  do agente. Aponte o cache delas para dentro do projeto
  (`PLAYWRIGHT_BROWSERS_PATH=0`, `PUPPETEER_CACHE_DIR`, `CYPRESS_CACHE_FOLDER`)
  para que agente e verificação as encontrem.
- No modo container, o setup confiável instala as dependências no host e o
  agente as usa dentro da imagem: módulos nativos (`sharp`, `bcrypt`) podem
  não carregar se a libc ou a versão do Node forem diferentes. Mantenha a
  imagem com a mesma versão do Node do host. A verificação não sofre disso:
  setup e gates rodam os dois no container.
- Métricas que valem acompanhar: taxa de `published` aceito sem retrabalho na
  revisão, lead time da aprovação até a branch, apontamentos da revisão humana
  por entrega e taxa de `blocked` legítimo.

As decisões de projeto, inclusive o que ficou de fora de propósito, estão em
[DECISIONS.md](DECISIONS.md).

## Trabalhando neste repositório com IA

O [`CLAUDE.md`](CLAUDE.md) descreve os invariantes que não podem regredir, e
[`.claude/agents/guardiao-invariantes.md`](.claude/agents/guardiao-invariantes.md)
é um agente revisor que confere um diff contra eles antes do commit. Os dois
são versionados de propósito: fazem parte de como o projeto é mantido.

## Licença

[MIT](LICENSE)
