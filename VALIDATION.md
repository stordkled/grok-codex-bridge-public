# 検証記録

## 2026-10-22 新方針への更新

- `limits.maxMinutes`の設定例・コード上限を240分に統一し、`maxConcurrent`は上限12・設定例の既定8に広げた。既存の60分・5枠の設定も読み込める。
- `billing.mode`の既定を`observe`（記録のみ、登録済み経路を止めない）とし、`strict`で従来の送信前停止を選べるようにした。新しい有料プロバイダ・APIキー・モデルへの切替はしない。
- `publish.paths`を登録したプロジェクトを既定で公開可能にし、`branch`/`remote`の省略、公開対象外の未コミット変更の保持、秘密ファイルらしきパスの拒否を実装した。
- 承認拒否・通信切断・レビュー接続失敗を同じタスクで自動再開（既定2回）。イベント溢れ・危険な操作・公開失敗・再起動は停止のままにした。
- `test/bridge.test.mjs`と`test/coordinator.test.mjs`を追随して更新・追加した。実行コマンドは`node --test test/*.test.mjs`。この作業環境ではコマンドを実行していないため、結果は統合時の独立テストで確認する。
- 稼働中サービス・`.bridge`・既存プロジェクト設定には触れていない。設定更新と再起動の手順はREADMEに記載した。

## 2026-10-21 ユーザー依頼の一連の実機テスト

- Grokへ新しい専用デモを1件依頼し、DSH主担当→無料OpenCodeでREADME作成→Codexの子レビュー→DSHへ返却して集計関数を修正→Codexレビュー・統合→Grokのcompleteまで、同じplanで通過しました。
- plan `5ef658a0-2582-4718-aa3e-f3c218458b72`はcompleted。固定requestIdで登録1件、子の作業1回、無料モデルの実使用成功、引き取り・子の再試行・有料モデルへの変更なしです。
- 修正前は5テスト中4件失敗、修正後は5件すべて成功。反映後に別実行した独立テストも5件成功しました。変更はtotal.mjsとREADME.mdだけで、テストと.gitattributesのGit blobは不変です。
- 統合・レビュー済み・反映後HEADは`619846d57e3ca582a027dd6c04011fe6b0254f50`で一致。OpenCodeはopencode/deepseek-v4.1-flash-free、DSHはdeepseek-flash、レビュー・統合はcodex-mainでした。
- DSH生成9件のusageはすべて確定。今回の共通台帳増分見積もり0.0105651 USD、累計0.0483252 USD、月5 USDの残額4.9516748 USD、不明0件です。
- 一時的に登録したbridge-user-smokeだけをテスト後に外し、bridge.config.jsonを事前のSHA256と一致する状態へ復元してサービスへ反映しました。既存4案件・既存plan・4プロジェクト・最大5枠を保持し、使用枠0。費用台帳と完了履歴は戻していません。
- 根拠: `.bridge/validation/user-smoke/2026-10-21/report.json`、`baseline-tests.json`、`grok-result.txt`、`grok-result.jpg`。実案件のファイル変更や外部公開はありません。

## 2026-10-21 Grok接続・routine再開・5子作業

- 最終`node --test test/*.test.mjs`: 75件成功、失敗0、所要約147秒。5子作業が同時に全5枠を使い、主担当のチェックポイントからそれぞれ実行し、結果を一度だけ返却・統合するテストを追加しました。
- Grok自身が固定requestIdの受け入れplanを1件登録し、CodexとDSHを別worktreeで動かし、独立テスト・Codexレビュー・統合チェック/レビューを確認してcompleteを送信。plan `650ee849-b4ab-4dc1-9e7f-04ce0ab48c0a`はcompletedです。
- 統合・レビュー済み・反映後HEADは`934973f85a31c0cd9376fca6034f76f30fa05e86`で一致。変更はREADME.mdとsum.mjsだけ。テストと.gitattributesは不変で、反映後の独立テスト2件も成功しました。
- 今回のGrok fixtureはCodex/DSHの並列経路です。実無料OpenCodeの子作業・返却は、下記2026-10-20のdsh-primary reportで別途確認済みです。
- 所有者によるGrok Botアプリの開き直しで接続が復帰し、指示された既存routine「Grok Codex Bridge 監督」だけを再開。当時は5分ごと・有効で、新plan手順の反映を画面で確認しました（現行の共有監督方針は1時間）。更新後12:22・12:27に成功履歴があり、12:29にも成功記録があります。個別の定期実行のコマンド出力は管理画面から取得していません。
- 根拠: `.bridge/validation/grok-connection/2026-10-21/report.json`、`routine-instructions.txt`、`scheduled-runs.txt`、`scheduled-runs.jpg`。旧handoff-status.jsonは履歴として保存し、現在の完了状態へ更新しました。
- Grok受け入れ検証のDSH生成5件はすべてusage確定、見積もり0.0041601 USD。共通台帳累計0.0377601 USD、残額4.9622399 USD、不明0件です。既存4案件・4プロジェクト設定を保持、使用枠0を確認しました。
- 実案件の公開先・公開手順は変更していません。今回のplanはdemoへのローカル反映のみです。

