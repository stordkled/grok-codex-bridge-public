# 合意した設計との照合

2026-10-21。DSH主担当・無料OpenCode単発子作業・Codexレビュー/統合の実装と実モデル検証、およびGrokからのplan完了確認が済みました。所有者が指定した既存の監督routineだけを再開し、更新済み指示と更新後の成功履歴も確認しました。この構成ではOpenCode用APIキーは不要です。

| 要件 | 確認した根拠 | 判定 |
|---|---|---|
| Grok監督・DSH主担当・OpenCode子作業・Codexレビュー | harnesses.jsonのroles/delegation、DSH primary実機report、Grok接続実機report | 実モデル委譲とGrok監督をそれぞれ検証済み |
| OpenCodeは無料V4.1 Flash、APIキーを渡さない | built-in opencode/freeモデル固定、専用XDG、無料価格カタログ確認、free-opencode.test | 実無料モデルの編集まで検証済み |
| 無料枠失敗時は有料へ変えずDSHへ返す | coordinator.testのchild failureからDSH再開、free catalog拒否テスト | 制御を検証済み |
| 子は1依頼で終了、再帰委譲・再試行をしない | child task continuation拒否、ID/同一内容の重複拒否、delegate policy検証 | 検証済み |
| 主担当の途中変更を子へ渡す | checkpoint基点のworktreeとDSH再開テスト | 検証済み |
| 子の結果をDSHへ戻し二重統合しない | reviewed childの取り込み、parent final candidateから統合・反映 | 実モデルで検証済み |
| 最大5枠・待機主担当は枠を返す | legacyとの共通Capacity、1枠の委譲/返却、5子作業の同時実行と一度だけの統合、cancel時の枠保持テスト | 検証済み。2026-10-22に同時枠を既定8・最大12へ拡張 |
| 子・レビュー・統合も親の期限と上限を共有 | 期限・追加指示10回・進展なし3回、委譲のfollowups計上 | 検証済み。期限は240分へ更新 |
| 停止・再起動時に勝手に再開しない | cancel child/adapter open/check/worktree作成、再起動quarantine | 検証済み |
| harness/model/role/auth/予算を分離して拡張 | Registry、追加adapterのIPC一連テスト、製品分岐のないdelegation設定 | 検証済み |
| 同じrootは別worktree、元のdirty変更を保持 | Workspaces、HEAD/identity照合、競合保持、公開対象外変更の保持、公開有効プロジェクトのdirty開始 | 検証済み |
| 独立テスト・commitに対応したレビュー・全体チェック | 各candidateとintegrationのchecked/reviewed commit、実機report | 検証済み |
| CodexはChatGPTサブスクの専用プロセス | 実Codexレビュー、API代用なし、専用feature制限 | 検証済み |
| DSHの既存ログインを使う | 公式認証ストアの読み取り、Messages限定、送信前のモデル/ログイン照合 | 実モデルで検証済み |
| 使用量台帳と課金方針 | observe（記録・overdraft、登録済み経路を止めない）/strict（送信前停止）の自動テスト | 2026-10-22に方針更新。有料プロバイダの自動切替なし |
| Grokは判断だけを行う | plan submit/reviewのみ、statusのsupervisor方針、実装コマンドを持たない | 2026-10-22に方針更新 |
| パス・秘密ファイル・shell制限 | 実OpenCode/DSHの許可読取・範囲外/.env/junction拒否、file tools＋web fetch profile（公開http/httpsのみ・レビューでは無効、shellなし） | 検証済み。OS全体の隔離とは別 |
| 登録rootだけの履歴、最小限の要約 | history list/readのroot照合、ページ・redaction・再開しないテスト | 検証済み |
| 元への反映・復元可能な基点・登録先だけの公開 | ff-only、backup ref、HEAD drift拒否、一時bare remoteへの実push、deploy失敗保持、秘密ファイル拒否、公開対象外変更の保持 | 制御を検証済み。2026-10-22にpublish.pathsの登録だけで有効化。実案件は未登録のため無効 |
| 既存案件・プロジェクト設定を保持 | backup照合、専用demoのみの実行、稼働サービス確認 | 検証済み |
| Grokの新plan経路と監督routine | Grok自身が固定requestIdのplanをcompleted、更新指示のUI照合、更新後12:22/12:27の成功履歴（当時5分。現行の共有監督方針は1時間） | 確認済み。定期実行ごとの内部コマンド出力は未取得 |

