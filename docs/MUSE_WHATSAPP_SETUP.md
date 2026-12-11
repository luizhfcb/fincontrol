# Integração FinControl Web + Meta Muse AI (WhatsApp)

Registre gastos, entradas, consulte o resumo do mês e desfaça lançamentos direto pelo WhatsApp usando o **Meta Muse** conectado à API do seu FinControl Web.

---

## Passo 1 — Pegar as credenciais no Firebase Console

1. Acesse o [Firebase Console](https://console.firebase.google.com/) e abra o projeto do FinControl.
2. **Baixar o JSON da Conta de Serviço (`FIREBASE_SERVICE_ACCOUNT_JSON`):**
   - Clique na engrenagem **⚙️ Configurações do projeto** → aba **Contas de serviço**.
   - Clique em **Gerar nova chave privada** → **Gerar chave**.
   - Um arquivo `.json` será baixado no seu computador (guarde-o em local seguro e nunca envie para o Git!).
3. **Descobrir o seu UID (`FINCONTROL_USER_UID`):**
   - No menu lateral, abra **Authentication** → aba **Users**.
   - Localize o seu e-mail do Google e copie o valor da coluna **UID do usuário**.

---

## Passo 2 — Configurar as 3 variáveis na Vercel

1. Abra o **PowerShell** e gere um token secreto aleatório bem forte para usar como `FINCONTROL_MUSE_TOKEN`:

   ```powershell
   $bytes = New-Object byte[] 32
   [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
   [Convert]::ToBase64String($bytes) -replace '\+','-' -replace '/','_' -replace '=',''
   ```

   *(Opcional: se preferir converter o arquivo `.json` baixado no Passo 1 para Base64 em uma linha, rode no PowerShell:)*

   ```powershell
   [Convert]::ToBase64String([IO.File]::ReadAllBytes("C:\caminho\para\service-account.json"))
   ```

2. Acesse a **Vercel** → seu projeto **FinControl** → **Settings** → **Environment Variables** e adicione estas **3 variáveis** (para *Production*, *Preview* e *Development*):

   | Variável | Valor |
   | --- | --- |
   | `FIREBASE_SERVICE_ACCOUNT_JSON` | Conteúdo do `.json` baixado no Passo 1 (JSON puro ou Base64) |
   | `FINCONTROL_MUSE_TOKEN` | O token aleatório gerado no PowerShell acima |
   | `FINCONTROL_USER_UID` | O seu UID copiado do Firebase Authentication |

   > **Modo Família (opcional):** se quiser que outro familiar também lance pelo WhatsApp usando o próprio token, adicione a variável `FINCONTROL_MUSE_USERS` com um JSON no formato `{"token-pessoa-1":"uid-1","token-pessoa-2":"uid-2"}`.

3. Faça um **Redeploy** na Vercel (**Deployments** → menu `⋯` no deploy mais recente → **Redeploy**) para ativar as variáveis.
4. *(Teste rápido)* Abra `https://controlfin1.vercel.app/api/muse?action=openapi` no navegador — deve aparecer o JSON da especificação OpenAPI.

---

## Passo 3 — Conectar no Meta Muse (Prompt pronto)

Abra o chat com o **Meta Muse** (no WhatsApp ou no app do Muse) e **cole exatamente o prompt abaixo**:

```text
Crie um Custom Connector chamado "FinControl" usando esta especificação OpenAPI:
https://controlfin1.vercel.app/api/muse?action=openapi

Autenticação: Bearer Token (HTTP Bearer).
Armazene o meu token de acesso exclusivamente no seu Secure Credentials Store — NÃO peça para eu colar o token como mensagem comum no chat; abra o fluxo seguro de credenciais para eu cadastrar o Bearer Token.

Regras para usar o conector FinControl:
1. Sempre responda em português do Brasil, de forma curta e clara.
2. Quando eu mencionar um gasto, compra, conta paga ou saída, use createTransaction com type="expense". Quando eu mencionar salário, pix recebido, venda, entrada ou ganho, use type="income".
3. Se eu mencionar uma carteira (ex.: "Casa", "Viagem") ou se você não tiver certeza das minhas categorias/carteiras atuais, chame getContext primeiro para conferir os nomes exatos.
4. Se eu não disser a carteira, deixe o padrão (Pessoal). Se eu não disser a data, deixe em branco (hoje).
5. Após registrar um lançamento, confirme em 1 linha: valor, descrição, categoria, carteira e data.
6. Quando eu pedir para desfazer o último lançamento, use deleteTransaction com last=true.
```

> **Segurança:** nunca cole seu `FINCONTROL_MUSE_TOKEN` como texto solto no chat do WhatsApp. Cadastre-o apenas no **Secure Credentials Store** do conector do Meta Muse.

---

## Passo 4 — Comandos de teste no WhatsApp

Depois de salvar o token no Secure Credentials Store, teste mandando mensagens naturais para o Meta Muse:

- **Registrar despesa:** `"Gastei 45,90 no almoço hoje"`
- **Registrar entrada:** `"Recebi 1.500 de freela em Trabalho"`
- **Carteira compartilhada:** `"Lança 180 de supermercado na carteira Casa"`
- **Resumo do mês:** `"Como estão meus gastos deste mês no FinControl?"`
- **Desfazer lançamento:** `"Desfaz o último lançamento no FinControl"`
