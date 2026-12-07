# 複数ハーネス実装の検証台帳

## 2026-10-28 共有監督ポリシー更新（文書のみ）

所有者合意により、複数Grok Bot共通の監督cadenceを1時間に1回へ更新した。cron例は`CRON_TZ=Asia/Tokyo 0 * * * *`（毎時0分・Asia/Tokyo）。監視対象のplanがcompleted / cancelled / needs_attention等で終わり、監視を続ける理由がなくなったら監督をpauseする。
共有ポリシー本文は`docs/prompts/Grok並列監督に貼る.txt`に置き、各Botがpasteして従う。docs更新だけでは他Botのroutineは変わらないため、各Botが自分のroutineを1時間間隔へ設定・更新し、実際の間隔と次回実行時刻を確認する。
既存の複数Bot・低確認方針（監督Botのリソース管理、他Botのplan提出・監督依頼、standing ban）は維持し、矛盾させない。旧5分ごとの記述は2026-10-21時点の履歴として残し、現行手順は1時間と明記した。
対象はGROK_SETUP.md、README.md、IMPLEMENTATION_STATUS.md、VALIDATION.md、COMPLETION_AUDIT.mdおよび`docs/prompts/`配下のプロンプト文書のみ。実装コード・harness・billing・auth・config上限・secretsは変更していない。pushはしていない。
標準テスト`node --test test/*.test.mjs`の対象コードは変更していない。実行確認はCodexレビュー・統合時に別途行う。

## 2026-10-27 複数Bot・低確認方針（文書）

所有者合意により、複数Grok Botが同じBridgeへ指示しやすい低確認方針を文書化した。実行コード・harness・billing上限・認証・runtime securityの既定は変更していない。
監督Botはリソース衝突（dirty/`*.bak`・再起動・same-master apply・課金/uncertain・破壊/秘密）だけを整理して所有者へ上げ、他の担当Botは担当project内のplan提出と監督/再開/完了共有/continueを追加確認なしで依頼できる。別目標の並列は可。push・データ消去・秘密変更・停止案件の新ID再登録・動画/有料切替のstanding banは維持。
参照: `docs/prompts/Grok並列監督に貼る.txt`、GROK_SETUP.md、README.md。


## 2026-10-22 新方針への変更要約

Grokを意思決定だけに限定し、実装・調査・実行・統合・公開はDSH/Codex/OpenCode側で進める設計へ更新しました。対象はコード・設定例・文書・テストです。

- 期限: `limits.maxMinutes`の設定例とコード上の上限・既定を240分（4時間）へ統一しました。バリデーションは1〜240を許可し、既存の60分設定もそのまま読み込めます。
- 同時枠: `maxConcurrent`の上限を12、設定例の既定を8へ広げました。レビュー・統合・子作業・従来のCodex案件が同じ枠を共有し、同じroot（親子含む）は直列、待機中の案件は先着順で実行中を追い出しません。子待ち・レビュー待ちの間は主担当の枠を返します。
- 公開: `publish.paths`を登録したプロジェクトは、そのままcommit・push・deployを使えます（`enabled`省略時は有効、`false`で無効）。`branch`・`remote`は省略時に現在のブランチとoriginを使い、指定時は実測値と照合します。登録したリモート（省略時はorigin）以外へはpushしません。`.env`、`id_rsa`、`*.pem`、`*.key`、`credentials.json`らしきパスは`publish.paths`にあっても公開せず（`.env.example`等は除く）、公開対象外の未コミット変更は保持します。
- 予算・課金: `billing.mode`の既定を`"observe"`にし、登録済みの無料枠・既存アカウント経路を残額確認で止めません。台帳は使用量と超過予約（overdraft）を記録します。`"strict"`にすると従来どおり送信前に停止します。どちらも新しい有料プロバイダ・APIキー・モデルへの自動切替はしません。
- 中断時の自動続行: 承認拒否・通信切断・レビュー接続失敗・完了イベント欠落は、同じタスクを自動で再開します（`limits.maxAutoRetries`、既定2回、追加指示は消費しません）。イベント溢れ、資格情報の変更、有料切替、データ破壊、公開後のdeploy失敗、再起動だけを停止対象に残しました。
- Grokの役割: planのsubmit/reviewと完了判断だけを行います。`status`に`supervisorPolicy`の方針文と`billing.mode`を表示し、実装や毎回の予算確認を求めません。
- 反映手順: 稼働中の案件がないことを確認して停止し、`scripts/update-policy-config.mjs`（`--dry-run`対応、バックアップ作成、適用後の設定検証、失敗時は元へ復元）または手編集でbridge.config.jsonの`limits`・`maxConcurrent`・`billing`を更新して再起動します。`.bridge`のstate/plans/budgetは削除せず保持します（README「既存の設定を新方針へ更新する」）。

