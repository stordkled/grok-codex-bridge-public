# runtimeAccess 改善候補の採否（A–D）

`hostLocal` / `runtimeAccess` の master 統合（HEAD `0096af2`）後に行った、次回に備えた改善候補の検討結果です。
既定の隔離、秘密の常時拒否、全開放キーなしという前提は変えません。

`bridge.config.json` は Git 管理外で、作業コピー（worktree）には含まれません。設定の反映は所有者が実フォルダーで行います。
今回も `bridge.config.json` は変更していません（下の「A」は推奨例の追記のみ）。

## 結論の要約

| 候補 | 採否 | 理由（短く） |
|---|---|---|
| A. example-app の `runtimeAccess` 推奨例を docs に追記 | 適切（docs のみ） | 設定例は実害がなく、`requirePlanOptIn` と秘密拒否を前提にできる。反映は所有者手順 |
| B. localhost 取得を「登録ポートの限定パス GET」へ拡張 | 保留（実装しない） | 現行の `/` 固定で用途は足りる。パス allowlist は検証面が増えるため別 plan で設計・テストする |
| C. `commands` に固定 argv テンプレ／許可サブコマンドを追加 | 不適切（当面） | 引数文法の再実装になり、完全一致1行の検証容易性を失う。docs の列挙運用で足りる |
| D. apply の未コミット・`*.bak`・HEAD ずれ | 適切（docs＋メッセージ改善） | 原因が分からないと復旧できない。自動 stash・自動 apply 再試行はしない |

## A. example-app 向け設定例 — 適切（docs 追記のみ）

example-app は `node server.mjs` で起動し、既定ポートは 3000、参照データは `data/` 配下という前提の設定例です。
内部で PowerShell を呼ぶ `start-app.cmd` と、`.env` を参照する `npm start` は、どちらも `commands` に登録しません。
`commands` は登録した1行の完全一致だけで、ワーカーは行を組み立てられません（実行時は Bridge が `Set-Location` を前置した固定行をシェルで起動します）。
`$node` 置換は checks 用で、`runtimeAccess.commands` にはありません。そのため `node` は PATH 解決になり、絶対パス引数は validator が拒否します。

推奨（最小・まずこれ）: 所有者が起動済みの 3000 を GET `/` で読むだけ。`commands` は空にします。

    "example-app": {
      "root": "C:/path/to/your-project",
      "checks": [{ "command": "$node", "args": ["--test", "test/acceptance.test.mjs"] }],
      "runtimeAccess": {
        "enabled": true,
        "requirePlanOptIn": true,
        "commands": [],
        "liveRead": ["data"],
        "allowLocalhost": true,
        "localhostPorts": [3000]
      }
    }

任意（サーバー起動も作業者に許す場合）: `"commands": ["node server.mjs"]` を追加します。
常駐プロセスの寿命は Bridge の管理外なので、使ったあとは所有者が 3000 のプロセスを確認・停止してください。
起動のたびに `.env` を読むサーバーは、shell が OS のファイル隔離ではないため、秘密を読まない処理だと確認できた場合だけ登録します。

注意（A の条件）:

- `requirePlanOptIn: true` のままにし、plan 側の `runtimeAccess: true` と両方そろったときだけ許可します。
- そのポートが秘密（APIキー、トークン、`.env` の値）を応答するなら `allowLocalhost` を付けません。`/` だけでも秘密を返す経路は許可しません。
- `liveRead` は `data` のような読み取り専用の相対パスだけにします。`.env`、`.bridge`、`credentials.json`、鍵ファイルは登録しても拒否されます。
- 反映は所有者の手順です。`bridge.cmd status` / `bridge.cmd plan status` で稼働中がないことを確認 → `bridge.cmd stop` → `bridge.config.json` 編集 → `bridge.cmd start` → `bridge.cmd doctor`。作業者や監督Botにこの編集をさせません。
- サービスを止められない状況では設定を反映しません（起動中の Bridge は起動時の設定を使います）。長時間デーモンを勝手に落とさないでください。

## B. localhost の限定パス GET — 保留（実装しない）

