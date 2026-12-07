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

自動テストでは5子作業が同時実行枠を使用して主担当へ一度だけ返却・統合される挙動を含め検証しています。

DSH主担当→無料OpenCode単発子作業→Codexレビュー→DSH再開→統合・反映までの通し確認では、対象ファイル（README.mdとsum.mjs）のみが変更されテストファイルが保持されること、および共通台帳上で使用量不明が0件であることを確認済みです。

初回のWindowsの子worktreeパス失敗と、次のツール承認待ちの停止を受け、前者は短い内部IDへ修正、後者は制限を緩めずfile-only指示を明示して解消しました。初回のレビューでの改行誤認を受け、レビューへチェック根拠を渡す形へ改善しています。

## Grokの受け入れ結果

Grokチャットからの実操作で、CodexとDSHが別worktreeで作業し、各レビューと統合チェックを経てGrokのcompleteで完了する流れを確認しました。また、Grokの登録からDSH→実無料OpenCode→DSH再開→Codexレビュー・統合→Grokの完了判断までを同一planで通過することも確認済みです。

定期監督routineについては、最新revision照合とDSH子作業待ちの扱いを含む手順へ更新し、現行方針の1時間間隔（Asia/Tokyo）での運用としています。

## 運用時の条件と確認範囲

PC・Grok Botアプリ・Bridgeが起動し、既存のログインと利用枠が有効な間に動作します。自動push/deployの制御は一時bare remoteと失敗保持テストで検証済みです。実案件の公開は所有者が明示的に設定を登録した場合のみ有効になります。