## 実機結果

最終の一括テストは75件成功・失敗0です。5子作業が5枠を同時使用し、主担当へ一度だけ返却・統合されるテストも通過しました。稼働BridgeはSHA256照合バックアップ後に最終設定を反映済みで、Grok接続検証後も既存4案件と4プロジェクト設定、最大5枠を保持しています。

新構成の根拠は`.bridge/validation/dsh-primary/1d4285c3-3ab3-42d9-9619-d0f3d09c166a/report.json`です。
status=completed、freeChildVerified=true、finalFilesCorrect=true。OpenCodeの作業1回とCodexレビュー1回、DSHの委譲・再開・最終レビュー、統合レビュー・反映を記録しています。変更はREADME.mdとsum.mjsだけでテストファイルを保持しました。実行中の最大枠は1です。ほかの独立作業の並列性は既存の並列テスト・最大2枠の実機reportと区別します。
DSH主担当の7生成、Grok接続検証の5生成、その後のユーザー依頼の一連の実機テスト9生成はすべてusage確定しています。共通台帳累計見積もりは0.0483252 USD、残額4.9516748 USD、使用量不明0件です。請求額そのものではありません。

初回のWindowsの子worktreeパス失敗と、次のツール承認待ちの停止は同じvalidationディレクトリに保持しています。前者は短い内部IDへ修正、後者は制限を緩めずfile-only指示を明示して成功しました。初回のレビューは改行に関する誤認で拒否され、候補の実バイトと独立テストを確認し、以後レビューへチェック根拠も渡しています。失敗した検証を成功として上書きしていません。

DSH既存ログインの従来並列経路は`.bridge/validation/dsh-account-parallel/c48c4bb5-a501-4aa3-838a-9f59187aee15/report.json`、実OpenCode＋模擬モデルの従来並列経路は`.bridge/validation/parallel-native/eaeb83d9-8162-47c8-ba47-bf23c5298518/report.json`です。

## Grokの受け入れ結果

`.bridge/validation/grok-connection/2026-10-21/report.json`に、plan 650ee849-b4ab-4dc1-9e7f-04ce0ab48c0aのcompletedと固定requestIdでの登録1件、テスト成功、変更範囲、保護ファイル不変、既存設定保持を保存しました。統合・レビュー済み・反映後HEADは934973f85a31c0cd9376fca6034f76f30fa05e86で一致します。

Grokチャットからの実操作で、CodexとDSHが別worktreeで作業し、各レビューと統合チェックを経てGrokのcompleteで完了しました。これは無料OpenCodeの実使用証拠とは分け、無料子作業は前述のdsh-primary reportを参照します。

所有者によるアプリの開き直しと、このroutineだけの再開後に、既存の「Grok Codex Bridge 監督」は新plan指示へ更新されました。routine-instructions.txtで最新revision照合とDSH子作業待ちの扱いを確認し、scheduled-runs.txt/jpgで更新後12:22・12:27の成功を確認しています。以前の接続不能・失敗表示は解消しています。定期実行が今回のplanを完了させたとは主張せず、チャットでの完了操作と定期実行の成功履歴を区別します。

続くユーザー依頼のテストでは、Grokの登録からDSH→実無料OpenCode→DSH再開→Codexレビュー・統合→Grokの完了判断までを同じplanで確認しました。`.bridge/validation/user-smoke/2026-10-21/report.json`に、completed、freeChildVerified=true、5テスト成功、変更2ファイルだけ、既存案件保持とテスト用設定の復元を記録しています。

## 運用時の条件と確認範囲

PC・Grok Botアプリ・Bridgeが起動し、既存のログインと利用枠が有効な間に動作します。実案件の公開先・公開手順は今回変更していません。自動push/deployの制御は一時bare remoteと失敗保持テストで検証済みですが、登録済み実案件の本番公開を実行したという意味ではありません。
