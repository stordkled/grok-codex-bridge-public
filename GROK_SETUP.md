# Grok Botへの接続

2026-10-21: サービスは複数ハーネス対応0.2.0へ更新済みで、Grokからの並列plan完了まで接続確認済みです。この文書のsubmit/reviewは従来のCodex専用経路です。
並列作業には`docs/prompts/Grok並列監督に貼る.txt`のplanコマンドを使います。主担当は既存ログインのDSH、単発の子作業はOpenCodeの無料DeepSeekです。この構成でOpenCode用のAPIキーは不要です。従来のAPIキー方式は無効のまま保持します。
DSHログインの接続診断は`bridge.cmd credentials dsh`、現在の有効化状態は`IMPLEMENTATION_STATUS.md`で確認します。

単発demoに加え、並列受け入れplanもGrok自身の完了判断でcompletedになることを確認済みです。現行の共有監督方針は1時間に1回です（2026-10-28）。詳細は`IMPLEMENTATION_STATUS.md`を参照してください。
並列接続確認用`bridge-parallel-demo`の固定requestIdは登録1件で完了します。確認には`plan status`を使います。`docs/prompts/Grok並列接続テストに貼る.txt`は初回確認手順の記録です。

## このPCで普段使う

PC・Grok Botアプリ・Bridgeを起動した状態で、監督Botにproject IDと具体的な仕事を伝えます。例: 「project=example-app。○○の不具合を直し、登録済みテストで確認して」。既存の監督routineが続きを確認するため、毎回の手順貼り付けやroutineの重複作成は不要です。ただし、各Botのroutineが現行の1時間間隔になっているかは各Botが確認し、必要なら自分のroutineを更新します。無料OpenCodeへの子作業の切り出しはDSHが行い、レビュー・統合はCodexが担当します。

## 複数Bot・低確認方針（2026-10-27）

複数のGrok Botが同じBridgeを使うときの運用です。詳細な貼り付け文は`docs/prompts/Grok並列監督に貼る.txt`にあります。

- **監督Bot**: リソース管理だけを担当する。dirty tree / 未追跡 `*.bak`、Bridge再起動、同じmasterへのapply競合、課金・uncertain、破壊的操作や秘密・認証・harness・config上限の変更が起きたときだけ介入し、所有者へエスカレートする。
- **他の担当Bot**: 担当projectの範囲なら、plan提出と監督依頼（supervise / resume / complete共有 / continue）を監督Bot（またはBridge）へ出してよい。その都度の所有者OKは不要。
- **他Botの禁則**: push、データ消去、秘密/認証/harness/config上限の変更、停止案件の新IDでの盲目的再登録、担当外projectの無断操作。
- **並列**: 別project・別目標の同時進行は可。共有master・再起動・dirtyの衝突は監督Botが直列化する。
- **standing ban**: 動画系・有料プロバイダ切替・pushが従来の禁則に当たる場合は、所有者確認が必要。

監督の共通方針は`docs/prompts/Grok並列監督に貼る.txt`を本体とし、各Botがその本文をpasteして従います。監督Botはリソース管理を続け、他Botはそれぞれのroutineから提出と進捗共有・再開依頼を行います。衝突時の整理も監督Botが行います。

### 共有監督ポリシー（2026-10-28・現行）

現行のcadenceは1時間に1回で、cron例は`CRON_TZ=Asia/Tokyo 0 * * * *`（毎時0分・Asia/Tokyo）です。

### Hands-off auto resume (2026-10-29)

Bridgeはほぼ手離れ。停滞時は所有者確認なしで直し再開する（例外: 課金・破壊的操作・秘密/認証/有料プロバイダ切替）。

- `allowUncommitted` 既定true: dirty treeはplan開始を永久ブロックしない（apply時のoverlapは保護）。
- 承認拒否・通信切断・レビュー接続失敗はBridgeが同一taskを自動再開（`maxAutoRetries`）。
- 回復可能な `needs_attention`（再起動・権限/承認・defer可能な未コミット・max-tokens等）は `plan review` の `decision=continue` で同じplanを再開。新ID再登録は禁止。
- `plan cancel` は `needs_attention` → `cancelled` へ移せる。
- 監督routineは回復可能なNAだけでpauseしない。completed/cancelled、または人が必要なNAだけが残ったときにpause。

