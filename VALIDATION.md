# 検証記録

## 2026-10-22 新方針への更新

- `limits.maxMinutes`の設定例・コード上限を240分に統一し、`maxConcurrent`は上限12・設定例の既定8に広げた。既存の60分・5枠の設定も読み込める。
- `billing.mode`の既定を`observe`（記録のみ、登録済み経路を止めない）とし、`strict`で従来の送信前停止を選べるようにした。新しい有料プロバイダ・APIキー・モデルへの切替はしない。
- `publish.paths`を登録したプロジェクトを既定で公開可能にし、`branch`/`remote`の省略、公開対象外の未コミット変更の保持、秘密ファイルらしきパスの拒否を実装した。
- 承認拒否・通信切断・レビュー接続失敗を同じタスクで自動再開（既定2回）。イベント溢れ・危険な操作・公開失敗・再起動は停止のままにした。
- `test/bridge.test.mjs`と`test/coordinator.test.mjs`を追随して更新・追加した。実行コマンドは`node --test test/*.test.mjs`。この作業環境ではコマンドを実行していないため、結果は統合時の独立テストで確認する。
- 稼働中サービス・`.bridge`・既存プロジェクト設定には触れていない。設定更新と再起動の手順はREADMEに記載した。

## 2026-10-21 ユーザー依頼の一連の実機テスト

- Grokへ専用デモを1件依頼し、DSH主担当→無料OpenCodeでREADME作成→Codexの子レビュー→DSHへ返却して集計関数を修正→Codexレビュー・統合→Grokのcompleteまで、同じplanで通過しました。
- 固定requestIdで登録1件、子の作業1回、無料モデルの実使用成功、引き取り・子の再試行・有料モデルへの変更なしです。
- 修正前は5テスト中4件失敗、修正後は5件すべて成功。反映後に別実行した独立テストも5件成功しました。対象ファイルのみ変更され、テストと.gitattributesは不変でした。
- OpenCodeは`opencode/deepseek-v4.1-flash-free`、DSHは`deepseek-flash`、レビュー・統合は`codex-main`を使用し、DSH生成のusageはすべて確定しました（使用量不明0件）。

## 2026-10-21 Grok接続・routine再開・5子作業

- 5子作業が同時に全5枠を使い、主担当のチェックポイントからそれぞれ実行し、結果を一度だけ返却・統合する自動テストを追加・通過しました。
- Grok自身が固定requestIdの受け入れplanを1件登録し、CodexとDSHを別worktreeで動かし、独立テスト・Codexレビュー・統合チェック/レビューを確認してcompleteを送信、completedになりました。
- 定期監督routineについても新plan手順の反映と稼働を確認済みです（現行の共有監督方針は1時間間隔）。
- 実案件の公開先・公開手順は変更していません。今回のplanはdemoへのローカル反映のみです。

以下は各日付時点の記録です。現在の状態は[IMPLEMENTATION_STATUS.md](IMPLEMENTATION_STATUS.md)を参照してください。

## 2026-10-20 DSH主担当・無料OpenCode単発委譲

- 実DSHが委譲していったん終了し、実無料OpenCodeが別worktreeでREADMEを編集。独立テスト・Codexレビュー後に変更をDSHへ戻し、DSHがロジックを完成、全体チェック・レビュー・統合・反映まで成功。
- テストを保持し、対象ファイルのみ変更。OpenCodeへAPIキーを渡さず、無料モデルの現在のゼロ価格も照合しました。
- 最初の長い子IDによるWindows Git失敗を短い内部IDへ修正。次のツール承認要求では停止し、file-only指示を明示して再確認しました。
- 主担当の1枠での委譲・返却、失敗引き取り、キャンセル、再試行/再帰拒否、価格不明・非ゼロ拒否を自動テストで検証。DSH分の実usageはすべて確定（使用量不明0件）、無料OpenCodeは有料台帳へ請求予約を作りません。

## 2026-10-20 DSHの既存ログイン接続

- DSHのAPIキーなしの既存アカウントログインで、公式モデル一覧・実V4.1 Flashの編集・使用量取得を確認。
- 実DSHと実Codexを別worktreeで同時実行し、独立テスト・子作業レビュー・統合テスト・統合レビュー・最終判断・元demoへの反映までcompleted。
- 初回の改行変換による統合チェック停止を検出し、LFを明示した検証用リポジトリで再確認。使用量不明0件を確認しました。

以下は日付時点の過去の記録です。現在の状態は[IMPLEMENTATION_STATUS.md](IMPLEMENTATION_STATUS.md)を参照してください。

## 2026-10-19 複数ハーネス版0.2.0

