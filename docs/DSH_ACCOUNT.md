# インストール済みDSHのログインを使う

DSHのアカウントログインと、DeepSeek APIキーは別の認証方法です。
このPCでは2026-10-20に、既存DSHのログインで公式モデル一覧を取得し、`deepseek-flash`を確認しました。
Bridgeの`credentials dsh`は同じ読み取り専用診断を実行します。モデル生成は行いません。

    bridge.cmd credentials dsh

このPCの接続は実モデルの並列demo後に有効化済みです。主担当は`dsh-account-flash`で、light/complexの既定値もDSHです。
DSHは[単発委譲](DSH_PRIMARY.md)を使って、無料OpenCodeへ小作業を渡せます。
Grokへ渡す手順は[更新した並列監督手順](prompts/Grok並列監督に貼る.txt)です。

キー不要のDSH接続には、modelの`authRef: "dsh-owner-login"`を使います。
既存の`$DSH_HOME/.credentials.yaml`、未指定なら`%USERPROFILE%/.dsh/.credentials.yaml`を、固定版DSHの公式ライブラリで読み取ります。
認証ストアはコピー・書き換え・移行しません。サインアウトや自動ログインも行いません。
ログイン期限切れなどで診断が失敗したら、DSHアプリでログインしてから再診断してください。

アカウント認証を使っても、モデルの利用はDeepSeekの残高・付与残高から消費されます。
この接続も`billing: "api"`として既存の`deepseek-monthly`へ集計し、OpenCode/APIキーのDSH接続と合わせた使用量を記録します。
既定の`billing.mode: "observe"`は残額確認を毎回の実行条件にせず、超過予約をoverdraftとして記録します。`"strict"`では従来どおり送信前に停止します。
請求額そのものではなく、公式ピーク単価による保守的なUSD見積もりで管理します。DSHアプリを直接使った分はBridge台帳の対象外です。
APIキー不要と、無料・定額使い放題は同じ意味ではありません。

実ログインのトークンを保持するのはBridgeだけです。DSH作業者には案件専用ゲートウェイの一時トークンを渡します。
ゲートウェイは公式`https://api.deepseek.com`のMessages APIで`deepseek-flash`だけを許可し、各リクエスト前に現在のログインとモデル提供状況を再確認します。
アカウントの切り替え、サインアウト、モデルの非提供、必要版の不一致があれば新しい生成を止めます。
使用量が分からなければ予約額を未精算として残します。strictでは追加課金を止め、observeでは記録して同じタスクを続けます。

OpenCode用の`deepseek-v41-flash` / `deepseek-bridge-key`は従来のAPIキー方式です。
DSHのアカウントトークンをOpenCodeへ渡したり、別プロトコルや別サービスへ転用することはしません。
現在使う`opencode-free`は公式OpenCodeの無料モデルを使い、DeepSeek APIキーもDSHトークンも渡しません。APIキー方式の有効化は今回の要件に含めません。

実モデルの並列検証は`node scripts/check-dsh-account-parallel.mjs`です。
実際のFlash利用が発生し、待機中の本体サービスを一時停止して同じ月5 USD台帳を排他的に使います。
専用demoでDSHとCodexを別worktreeに分け、子作業の独立テスト・Codexレビュー・全体テスト・統合レビュー・明示的完了判断まで確認します。
検証後は本体サービスを起動し、実利用記録を保持します。検証前の予算バックアップを戻して使用額を消すことはありません。

公式資料:

- [DSHアカウント認証とモデル一覧](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/llm/llm-deepseek-account/README.md)
- [DSH認証ストア](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/credentials/credentials-local/README.md)
- [DeepSeekのモデルと価格](https://api-docs.deepseek.com/quick_start/pricing/)