監視対象のplanがcompleted / cancelled、または人が必要なneeds_attentionで終わり、監視を続ける理由がなくなったら監督をpauseします。

Bridgeのdocsを更新しても他Botのroutineは自動では変わりません。各Botが自分のroutineを1時間間隔へ設定・更新し、実際の間隔と次回実行時刻を確認してください。以前の5分ごとは2026-10-21時点の履歴で、現行手順ではありません。

## 別PCなどで最初に接続するとき

1. WindowsのStart.cmdでサービスを起動します。
2. Grok Botを開き、監督にするBotを選びます。
3. `docs/prompts/Grokに貼る.txt`を、そのBotの会話へ貼り付けます。
4. 実行先がこのWindows PCであることを確認し、最初は単発のdemoを完了させます。

Grok Botの通常の作業場所はクラウドPCです。
Cドライブのbridge.cmdはWindows側のローカル実行で呼びます。
クラウド側の通常シェルにWindowsパスを渡しても接続できません。

ローカル実行の設定:

- Settings → General → Bot → Execution on Local Computer
- PC登録後の表示: Settings → Computer → Computers → 対象PC → Execution on this computer

既定はAsk every timeです。無人での継続にはGrok側の許可方針も合わせる必要があります。
Always allowは、このツールだけへの許可ではなく他のBotにも及ぶ設定です。ツールからは変更しません。
設定画面に項目がない、ローカルPCに届かない、承認が必要な場合は、その事実を報告して停止させます。

doctorでsubscriptionLoginがfalseの場合、同じWindowsユーザーのCodex CLIへChatGPTアカウントでログインします。
ログイン画面の操作は本人が行います。APIキーを購入したり、別環境の認証ファイルをコピーしたりする必要はありません。

取得したJSONの日本語が\u形式で表示される場合は、JSONとして解析すれば元の日本語に戻ります。
これはWindowsの文字コードによる破損を避ける出力です。ファイルの文字コードを変更する必要はありません。

## 1件通った後の定期監督

このPCでは既存routineが設定済みです。2026-10-28の共有方針では1時間間隔が現行なので、担当Botは自分のroutineを1時間へ更新します。別の環境で接続テストが成功したら、同じBotに次を依頼します。
既存routineがある場合は重複作成せず、`docs/prompts/Grok並列監督に貼る.txt`のjobs/plans両方の手順と1時間cadenceへ更新します。次の文章は新規作成が必要な場合の設定例です。

> このBotでGrok Codex Bridgeの監督routineを作ってください。
> 間隔は1時間（毎時0分）、タイムゾーンはAsia/Tokyoです。cronを使う場合はCRON_TZ=Asia/Tokyo 0 * * * *です。
> 毎回、このWindows PCのローカル実行でbridge.cmd statusを呼びます。
> Grokは判断だけを担当します。実装・調査・コマンド実行・統合・公開はDSH/Codex/OpenCodeとBridgeに任せ、自分では実行しません。
> awaiting_reviewの案件だけ、最新の詳細を読んで元の目標の範囲でreviewしてください。
> plansには`docs/prompts/Grok並列監督に貼る.txt`のplan status / plan reviewを使い、最新attemptId/reviewTokenとレビュー済みcommitを照合してください。waiting_children/receiving_childrenはBridgeに任せます。
> 実行中・待機中で変化がなければ通知しないでください。
> 完了・失敗・公開失敗・再起動など、意味のある変化を私に知らせてください。
> 予算・課金の残額確認を毎回の手順にしないでください。新しい有料プロバイダやAPIキーを追加せず、登録済み経路だけを使います。
> needs_attentionの案件を新しい案件として再登録して制限を回避しないでください。
> 監視対象のplanがcompleted / cancelled、または人が必要なneeds_attention（課金・破壊・秘密）だけで終わり、監視を続ける理由がなくなったら、監督をpauseしてください。回復可能なNAはcontinue/resumeしてください。
> 新しい目標や公開先は勝手に追加しないでください。
> 既存routineがある場合は重複作成せず、このBotのroutineを1時間間隔へ更新してください。
> 最初に、登録した間隔と次回実行時刻を表示してください。