現行は `src/core/localhost-fetch.mjs` が `127.0.0.1:<登録ポート>/` への GET だけを行い、リダイレクト・任意URL・追加引数・認証ヘッダーを拒否し、5秒・64 KiB で打ち切ります。
コマンド行は Bridge が登録ポートから生成し、作業者は文字列を作れません。この「1ポート1パス」の狭さが安全側の根拠なので、今回は広げません。

理由:

- example-app の用途（トップページ／`/` の health 的読み取り）は現行で足りる。必要という根拠がまだない。
- パスを許可すると、認証なしで読めるローカル API のうち秘密に近いもの（設定・セッション・ログ）まで届く可能性が上がる。ポート許可より粒度が細かい分、誤登録の影響が読みにくい。
- 実装するなら設定キー追加（未知キー拒否の更新）、helper の argv 検証、パスの正規化（先頭 `/`、`..`、`%2e`、クエリ・フラグメント拒否）、リダイレクト拒否の維持、テスト追加が必要で、最小差分では収まらない。

将来の設計方針（採用する場合）:

- オーナー登録の allowlist 方式にする。例: `localhostPaths: [{ "port": 3000, "path": "/api/summary" }]` のように (ポート, パス) の完全一致だけを許可し、クエリ文字列は禁止。
- 生成コマンドは引数を `port` と `path` の2個に固定し、helper 側でも登録値と一致するか再検証する。
- POST・PUT など状態を変えるメソッドは今回のスコープ外のまま。状態変更は「読み取り専用の参考データ」という現在の前提を崩すため、別の設計・別の同意が必要。
- 追加時は「リダイレクトは追わない」「Content-Type を限定する」を維持し、127.0.0.1 以外を拒否するテストをセットで追加する。

## C. commands の argv テンプレ／サブコマンド許可 — 当面不適切

現行の `commands` は「登録した1行の完全一致」で、ワイルドカード・変数展開・シェル演算子・インラインコード・絶対パス／親パス引数を拒否します。
テンプレート（可変引数）やサブコマンド許可を足すと、この小さな argv 文法を Bridge 側で再実装することになり、引用・パス解決・リンク経由のすり抜けの検証面が増えます。得られる利便性に対してリスクが見合いません。

当面の運用（docs で明示）:

- 引数が可変の処理（例: `research:expand`）は、実際に使う組合せを1行ずつ列挙して登録します。
  例: `"commands": ["node scripts/research-expand.mjs --mode base", "node scripts/research-expand.mjs --mode wide"]`
- 列挙にない引数が必要になったら、その時点で所有者が1行追加してサービスを再起動します（案件の中から追加はできません）。
- 引数の組み合わせが増え続ける処理は、`commands` ではなく固定スクリプト側に既定値を持たせ、登録行を増やさない形に寄せます。

## D. apply の未コミット・`*.bak`・HEAD ずれ — 適切（docs＋メッセージ改善）

実装した改善（`src/core/workspaces.mjs`）:

- 未コミット検知: ブロックしたファイルの一覧（先頭20件、残数付き）をメッセージに含める。どの `*.bak` が原因か分かるようにする。
- HEAD ずれ: 期待した baseHead と実際の HEAD を短縮SHA（12桁）で示す。`Original project HEAD changed` の文言は残す。

変えないこと: 自動 stash、未コミットファイルの削除、HEAD を進めたままの自動 apply 再試行はしません。`*.bak` や未コミット変更は所有者が確認してから消すか退避します。

運用の注意（docs）:

- apply 前に対象リポジトリで `git status --porcelain` を確認し、`*.bak`・エディタの一時ファイル・作業メモを残さない。`publish.paths` を登録していないプロジェクトは、未コミットがあると apply の前提チェックで止まります。
- master が進んだ（別の変更が入った）場合は、その plan をそのまま自動 apply できません。差分を確認し、必要なら新しい plan を baseHead から作り直します。旧 plan を書き換えて再開しません。
- `.bridge`、`state.json`、`plans.json`、`budget.json` は削除・巻き戻ししません。

## 残課題

- B を採用する場合は別 plan（設定キー・helper・テストをまとめて）。今回は実装していません。
- example-app のローカルポートに対する実 DSH での通し確認は未実施です。設定を反映した所有者が、plan の `runtimeAccess: true` で GET `/` が1回通ることを確認してください。
- この文書の A の設定例は反映用の雛形で、`bridge.config.json` へ自動適用するものではありません。
