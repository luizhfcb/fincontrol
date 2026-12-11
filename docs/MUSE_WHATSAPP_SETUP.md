# Integração FinControl Web + Meta Muse AI (WhatsApp)

Registre gastos, entradas, consulte o resumo do mês e desfaça lançamentos direto pelo WhatsApp usando o **Meta Muse** conectado à API do FinControl Web.

O sistema usa **autenticação multi-usuário self-service**: o administrador configura o servidor **apenas uma vez** com uma única variável de ambiente, e **qualquer usuário** gera sua própria chave pessoal direto dentro do FinControl.

---

## Passo 1 — Configuração única do administrador (1 vez só)

1. **Baixar o JSON da Conta de Serviço no Firebase Console:**
   - Acesse o [Firebase Console](https://console.firebase.google.com/) e abra o projeto do FinControl.
   - Clique na engrenagem **⚙️ Configurações do projeto** → aba **Contas de serviço**.
   - Clique em **Gerar nova chave privada** → **Gerar chave**.
   - Guarde o `.json` em local seguro e **nunca envie para o Git**.
   - *(Opcional — para converter em Base64 de 1 linha no PowerShell:)*

     ```powershell
     [Convert]::ToBase64String([IO.File]::ReadAllBytes("C:\caminho\para\service-account.json"))
     ```

2. **Adicionar a única variável obrigatória na Vercel:**
   - Acesse a **Vercel** → projeto **FinControl** → **Settings** → **Environment Variables**.
   - Adicione `FIREBASE_SERVICE_ACCOUNT_JSON` (com o conteúdo do `.json` puro ou Base64) para *Production*, *Preview* e *Development*.
   - Faça um **Redeploy** na Vercel (**Deployments** → menu `⋯` → **Redeploy**).
   - *(Teste rápido)* Abra `https://controlfin1.vercel.app/api/muse?action=openapi` no navegador — deve retornar o JSON da especificação OpenAPI.

3. **Publicar as regras do Firestore (`firestore.rules`):**
   - No [Firebase Console](https://console.firebase.google.com/), abra **Firestore Database** → aba **Regras**.
   - Copie o conteúdo atualizado do arquivo `firestore.rules` deste repositório (que inclui a coleção protegida `apiTokens/{tokenHash}`) e clique em **Publicar**.

> **Fallback opcional:** se desejar manter tokens estáticos via ambiente além das chaves self-service, você ainda pode definir `FINCONTROL_MUSE_TOKEN` + `FINCONTROL_USER_UID` ou `FINCONTROL_MUSE_USERS` na Vercel (totalmente opcional).

---

## Passo 2 — Gerar sua chave pessoal dentro do FinControl (qualquer usuário)

1. Abra o **FinControl Web** e faça login com sua conta Google.
2. Acesse **Mais → WhatsApp & Muse AI**.
3. Clique em **Gerar chave de conexão**.
4. **Copie a chave gerada (`fc_...`)** — por segurança, ela é exibida apenas no momento da criação (o FinControl armazena somente o hash SHA-256 no Firestore).
5. **Copie o prompt pronto** exibido na tela.

> Você pode revogar ou gerar uma nova chave a qualquer momento na mesma tela.

---

## Passo 3 — Colar no Meta Muse e usar no WhatsApp

1. Abra o chat com o **Meta Muse** (no WhatsApp ou no app do Muse) e **cole o prompt pronto** copiado no Passo 2:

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

2. Quando o Meta Muse abrir o **Secure Credentials Store**, cadastre a chave `fc_...` copiada no Passo 2 como **Bearer Token**.
3. **Pronto!** Comece a mandar mensagens naturais no WhatsApp:
   - **Registrar despesa:** `"Gastei 45,90 no almoço hoje"`
   - **Registrar entrada:** `"Recebi 1.500 de freela em Trabalho"`
   - **Carteira compartilhada:** `"Lança 180 de supermercado na carteira Casa"`
   - **Resumo do mês:** `"Como estão meus gastos deste mês no FinControl?"`
   - **Desfazer lançamento:** `"Desfaz o último lançamento no FinControl"`

> **Segurança:** nunca cole sua chave `fc_...` como mensagem comum no chat do WhatsApp — cadastre-a apenas no **Secure Credentials Store** do conector. Se achar que a chave vazou, revogue-a imediatamente em **Mais → WhatsApp & Muse AI**.
