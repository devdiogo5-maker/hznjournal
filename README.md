# Journal de trades crypto

Journal simples para registar trades **spot** e **futuros**, com preços ao vivo da MEXC.
Funciona no PC e no telemóvel, e os dados ficam sincronizados (Postgres no Railway).

## O que faz

- Login com um só utilizador (definido por variáveis de ambiente).
- Registo de trades: par, tamanho em USDT, preço de entrada, taxas, notas.
  Em futuros também direção (long/short) e alavancagem.
- Preço de saída opcional: sem saída a trade fica **Aberta** e depois fechas com um botão.
- Dashboard: resultado total, e uma secção para Spot e outra para Futuros,
  cada uma com a lista de trades e o lucro/perda (USDT e %).
- Trades abertas mostram o resultado a mudar em tempo real (preços da API pública da MEXC, sem chave).
- A moeda escolhe-se numa lista pesquisável (pares em USDT vindos da MEXC, spot ou futuros) e o preço atual preenche a entrada sozinho.
- Gráficos: evolução do portfolio (resultado acumulado) e resultado por trade, com filtro Total / Spot / Futuros.
- Seletor **USDT / USD / %** no topo: muda todos os valores da página e dos gráficos. A % é sobre a margem. USD assume 1 USDT = 1 USD.

### Como o resultado é calculado

- Long: `(preço − entrada) / entrada × tamanho − taxas`
- Short: `(entrada − preço) / entrada × tamanho − taxas`
- O **tamanho** é o valor da posição em USDT (nocional). Em futuros, a percentagem é sobre a margem (`tamanho / alavancagem`), como na MEXC.
- O par escreve-se como `BTCUSDT`. Em futuros, `BTCUSDT` corresponde ao contrato `BTC_USDT`.

## Instalar no Railway (recomendado)

1. Cria um repositório no GitHub e faz push desta pasta (o `.env` nunca vai, já está no `.gitignore`).
2. No Railway: **New Project → Deploy from GitHub repo** e escolhe o repositório.
3. No mesmo projeto: **New → Database → Add PostgreSQL**.
4. No serviço da app, separador **Variables**, adiciona:

   | Variável | Valor |
   |---|---|
   | `DATABASE_URL` | `${{Postgres.DATABASE_URL}}` (referência ao Postgres) |
   | `APP_USER` | o utilizador que quiseres |
   | `APP_PASSWORD` | uma password forte |
   | `SESSION_SECRET` | texto aleatório longo (`openssl rand -hex 32`) |

5. **Settings → Networking → Generate Domain**. Abre o link e entra.

A tabela é criada sozinha no primeiro arranque. No telemóvel, abre o link e usa
"Adicionar ao ecrã principal" para ter um atalho.

## Correr no teu PC (opcional)

Precisas de Node 20.6 ou superior e de um Postgres (local, ou o do Railway pela URL pública).

```bash
cp .env.example .env     # e preenche os valores
npm install
npm run dev              # abre http://localhost:3000
```

## Estrutura

```
server.js          API, login, preços MEXC, Postgres
public/index.html  páginas e formulário
public/style.css   estilos (claro/escuro, PC e telemóvel)
public/app.js      dashboard, cálculos e preços ao vivo
```

## Notas

- Os preços vêm de `api.mexc.com` (spot) e `contract.mexc.com` (futuros). Se um par não existir, a trade mostra "sem preço" e o resto continua a funcionar.
- A app **não** liga à tua conta MEXC: os registos são manuais.
- Faz backup de vez em quando: no Railway, o Postgres tem a opção de backups no separador do serviço.