テストは`test/bridge.test.mjs`と`test/coordinator.test.mjs`を新方針へ更新・追加しました（240分と12枠の境界、公開の既定有効化・秘密ガード・対象外変更の保持、observe/strictの課金、承認とレビューの自動再開、無料経路が台帳を使わないこと）。実行コマンドは`node --test test/*.test.mjs`です。
以下は今回の変更前までの記録です。

更新: 2026-10-21。Grok監督・DSH主担当・無料OpenCode単発子作業・Codexレビュー/統合を実装し、ローカルの実モデル委譲とGrokからのplan完了を確認しました。当時の既存5分routineも新手順へ更新・再開され、更新後の成功履歴を確認済みです。OpenCode用APIキーは不要で、従来のAPIキー方式は無効です。現行の共有監督方針は1時間に1回です。

## 変更した実装

- light/complexの既定担当はdsh-account-flash。DSHのdelegation.workerはopencode-freeで、1回の要求に最大5子作業を登録できます。
- DSHのターン末尾のbridge-delegate JSONを検証し、主担当の途中変更をチェックポイント化。子はそのcommitから専用worktreeを作ります。
- 主担当のセッション・gateway・枠を返してから子を起動するため、最大1枠の設定でも子待ちで詰まりません。通常運用の共通上限は5枠です。
- 子の編集は1回だけ。成功時は独立テストとCodexレビューを通して差分をDSHへ返し、失敗時は差分を適用せず理由を返します。再帰委譲、同じID/同じ依頼の再登録、子へのcontinueを拒否します。
- 子の変更は主担当の最終候補に含まれ、統合で二重に取り込みません。キャンセル・期限・追加指示・進展なし・予算を親と共有します。
- 無料モデルはopencode/deepseek-v4.1-flash-free。公式OpenCodeのkeyless built-in providerだけを使い、各起動でカタログの全価格tierがゼロか確認します。タイトル・要約・圧縮も同モデルへ固定します。
- OpenCodeに本物のAPIキーやDSHログインを渡しません。無料枠の非提供・失敗で有料モデルに変更しません。DSHの引き取りは既存の月5 USD台帳内です。
- APIキー方式のOpenCode/DSH、実プロジェクトの公開設定、他アプリの権限設定は変更していません。

## 現在までの確認

- 自動テスト（`npm test`）で単発子の返却・キャンセル、無料経路の固定・キー非継承・価格検査、複数子作業の同時実行と一度だけの統合を継続検証しています。
- 公式OpenCode 2.0.32の無料モデルカタログ照合・ACP初期接続・APIキーなしでの編集成功を確認済みです。
- Windowsの長い子作業IDによるGit失敗を内部ID短縮で修正し、ツール承認要求による停止もfile-only指示の明示で解消しました（現在のprofileはfile tools＋web fetch（公開http/httpsのみ、レビューでは無効）、shellなし）。
- DSH→無料OpenCode→DSH再開→レビュー/統合・反映までの通し動作と、共通台帳上で使用量不明0件であることを確認済みです。

## 既存機能の確認

- Codex/OpenCode/DSHと追加adapterの共通契約、Registry、別worktree、独立チェック、commitに対応したレビュー、統合・反映、登録先への公開制御を実装済みです。
- DSH既存ログイン＋実DeepSeek Flash＋実Codexによる並列・レビュー・統合、および実OpenCode＋実Codexの並列経路を確認済みです。
- 月予算はJST暦月5 USD（既定`observe`モードで記録のみ、`strict`モードで送信前停止）。最新額は`bridge.cmd status`で確認します。

## Grok接続と定期監督の確認

- 監督Botが固定requestIdで受け入れplanを登録し、CodexとDSHの別worktreeでの作業、独立チェック、Codexレビュー、統合チェック・レビューを経て、Grok自身がcompleteを渡してcompletedになる流れを確認済みです。
- Grok→DSH→実無料OpenCode→DSH再開→Codexレビュー・統合→Grokのcompleteまで同一planで通過することも確認済みです。
- 現行の共有監督方針は1時間間隔（Asia/Tokyo）です。

合意した連携システムの実装・受け入れ確認は完了です。要件ごとの根拠と確認範囲はCOMPLETION_AUDIT.mdを参照してください。