以下は各日付時点の記録です。現在の状態は[IMPLEMENTATION_STATUS.md](IMPLEMENTATION_STATUS.md)を参照してください。

## 2026-10-20 DSH主担当・無料OpenCode単発委譲

- 最終 `node --test test/*.test.mjs`: 74件成功、失敗0。案件0で照合バックアップ後に稼働Bridgeへ最終コード・設定を反映済みです。

- `.bridge/validation/dsh-primary/1d4285c3-3ab3-42d9-9619-d0f3d09c166a/report.json`: completed、freeChildVerified=true、finalFilesCorrect=true。
- 実DSHが委譲していったん終了し、実無料OpenCodeが別worktreeでREADMEを編集。独立テスト・Codexレビュー後に変更をDSHへ戻し、DSHがロジックを完成、全体チェック・レビュー・統合・反映まで成功。
- テストを保持し、変更はREADME.mdとsum.mjsだけ。OpenCodeへAPIキーを渡さず、無料モデルの現在のゼロ価格も照合しました。
- 最初の長い子IDによるWindows Git失敗を短い内部IDへ修正。次のツール承認要求では停止し、file-only指示を明示して再確認。失敗reportは保持しています。
- 主担当の1枠での委譲・返却、失敗引き取り、キャンセル、再試行/再帰拒否、価格不明・非ゼロ拒否を自動テストで検証。
- 共通台帳累計見積もり0.0336000 USD、不明usage0件。DSH分の実usageは7リクエストすべて確定。無料OpenCodeはこの有料台帳へ請求予約を作りません。
- Grokの既存routineの新手順反映は、このローカル実機検証とは別で未確認です。

## 2026-10-20 DSHの既存ログイン接続

- `node --test test/*.test.mjs`: 67件成功。
- DSHのAPIキーなしの既存アカウントログインで、公式モデル一覧・実V4.1 Flashの編集・使用量取得を確認。
- 実DSHと実Codexを別worktreeで同時実行し、独立テスト・子作業レビュー・統合テスト・統合レビュー・最終判断・元demoへの反映までcompleted。
- `.bridge/validation/dsh-account-parallel/c48c4bb5-a501-4aa3-838a-9f59187aee15/report.json`。対象2ファイルだけを変更し、テストは保持。最大同時2。
- 初回の改行変換による統合チェック停止も保存し、LFを明示した検証用リポジトリで再確認。費用は両方とも本体の共通台帳へ保持。
- 共通台帳の保守的見積もりは0.0084084 USD、使用量不明0件。`dsh-account-flash`を登録・有効化し、待機中サービスへ照合バックアップ後に反映。
- 既存4案件・3プロジェクトは保持。OpenCode/APIキー方式は未設定・無効、Grok側の新plan経路は引き続き確認待ち。

以下は日付時点の過去の記録です。現在の状態は[IMPLEMENTATION_STATUS.md](IMPLEMENTATION_STATUS.md)を参照してください。

## 2026-10-19 複数ハーネス版0.2.0

- `node --test test/*.test.mjs`: 63件成功。並列性のテストは起動時間に依存しないbarrierで実際の重なりを確認。
- 停止中のcheck/worktree作成、依存順、共通context、profile、課金不明時の親目標停止、review再試行、イベント重複・逆順・別契約・overflowも検証。
- Codex 0.163.0-alpha.10.2、OpenCode 2.0.32、DSH 0.2.1-rc.2の実バイナリで接続初期化と所有プロセス終了を確認。モデル呼び出し0回。
- 実OpenCodeと実DSHをローカル模擬モデルにつなぎ、許可編集・範囲外・秘密ファイル・読み取り専用・junction・停止を検証。
- 実Codexサブスクと実OpenCodeを別Git worktreeで並列実行し、子作業レビュー、統合テスト、統合レビュー、明示的完了判断、元demo反映までcompleted。OpenCodeのモデル部分はローカル模擬モデル。
- 専用Codexプロセスでは入れ子のagentとgoal機能、継承アプリ・MCP等を無効化。実バイナリで初期接続を再確認。
- `.bridge/validation/native-handshakes/report.json`、`native-workers/88a910ec-7542-4194-abc7-84ccf538baf9/report.json`、`parallel-native/eaeb83d9-8162-47c8-ba47-bf23c5298518/report.json`に証拠を保存。
- 実OpenCode/DSHの同一セッション続行、許可読取と範囲外/.env/junction拒否、shell禁止もnative-workersの追加reportで確認。2026-10-21からprofileはfile tools＋web fetch（公開http/httpsのみ、レビューでは無効）、shellは引き続き禁止。[設計との照合](COMPLETION_AUDIT.md)に対応表あり。
- 稼働サービスを0.2.0へ更新し、バックアップのSHA256と旧4案件・3プロジェクト設定を照合。最大5、実行枠0、月5 USD、予約・請求見積もり0を確認。
- DeepSeekのキーは未設定。有料ハーネスは無効で、実V4.1 Flashの接続・実課金・実モデル並列demoは未検証。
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

OpenCode + DeepSeek V4.1 Flashは設計段階です。インストール・API推論・並列worktree実行・料金計測は未実施です。