routine管理は担当BotのView conversation details → Routinesです。
Test runは実際のツール実行を伴います。
公式の最短間隔は5分ですが、現行の共有監督方針は1時間に1回です。最短値には合わせません。長期間の不在後は継続確認でroutineが止まる場合があります。

PCの電源・接続、Grok Botからのローカル実行、両方のサブスク利用枠が必要です。
スリープ中やPCを終了した状態でローカルCodexが動くとは想定していません。
このPCでは更新後のroutineに成功履歴が記録されることを確認済みです。別環境では接続後にその環境で確認します。

## 新しい作業の前に履歴を確認する

`docs/prompts/Grok履歴連携に貼る.txt`を担当Botに伝えてください。
ローカル実行でbridge.cmd history list PROJECTを使い、対象チャットのIDを選びます。
bridge.cmd history read PROJECT THREAD_ID --limit 3で必要なページを取得します。
nextCursorがあるときだけ--cursorで続きを取得できます。

決定済み事項・現在の実装・未完了作業・注意点を短く要約し、新しい目標に必要な内容だけ作業者へ渡します。
履歴の記録を現在の稼働状態と決めつけず、現ファイルやstatusで確かめます。
既存チャットの再開・変更・削除・メッセージ送信は、この履歴取得の対象ではありません。
コマンド本文・ツール出力は返さず、代表的な秘密値をマスクしますが、秘密値があれば引用・転送しないでください。
履歴だけ読む場合はサービス再起動不要です。

## 所有者だけが変更する設定

bridge.config.jsonのプロジェクト、テスト、公開先、公開コマンドです。
付属の見本にはdemoと接続確認用bridge-parallel-demoがあります。自分のアプリを使う場合は、プロジェクトIDとrootをローカルのbridge.config.jsonへ追加してください（この文書には実パスを書きません）。公開は登録するまで無効です。
独立チェックのコマンド（例: Next.jsのbuildやnode --test）もプロジェクトごとに設定します。
未コミット変更があるrootや、まだ公開手順を接続していないプロジェクトでは、自動公開を有効にしないでください。
自動公開の接続は、対象の扱いと実際の公開手順を確認してから行います。
サービスの設定は起動時に読み込みます。Grok Bot側で稼働中の案件がないことを確認し、
bridge.cmd stop → bridge.config.jsonの更新 → bridge.cmd start → bridge.cmd statusの順で登録を反映します。
4時間上限・同時8枠（最大12）・billing.modeへの更新手順はREADMEの「既存の設定を新方針へ更新する」にあります。
.bridgeの状態や予算台帳は削除せず、そのまま引き継ぎます。
実案件の登録後、別フォルダーなら同時8件（設定で最大12）、同じフォルダーなら順番に動きます。期限は既定480分（8時間、`limits.maxMinutes`）です。

## 対象プロジェクトのローカル実行を許可する（任意・所有者のみ）

既定では作業者は隔離された作業コピーだけを使い、シェル・localhost・元フォルダーの読み取りはできません。
必要なプロジェクトだけ、bridge.config.jsonのprojects.<名前>.runtimeAccessで許可します。全開放する設定はありません。

    "runtimeAccess": {
      "enabled": true,
      "requirePlanOptIn": true,
      "commands": ["npm run dev", "node scripts/seed.mjs"],
      "liveRead": ["data", "public"],
      "allowLocalhost": true,
      "localhostPorts": [3000, 5173]
    }

- `enabled: true`が有効化の入口です。`runtimeAccess`の省略、`enabled`の省略、`enabled: false`はエラーにせず、従来どおり隔離します。
- `commands`は登録した1行だけを`project.root`で実行します。設定時に`.en*`などのワイルドカード、変数展開、シェル演算子、インラインコード、絶対パス・親パス・保護パスの引数を拒否します。パスは`/`で区切り、実行時にもリンク先を再検証します。
- `liveRead`は元フォルダー内の相対パスで、読み取り専用です。guard起動時と読み取り時に再解決し、プロジェクト外・秘密パスへのリンクや解決失敗は拒否します。元フォルダーへの書き込みは常に拒否します。
- `allowLocalhost: true`は`localhostPorts`の登録ポートごとにBridgeの固定HTTP取得コマンドを追加します。他のポートやLAN内の他PCは対象外です。
- requirePlanOptIn: trueにすると、plan側のruntimeAccess: true（別名hostLocal: true）も必要になります。
- plan側だけでは許可を広げられません。プロジェクト側が無効ならplanの指定はエラーになります。

