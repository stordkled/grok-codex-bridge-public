# DSH主担当とOpenCodeの単発委譲

2026-10-20に合意した構成です。Grokが全体を監督し、DSHが主担当として実装します。OpenCodeは小さな依頼を1件実行して終了し、結果をDSHへ戻します。最終レビューと統合はCodexです。

```mermaid
flowchart TD
  G[Grokの目標と監督] --> D[DSH主担当]
  D -->|小作業を依頼して待機| B[Bridgeの共通キュー]
  B --> O[OpenCode / 無料DeepSeek]
  O --> T[独立テストとCodexレビュー]
  T -->|結果と確認済み変更| D
  D --> R[Codexレビュー・統合・全体テスト]
  R --> G
```

## 担当と費用

- Grok: 目標の設定、planの登録、continue/complete/blockedの判断だけを行います。実装・調査・コマンド実行・統合・公開は行いません。
- `dsh-account-flash`: 既存DSHログイン、`deepseek-flash`。light/complexの既定担当で、実装の主担当です。
- `opencode-free`: 公式OpenCode 2.0.32、built-in `opencode/deepseek-v4.1-flash-free`。APIキーを渡さず、各起動で現在のモデル一覧と全価格tierのゼロを確認します。タイトル・要約・圧縮も同じ無料モデルを指定します。
- `codex-main`: ChatGPTログインの専用Codex。review/integrateの既定担当として、独立レビュー・統合・公開前確認を行います。
- 有料OpenCode・APIキー方式DSHは無効のままです。無料枠終了、非提供、403/429等では有料へ切り替えません。

予算・課金の確認は毎回は求めません。既定の`billing.mode: "observe"`では、登録済みの無料枠と既存アカウント経路をそのまま使い、
共通台帳は使用量の記録と超過（overdraft）の可視化に使います。strictにすると残額不足・使用量不明で有料リクエストを止めます。
どちらの場合も、新しい有料プロバイダ・APIキー・モデルの自動追加や切替はしません。

無料モデルの提供は期間限定です。[OpenCode公式モデル一覧](https://opencode.ai/v2/docs/console/models/)と[無料chatの認証条件](https://opencode.ai/v2/docs/console/api/inference/)を2026-10-20に確認しました。DSHのログイン利用は無料とは限らず、引き取り時も同じ共通台帳へ使用量を記録します（既定はobserve）。

## 単発委譲の動作

主担当の通常のplan taskに`worker: "dsh-account-flash"`を指定します。既定roleだけでもDSHを選びます。
Bridgeは主担当へ次の委譲形式を案内します。DSHがターン末尾に返した場合だけ受理します。

````text
```bridge-delegate
{"tasks":[{"id":"docs","goal":"README.mdだけを指定の文章へ修正する","checkProfile":"docs"}]}
```
````

`checkProfile`は所有者が登録したものだけ指定でき、省略時はプロジェクトの標準チェックです。worker/model/任意コマンドの追加指定は受け付けません。

Bridgeが主担当の途中変更をチェックポイントとして保管し、そのcommitから子専用worktreeを作ります。主担当のプロセスとゲートウェイを閉じて枠を返してから、子を共通キューで開始します。既定8枠（最大12）はレビュー・統合・旧案件とも共通です。

子は作業を1回だけ実行します。成功時は独立チェックとcommitに対応したCodexレビューを通し、確認した差分を主担当へ取り込みます。失敗時の差分は自動適用せず、理由と結果を主担当へ返します。主担当は同じ子依頼を再試行せず、自分で引き取ります。取り込み競合は主担当のコピーに保持して修正します。

子はさらに子を作れません。同じIDや同じ依頼内容の再登録も拒否します。全体の追加指示10回に委譲を含め、期限（既定480分、`limits.maxMinutes`）・進展なし3回を維持します。
承認拒否・通信切断・レビュー接続失敗は、同じタスクを自動で再開します（`limits.maxAutoRetries`、既定2回）。
資格情報の変更、有料プロバイダへの切替、データ破壊、公開後のdeploy失敗、再起動は従来どおり案件を止めて相談します。

これは専用Bridge内のDSHに追加する機能です。通常のDSHデスクトップアプリの設定や、Grokの既存routineをこの設定だけで書き換えるものではありません。

## 公開

登録プロジェクトに`publish.paths`を書けば、planの完了判断後に統合済みcommitを元ブランチへfast-forwardし、登録したリモート（省略時はorigin）とブランチへpushします。`enabled:false`で無効になります。
`branch`と`remote`は省略でき、省略時は現在のブランチとoriginを使います。登録済みの値と実測値が一致しない場合は公開しません。
`.env`、鍵ファイル、`credentials.json`らしきパスは、`publish.paths`に含まれていてもcommitしません（`.env.example`などの見本は除く）。
公開対象外の未コミット変更はcommitせず、そのまま残します。統合された変更と重なる場合だけ反映前に停止します。
Grokは公開先・認証・deployコマンドを追加しません。これらは所有者がbridge.config.jsonへ登録します。

## 検証

`node scripts/check-dsh-primary.mjs`は専用demoで実DSH→無料OpenCode→結果の返却→DSH再開→Codexレビュー・統合を確認します。稼働案件が0の時だけ本体を一時停止し、検証後に復帰します。DSH利用分は同じ本体の月台帳へ残します。
結果の`freeChildVerified`は無料モデルの実編集が成功したか、`fallbackVerified`は子の失敗をDSHが引き取ったかを区別します。