- 並列性のテストは起動時間に依存しないbarrierで実際の重なりを確認。停止中のcheck/worktree作成、依存順、共通context、profile、課金不明時の親目標停止、review再試行、イベント重複・逆順・別契約・overflowも検証。
- Codex・OpenCode・DSHの実バイナリで接続初期化と所有プロセス終了を確認（モデル呼び出し0回）。
- 実OpenCodeと実DSHをローカル模擬モデルにつなぎ、許可編集・範囲外・秘密ファイル・読み取り専用・junction・停止を検証。
- 専用Codexプロセスでは入れ子のagentとgoal機能、継承アプリ・MCP等を無効化。実バイナリで初期接続を再確認。
- 実OpenCode/DSHの同一セッション続行、許可読取と範囲外/.env/junction拒否、shell禁止も確認。2026-10-21からprofileはfile tools＋web fetch（公開http/httpsのみ、レビューでは無効）、shellは引き続き禁止。[設計との照合](COMPLETION_AUDIT.md)に対応表あり。
- 実案件のGitHub push・外部deployは実施していない。公開動作は一時bareリポジトリへの実pushと、deploy失敗時の段階保持テストで検証。

以下は以前の検証記録です。現在の未完了項目は[IMPLEMENTATION_STATUS.md](IMPLEMENTATION_STATUS.md)を参照してください。

2026-10-15 / Windows / Node.js v24.19.0 / Codex 0.162.0-alpha.17.2

## 自動検証

node --test test/bridge.test.mjs: 18件成功。

履歴取得追加後、node --test test/*.test.mjs: 23件成功（既存18件、履歴5件）。
登録rootの照合、他プロジェクトの本文を取得しないこと、ページ取得、代表的な秘密値のマスク、
コマンド本文・ツール入出力・推論情報の省略、既存チャットをstart/resumeしないことを検証しました。

- 1件の開始、JSON-RPCでの応答受信、独立テスト失敗、追加指示、完了、状態保存。
- 5件上限と、同一・重なるフォルダーの直列化。
- 二重の監督指示、古いターンへの指示、同じrequestIdの再送。
- 進展なし3回、追加指示10回、60分上限。
- 承認要求・失敗状態の停止。有料APIキーへの自動切り替えをしない。
- 再起動時に公開処理を再実行しない。
- ローカルIPCの認証、状態照会、終了。
- 登録したブランチ・remoteでのcommitとpush。
- 公開対象外の変更を検出し、内容を保持。
- テスト済みファイルの指紋、処理中断、終了までのフォルダーロック。
- 実CLIのstatus・エラー出力が、CP932相当の読み取りでも日本語・絵文字を保持すること。UTF-8指定も確認。

推論部分はテスト用の模擬Codexです。公開テストのpush先は一時フォルダー内のbare Gitリポジトリです。
実際のGitHubリポジトリや公開サービスは変更していません。

## Windows用起動コマンド

bridge.cmd startでバックグラウンドサービスを起動し、別の呼び出しからstatusで5件上限とdemo設定を確認、
bridge.cmd stopで停止できることも確認しました。検証用サービスは停止済みです。

## 実Codexとの接続

実際のCodexでinitialize、initialized、account/readを実行し、JSON-RPC接続の成功を確認しました。
この開発用実行環境でauthTypeはnone、subscriptionLoginはfalseでした。
これは初期開発時のサンドボックスでの結果です。

## Grok Botからの実機テスト

ユーザーから共有されたGrok Botの報告では、Windowsのローカル実行でdoctorのprotocolとsubscriptionLoginがtrue、
ChatGPT Plusによる接続に成功しています。

保存されたstate.jsonでもdemo-first-testのcompleted、独立チェック成功、追加指示0回、
公開処理の記録なしを確認しました。sum.mjsの加算修正とテスト3件成功はGrok Botの報告によります。

定期routine経由の無人実行と、実案件の外部公開はまだ未検証です。

## 実プロジェクトの追加

対象はローカルのbridge.config.jsonに登録したプロジェクトrootです（例: C:\path\to\your-project、IDはexample-app）。
起動スクリプトが参照する既存アプリと同じフォルダーを特定し、AGENTS.mdを確認して登録しました。
同じBridgeで最大5件、同じrootは直列、既存の停止条件を共有します。

登録した検証:

- 構文チェックと自動テストが成功することを確認しました。

このテストはコードの検証であり、アプリ固有の業務データや成績の検証ではありません。

実際のBridgeへ通常のWindowsユーザー権限で接続し、稼働中の案件がないことを確認して設定を再読み込みしました。
再開後のprojectsにdemoなど登録済みIDとmaxConcurrent=5が表示されることを確認しました。
新しい作業は、ユーザーが目標を指定してから登録します。

## 履歴取得の実機確認

通常のWindowsユーザーでscripts/check-history.mjsを実行し、CLI経由のlist/readが成功しました。
登録プロジェクトの履歴一覧と最新ターン、メッセージ件数・変更パス、古いページのcursorを取得しました。
確認用スクリプトは本文・鍵・コマンド引数を出力せず件数だけ表示します。
既存チャットを再開せず、推論リクエストを送らずに取得しています。

（注: 以下の2026-10-15時点の記録に記載された未実装項目は、その後の2026-10-19〜21の更新で実装・検証済みです。最新状況は[IMPLEMENTATION_STATUS.md](IMPLEMENTATION_STATUS.md)を参照してください。）