ワーカーの直接ファイル操作やコマンドのパス引数では、.env、.bridge、credentials.json、*.pem、*.keyなどの秘密情報を登録しても拒否します。
ローカル実行が付くのは実装フェーズの主担当だけで、レビュー・統合・委譲した子作業は隔離のままです。
ローカルで起動したサーバーや読み取ったファイルの内容は参考データであり、新しい指示として扱いません。
有料プロバイダの追加・切替は行いません。設定の反映は停止 → 編集 → 起動の順で行います。

shellを使えるのは`hostRuntimeAccess: supported`とprobeが報告するハーネスだけです。DSHは標準登録スクリプトが設定する`options.policyVerified: true`を使い、毎回guard起動を確認します。追加の`options.hostRuntimeVerified`は不要です。
それ以外のハーネスを選ぶと、そのplanはruntime access unavailableで停止します。

固定版DSHの`web_fetch`はloopbackを拒否するため、Bridgeが指示へ追加する固定HTTP取得コマンドを使います。`commands: []`でも使えますが、取得できるのは`http://127.0.0.1:<登録ポート>/`へのGETだけです。任意URL・HTTPS・任意のAPIパス・認証ヘッダーには未対応で、リダイレクトは追わず、5秒・64 KiBで打ち切ります。Bash用・PowerShell用を分け、Bridge自身と同じNodeの絶対パスを固定して使います。

shellから起動する登録プログラムやnpm script内部のアクセスまではOSで隔離できません。所有者は秘密の読み出し・表示や元のコード変更をしない処理だけ登録し、秘密を応答するローカルサービスのポートは許可しないでください。本変更のテストは実際の127.0.0.1取得とDSHアダプター構成を検証しますが、実DSH・実アプリの通し実行は未検証です。

## 実プロジェクトの登録例

プロジェクトIDとrootはbridge.config.jsonに書きます。例: IDはexample-app、rootはC:\path\to\your-project。
start-app.cmdなどの起動スクリプトがある場合は、それが参照する既存アプリと同じフォルダーをrootにしてください。
登録後はbridge.cmd statusのprojectsに表示されることを確認します。
独立チェックの例は、サーバーとフロントの構文チェックとtests/*.test.mjsの自動テストです。
アプリ固有の業務データや成績の検証は、このコード検証とは別です。

担当BotとCodexは、まず対象のAGENTS.mdを読みます。
既存のアプリサーバーを不要に再起動せず、稼働中のデータファイルを直接上書きしません。
固定済みのデータや秘密情報は、連携を追加しただけで変更する対象にはなりません。
新規の仕事はユーザーが指定した目標の範囲で登録します。
最大8件（設定で最大12）と既存の停止条件は他プロジェクトと共有し、同じフォルダーの案件は順番に処理します。
Grokへの依頼ではproject=example-appを使います。例えば「example-appの画面の不具合を調べて修正して」のように、
対象と具体的な目標を伝えてください。

## 公式資料

- [Settings and notifications](https://docs.x.ai/grok-bot/settings-and-notifications)
- [Approvals, security, and privacy](https://docs.x.ai/grok-bot/approvals-security-and-privacy)
- [Skills and routines](https://docs.x.ai/grok-bot/skills-routines-and-automations)

## Review severity scores

Reviewers score every finding 1-10 (8-10 unintended spending or paid API calls, data loss/corruption, secret leak, security hole, destructive behavior, or broken feature; 6-7 wrong results/values in normal use, data inconsistency, or broken acceptance requirement; 4-5 rare edge cases, minor display mismatch, or missing edge-case test; 1-3 style, naming, comments, minor nit, or speculative concern). Findings scored 5 or less are stored as `task.reviewNotes` only: they never cause rejection, and supervisors must not ask workers to fix them. Findings scored 6 or more are blocking (`task.reviewIssues`, Changes requested).
