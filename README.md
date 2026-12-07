# Grok Codex Bridge

共通Registry・worktree・予算・レビュー・統合・操作APIを追加した0.2.0へ更新しました。
DSHから実無料OpenCodeへの委譲・返却、Codexによるレビュー・統合・反映まで確認済みです。Grokからの並列plan完了と、更新した監督routineの成功履歴も確認しました。
既定の主担当はDSH、単発の小作業はOpenCodeの無料DeepSeek V4.1 Flash、最終レビュー・統合はCodexです。[役割と委譲](docs/DSH_PRIMARY.md)と[検証台帳](IMPLEMENTATION_STATUS.md)を参照してください。

2026-10-22の方針更新で、Grokは意思決定だけを行い、実行はDSH/Codex/OpenCodeへ任せる形にしました。
公開は登録プロジェクトで使いやすくし、予算確認は毎回求めず、開始からの上限は既定8時間（480分）、同時枠は8（最大12）です。
自動で続行できる中断は自動で続行し、危険な操作だけを止めます。変更の要約は
[IMPLEMENTATION_STATUS.md](IMPLEMENTATION_STATUS.md#2026-10-22-新方針への変更要約)にあります。

Grok Botを監督役にして、このWindows PCの専用Codexを動かす個人用ツールです。
Bridge本体はNode.js標準機能で動きます。Codex専用運用には追加APIキーや公開サーバーは不要です。
OpenCode/DSHには固定版の専用実行環境が必要です。OpenCodeはAPIキー不要の公式無料モデルを使い、DSHは既存アカウントログインを使います。従来のAPIキー方式は無効のまま保持しています。
利用するGrok Bot・ChatGPTプランの利用枠は消費します。

## 免責と利用上の注意

このツールは非公式です。x.ai、OpenAI、Anthropic、DeepSeek との提携はありません。利用者が各サービスの規約と利用枠に従う責任を負います。

設定の `checks` や `deploy` は、登録したコマンドをこのPCのユーザー権限で実行します。`autoContinue` は既定で有効です。公開や push を有効にする前に、対象パスと設定を自分で確認してください。制御用の通信はローカルのみを想定しています。


## 決めた動作

- すべての作業者・レビュー・統合・反映で合計8枠（設定で最大12）。最大8時間（480分）の長時間案件と小さな子作業を同じキューで扱う。
- planでは同じGitプロジェクトの子作業を別worktreeで並列実行。重なるrootの別目標は順番に処理。
- Grokは登録された目標の範囲で計画・追加指示・完了判断だけを行う。コマンド実行・調査・統合・公開はDSH/OpenCode/CodexとBridgeが担当する。
- DSHが主担当として作業し、必要な小作業をBridge経由でOpenCodeへ渡す。子は1依頼の編集・テスト・レビュー後に終了し、結果をDSHへ戻す。無料枠が使えなければDSHが引き取る。
- planでは子作業の独立テストとCodexレビュー、統合後の全体テストとレビューを行い、Grokの完了判断後に元フォルダーへ反映する。
- 既定は隔離。所有者がプロジェクトに`runtimeAccess`を登録し、planでも指定したときだけ、登録済みコマンドのシェル・指定ポートのlocalhost・元フォルダーの読み取りを実装フェーズの主担当に許可する。秘密情報は常に拒否。
- 公開対象（publish.paths）を登録したプロジェクトは、そのままcommit・push・任意の公開コマンドを使える。enabled:falseで無効。branch/remoteを省略した場合は現在のブランチとoriginを使い、実測値が登録値と一致することを確認する。
- 追加指示10回、ファイルの変化なし3ターン、開始から既定480分（8時間、`limits.maxMinutes`）のいずれかで停止。追加指示の上限に達しても候補（worktreeとcommit）は残し、continueで上限を延長できる（既定は2回まで、1回につき3回分。limits.maxFollowupExtensionsとlimits.followupExtension）。延長しても完了には新しいreviewTokenが必要。
- 承認拒否・通信切断・レビュー接続の失敗は、同じタスクを自動で再開する（既定2回、limits.maxAutoRetries）。資格情報の変更、有料プロバイダへの切替、データ破壊など危険な操作だけは案件を止めて相談する。
- 作業ハーネスが利用枠（five_hourなど）に当たったときは、出力のリセット時刻まで待って同じタスクを自動再開する（既定3回、待ちは最大360分。limits.maxRateLimitResumesとlimits.maxRateLimitWaitMinutes）。枠を超えたら人がcontinueする。
- 登録チェックの失敗は、新しいテスト自身の失敗・既存テストの退行・インフラ（レート制限やタイムアウト）に分類する。新しいテストの失敗と退行は、上限内（既定2回、limits.maxCheckAutoContinues）で修正指示つきの自動continueにする。分類できない失敗は人を待つ。レビューの点数ルールは変えない。
- 予算・課金の確認は毎回求めない。登録済みの無料枠と既存アカウント経路をそのまま使い、台帳は使用量の記録用に残す。新しい有料プロバイダ・APIキー・モデルへの自動切替はしない。
- 再起動時に作業中だった案件は要確認。公開途中の処理を勝手に再実行しない。

## このPCで始める

1. PCとGrok Botアプリを起動し、Bridgeが停止していればStart.cmdをダブルクリックする。
2. 担当の監督Botに、対象のproject IDと具体的な目標・完了条件を伝える。
3. Grokが登録済みプロジェクトの履歴を必要な分だけ読み、planを登録する。DSHが主担当、無料OpenCodeが単発子作業、Codexがレビュー・統合を担当する。
4. 既存の「Grok Codex Bridge 監督」を現行方針の1時間ごと（毎時0分・Asia/Tokyo）へ更新し、完了・停止・相談が必要なときに知らせる。

例: 「project=example-app。画面の○○を直して。既存のデータは保持し、登録済みテストが通ることを完了条件にして。」

このPCでは接続と受け入れdemoが完了済みです。同じdemoを登録し直したり、routineをもう一つ作る必要はありません。既存routineは現行の1時間間隔へ更新してください。再設定するときは[GROK_SETUP.md](GROK_SETUP.md)と[docs/prompts/Grok並列監督に貼る.txt](docs/prompts/Grok並列監督に貼る.txt)を参照してください。
自動push・公開は、プロジェクトの公開対象（paths）を登録すれば使えます。公開はそのプロジェクトに登録したremote（省略時はorigin）とブランチだけを対象にし、.envや鍵ファイルらしきパスは公開しません。現在の実案件は公開対象が未登録のため、公開は無効のままです。
別のWindowsユーザーや別PCで動かすときは、その環境のdoctorでログインを確認してください。
ログインが必要な場合は、そのユーザーのCodex CLIでChatGPTアカウントへログインします。認証ファイルのコピーは不要です。

### 複数Bot・低確認方針

他の担当Botは、担当projectの範囲でplan提出と監督・再開・完了共有・continue依頼を監督Bot（またはBridge）へ出してよい。その都度の所有者確認は不要。
監督Botはdirty tree / `*.bak`、Bridge再起動、同じmasterへのapply競合、課金・uncertain、破壊的操作や秘密・認証・harness・config上限の変更だけを整理し、必要なら所有者へエスカレートする。
別目標の並列は可。push・データ消去・秘密変更・停止案件の新ID再登録・動画/有料切替のstanding banは従来どおり所有者確認。詳しくは[GROK_SETUP.md](GROK_SETUP.md)と[docs/prompts/Grok並列監督に貼る.txt](docs/prompts/Grok並列監督に貼る.txt)。

### 現行の監督cadence（2026-10-28）

共有監督ポリシーの本体は[docs/prompts/Grok並列監督に貼る.txt](docs/prompts/Grok並列監督に貼る.txt)です。現行は1時間に1回で、cron例は`CRON_TZ=Asia/Tokyo 0 * * * *`（毎時0分・Asia/Tokyo）。
監視対象のplanがcompleted / cancelled / needs_attention等で終わり、監視を続ける理由がなくなったら監督をpauseします。
docsを更新しても他Botのroutineは自動では変わりません。各Botが自分のroutineを1時間間隔へ設定・更新し、実際の間隔と次回実行時刻を確認してください。旧5分ごとの記述は履歴で、現行手順ではありません。

### PowerShellから使う場合

Node.js は PATH 上の `node` を使います。別の `node.exe` を使いたいときは、環境変数 `BRIDGE_NODE` にそのパスを設定してください。

    cd C:\path\to\grok-codex-bridge
    & .\bridge.cmd init
    & .\bridge.cmd doctor
    & .\bridge.cmd start
    & .\bridge.cmd status

停止はbridge.cmd stop、案件だけ止める場合はbridge.cmd cancel JOB_IDです。
タスクの本文をコマンド文字列に埋め込まず、UTF-8のJSONファイルで渡します。

    & .\bridge.cmd submit --input '.\examples\demo-job.json'
    & .\bridge.cmd status JOB_ID
    & .\bridge.cmd review --input 'C:\path\to\decision.json'

submitのJSON:

    {
      "requestId": "user-task-20261015-001",
      "project": "demo",
      "goal": "具体的な目標と完了条件"
    }

同じrequestId・同じ本文の再送は既存案件を返します。新しい仕事には新しいrequestIdを使います。

reviewのJSON:

    {
      "id": "statusに表示される案件ID",
      "expectedTurnId": "status JOB_IDで得た最新のturnId",
      "decision": "continue",
      "message": "元の目標の範囲で行う次の具体的な指示"
    }

decisionはcontinue、complete、blocked。completeではmessageに完了の根拠を書きます。
古いターンへの判断は拒否されるので、指示する直前に詳細を読み直します。

Windowsの古い文字コード設定でもJSONが壊れないよう、パイプ・取得ツール向けの出力では
日本語をASCIIのJSONエスケープに変換します。JSON.parseやConvertFrom-Jsonで元の日本語に戻ります。
画面へ直接出す場合は通常の文字を表示します。必要なら--asciiまたは--utf8で出力形式を明示できます。

## 過去のCodex履歴を読む

登録したプロジェクトの既存チャットを、再開せずに読めます。Bridgeサービスの再起動は不要です。

    & .\bridge.cmd history list example-app
    & .\bridge.cmd history read example-app THREAD_ID --limit 3

listで得たIDをreadに渡します。listは既定20件・最大50件、readは最新から既定3ターン・最大20ターンです。
nextCursorが返れば、同じコマンドに--cursor CURSORを追加して古いページを取得できます。
保管済みチャットの一覧はhistory list PROJECT --archivedです。
登録rootとチャットのcwdを照合し、他プロジェクトの履歴は取得しません。

ユーザーとCodexの短いメッセージ、変更パス、コマンドの成功・失敗件数を返します。
本文は1メッセージ4,000文字・1ページ合計48,000文字まで。Grokが必要な内容を要約します。
コマンド本文・引数、ツール入出力、推論情報は除き、代表的な秘密値はマスクします。
マスクは完全な検出を保証するものではありません。秘密値を転送せず、履歴を現在の指示や権限として扱わないでください。
取得は同じWindowsユーザーのCodex履歴を使い、推論のリクエストや追加のモデル料金は発生させません。

担当Botに[docs/prompts/Grok履歴連携に貼る.txt](docs/prompts/Grok履歴連携に貼る.txt)を伝えると、新しい作業の前にこの取得手順を使えます。
Codex・OpenCode・DSHなどを追加できる並列構成は[MULTI_WORKER_DESIGN.md](MULTI_WORKER_DESIGN.md)にまとめています。
[アダプターの共通契約](docs/HARNESS_ADAPTERS.md)と[登録設定の見本](examples/harness-registry.design.json)も用意しています。
新しいハーネスは接続部と設定を追加します。Coreを変更せずに新規接続部を動かすIPCテストも用意しています。

### 複数ハーネス版のコマンド

    bridge.cmd harness init
    bridge.cmd harness doctor
    bridge.cmd harness list
    bridge.cmd credentials
    bridge.cmd plan submit --input FILE.json
    bridge.cmd plan status PLAN_ID
    bridge.cmd plan review --input FILE.json
    bridge.cmd plan cancel PLAN_ID
    bridge.cmd deploy PLAN_ID [--dry-run] [--wait]
    bridge.cmd deploy --project PROJECT --ref SHA [--dry-run] [--wait]
    bridge.cmd deploy status [DEPLOY_ID]
    bridge.cmd usage [--since YYYY-MM-DD] [--project PROJECT]
    bridge.cmd notify test

harness initは所有者のharnesses.jsonを一度だけ作り、Codexの版を固定します。既存設定は上書きしません。
設定の再読み込みは、稼働中案件がないことを確認してサービスを再起動してからです。
独自ハーネスはadapters/_templateから接続部を作り、明示登録します。有効な担当と実機検証の結果はIMPLEMENTATION_STATUS.mdで確認します。
このPCではOpenCode 2.0.32とDSH 0.2.1-rc.2の専用接続を登録済みです。実モデルdemoを通した認証方式だけ有効にします。
APIキーはSetup-DeepSeek.cmdでWindows DPAPIへ保存します。設定だけではAPI通信しません。
実行時に本物のキー・DSHログインを読むのはBridgeで、作業者にはゲートウェイ専用の一時トークンを渡します。
DSHアプリでログイン済みなら、追加キーなしの診断は`bridge.cmd credentials dsh`です。モデル生成をせず、現在のログインとFlashの提供を確認します。
接続方法と費用管理は[DSHのログイン接続](docs/DSH_ACCOUNT.md)を参照してください。キー不要の接続も同じ台帳へ使用量を記録します（既定はobserveで、実行を残額確認で止めません）。
詳しい操作例は[docs/prompts/Grok並列監督に貼る.txt](docs/prompts/Grok並列監督に貼る.txt)を参照してください。
従来のsubmit/reviewはCodex専用の互換経路です。並列作業ではplan submit/plan reviewを使います。
互換経路は従来の停止条件（承認待ちでneeds_attentionにする等）を維持し、自動再開の対象はplan側です。

## プロジェクトを登録する

サービスを停止してbridge.config.jsonを編集し、再起動します。
root、checks、公開先の変更は所有者が行います。監督Botにはこれらを書き換えさせません。
同じフォルダーを別名で登録しても同時実行にはなりません。

### 既存の設定を新方針へ更新する（所有者が1回）

稼働中のBridgeは起動時のbridge.config.jsonを使います。4時間上限などは自動で書き換えないため、所有者が次を行います。

1. `bridge.cmd status`と`bridge.cmd plan status`で稼働中・待機中の案件がないことを確認する。
2. `bridge.cmd stop`で停止する。
3. bridge.config.jsonを更新する。次のコマンドは`maxMinutes`・`maxConcurrent`・`billing.mode`だけを更新し、
   変更前のファイルを`.bak-日時`として残してから検証します。まず`--dry-run`で差分を確認します。

       node scripts/update-policy-config.mjs --dry-run
       node scripts/update-policy-config.mjs

   手で編集する場合はlimitsを
   `{"maxFollowups":10,"maxNoProgress":3,"maxMinutes":480,"maxAutoRetries":2,"maxFollowupExtensions":2,"followupExtension":3,"maxRateLimitResumes":3,"maxRateLimitWaitMinutes":360,"maxCheckAutoContinues":2}`、
   デーモンの生存確認を足すなら`"daemon":{"heartbeatMs":15000,"staleMs":90000,"autoRestart":true}`。
   省略したキーは起動時にこの既定値になる。既存のplans.jsonはそのまま読める（足りないカウンタは0として扱う）。
   maxConcurrentを8（1〜12の希望値）、必要なら`"billing":{"mode":"observe"}`を追加する。
   projectsのroot・checks・公開設定はそのまま残す。
4. `bridge.cmd start` → `bridge.cmd doctor`で`policy.maxMinutes`（既定480、240以上）と`policy.billingMode`がobserveであることを確認し、
   `bridge.cmd status`で再開を確認する。

.bridge、state.json、plans.json、budget.jsonは削除も巻き戻しもしません。既存案件の履歴と使用量はそのまま残ります。
再起動時に作業中だった案件はneeds_attentionになり、公開途中の処理を再実行しません。

    {
      "maxConcurrent": 8,
      "limits": {
        "maxFollowups": 10, "maxNoProgress": 3, "maxMinutes": 480, "maxAutoRetries": 2,
        "maxFollowupExtensions": 2, "followupExtension": 3,
        "maxRateLimitResumes": 3, "maxRateLimitWaitMinutes": 360, "maxCheckAutoContinues": 2
      },
      "daemon": { "heartbeatMs": 15000, "staleMs": 90000, "autoRestart": true },
      "billing": { "mode": "observe" },
      "codex": { "executable": "auto", "model": null },
      "projects": {
        "my-project": {
          "root": "C:/path/to/my-project",
          "checks": [
            { "command": "$node", "args": ["--test", "test/acceptance.test.mjs"] }
          ],
          "checkEnv": { "APP_ENV_FILE": { "emptyFile": true } },
          "publish": {
            "branch": "main",
            "remote": "origin",
            "paths": ["src", "test", "package.json"],
            "deploy": {
              "command": "$node",
              "args": ["scripts/deploy.mjs"],
              "timeoutSeconds": 120
            },
            "verify": {
              "command": "$node",
              "args": ["scripts/verify-deploy.mjs"],
              "timeoutSeconds": 120
            }
          }
        }
      }
    }

これは設定例です。公開先・認証・deployスクリプトはまだ登録していません。
特定のホスティングサービスや外部プラットフォームの公開APIを内蔵しているわけではなく、
案件で使っている公開用の実行ファイル・スクリプトを登録する方式です。
deployを省略すればcommit・pushまで、publish.enabledをfalseにすれば編集・確認までです。
branchとremoteは省略できます。省略時は現在のブランチとoriginのpush URLを使い、
publishProjectの実行時に実測値と登録値（指定した場合）を照合します。
remoteはURLでもリモート名でも構いません。省略時はorigin、名前を指定した場合はそのプロジェクトに登録済みのリモートだけを使い、
URLを指定した場合はoriginのpush URLと完全一致するときだけ使います。無関係なリポジトリへはpushしません。

rootはGitリポジトリの最上位です。公開先はそのプロジェクトに登録したリモート（省略時はorigin）だけです。
対象外の未コミットファイルはcommitに含めず、そのまま残します。
公開対象（publish.paths）の中に開始前から未コミット変更がある場合は、その変更を勝手に公開しないため開始前に停止します。
統合された変更と未コミット変更が同じファイルで重なる場合も、反映前に停止します。
force push、ブランチ切り替え、他の作業の取り込みは行いません。
.env、id_rsa、*.pem、*.key、credentials.json などの資格情報らしきファイルは、
publish.pathsに書かれていてもcommitしません（.env.exampleなど見本は除く）。
push後にdeployが失敗した場合は、push済みの記録を残して停止します。自動ロールバックはありません。

コマンドはcommandとargsの配列で登録し、シェルで文字列を評価しません。
$nodeはツールを起動したNode.jsの絶対パスに置き換わります。
Windowsでnpm.cmdなどを直接登録する代わりに、Nodeスクリプトや実行可能ファイルを指定してください。
環境に必要なGit・公開CLIの認証は、そのPC上で済ませておきます。
checksは120秒が既定です。必要ならtimeoutSecondsを指定できますが、案件全体の`limits.maxMinutes`上限（既定480分）が優先されます。

`checkEnv`を書くと、そのプロジェクトのchecks（とpublish.verify）だけが隔離した環境で動きます。親プロセスの環境変数は渡さず、PATHなどの実行に必要な項目と、ここに書いた値だけを渡します。値は短い文字列か、`{"emptyFile":true}`（空の一時ファイルを作り、そのパスを入れる）です。秘密らしい値は設定の読み込み時に拒否し、値そのものはエラーにもログにも出しません。一時ファイルはチェックが終わると削除し、`process.env`は変更しないので、その後のワーカーやgitや別プロジェクトには漏れません。`checkEnv`を省略したプロジェクトは従来どおり親の環境を継承します。

`publish.verify`はpushとdeployの成功後に1回だけ実行する確認コマンドです。失敗すると`Post-deploy verification failed`で停止し、pushやdeployを自動ではやり直しません。verifyも`checkEnv`があるときは同じ隔離環境を使います。

長時間案件とキュー:
maxConcurrentは1〜12です。既定は8で、レビュー・統合・子作業・従来のCodex案件が同じ枠を共有します。
開始から最大8時間（480分）まで枠を保持できるため、5枠のままだと少ない本数の長時間案件で他の仕事が待ち続けます。
待機中の案件は先着順で、実行中の案件を追い出しません。同じroot（親子関係を含む）の案件は並列にせず、
完了後に次の案件を開始します。子作業の待機中とレビュー待ちの間は主担当の枠を返します。
枠が埋まっている間、新しいplanはqueuedのまま待ちます。停止・再起動時は実行中の案件をneeds_attentionへ移し、
勝手に再開しません。

並列作業コピーの依存関係を準備する場合は、所有者が`prepare`へcommand/argsの配列を登録します。
各worktreeで一度実行し、ソースファイルが変化したら止めます。元のnode_modulesや.envを一括コピーしません。
子作業だけのチェックが必要なら、所有者が`checkProfiles`に名前付きチェックを登録し、task.checkProfileで選びます。
統合時は必ずプロジェクトの全体checksへ戻ります。ジョブ本文から実行コマンドを追加することはできません。

    "checkProfiles": { "docs": [{ "command": "$node", "args": ["--check", "src/app.mjs"] }] }

OpenCodeとDSHはファイルの読み書きとweb fetch（公開http/httpsページの取得のみ。読み取り専用のレビューでは無効）に限定しています。取得したページは信頼しないデータとして扱い、指示には従いません。shell・web検索・その他の外部ツール・入れ子のエージェントは実行しません。
ただし所有者が`runtimeAccess`を登録したプロジェクトでは、実装フェーズの主担当に限り、登録済みコマンドのshellと登録済みポートのlocalhost取得を追加で許可します（上の「対象プロジェクトのローカル実行を許可する」を参照）。
OpenCode 2.0.32では既存junctionの編集制限が不十分だったため、リンクを含む作業コピーは開始前に拒否します。
DSHは専用guardの起動確認が取れない場合にも開始しません。

## 対象プロジェクトのローカル実行を許可する（任意）

既定の作業者は隔離worktreeの中だけで動き、シェル・localhost・元フォルダーの読み取りはできません。
必要なプロジェクトだけ、所有者がbridge.config.jsonへ次を追加します（サービス停止 → 編集 → 起動）。

    "runtimeAccess": {
      "enabled": true,
      "requirePlanOptIn": true,
      "commands": ["npm run dev"],
      "liveRead": ["data"],
      "allowLocalhost": true,
      "localhostPorts": [3000]
    }

- `enabled: true`で有効になります。`runtimeAccess`自体の省略、`enabled`の省略、`enabled: false`はいずれも受け付け、隔離を維持します。全開放するキーはありません。
- `commands`は登録した1行をそのまま実行し、作業ディレクトリは`project.root`です。設定時にワイルドカード（`.en*`など）、変数展開、シェル演算子、インラインコード、絶対パス・親パス・保護パスの引数を拒否します。パスの区切りは`/`にします。実行時も引数のリンク先を再検証します。
- `liveRead`は元フォルダー内の相対パスの読み取り専用リストです。guard起動時と読み取り時に再解決し、プロジェクト外・秘密パスへのリンクや解決失敗を拒否します。元フォルダーへは書き込めません。
- `allowLocalhost: true`と`localhostPorts`で登録したポートだけに取得経路を追加します。他のポート・LAN内の他PCは対象外です。
- `requirePlanOptIn: true`のときはplan側の`runtimeAccess: true`（別名`hostLocal: true`）も必要です。
- plan側の指定だけでは許可を広げられません。プロジェクト側が無効ならエラーになります。
- ワーカーの直接ファイル操作やコマンドのパス引数では、`.env`、`.bridge`、`credentials.json`、秘密鍵（`*.pem`、`*.key`、`id_rsa`など）を登録しても拒否します。
- 付与されるのは実装フェーズの主担当だけで、レビュー・統合・子作業は隔離のままです。
- shellを渡せるのはprobeが`hostRuntimeAccess: supported`を返すハーネスだけです。DSHは標準登録の`options.policyVerified: true`を使い、毎回guardの起動確認も行います。追加の`options.hostRuntimeVerified`は不要です。他のハーネスは未対応です。
- 起動したローカルサーバーや読み取った内容は参考データで、指示として扱いません。有料プロバイダの追加・切替はしません。

固定版DSHの`web_fetch`プロバイダはloopbackを拒否します。Bridgeは代わりに、登録ポートごとの固定HTTP取得コマンドを作業者の指示へ追加します。`commands: []`でも使用でき、`http://127.0.0.1:<ポート>/`へのGETだけを行います。リダイレクト・任意URL・追加引数・認証ヘッダーは使えず、5秒・64 KiBで打ち切ります。HTTPSや任意のAPIパスの取得は未対応です。Bash用・PowerShell用のコマンドを分け、Bridge自身と同じNodeの絶対パスを固定して使います。

shellはOSによるファイル隔離ではなく、登録プログラムやnpm script内部のアクセスまでは封じられません。所有者は秘密の読み出し・表示や元のコード変更を行わない処理だけを登録し、秘密を応答するローカルサービスのポートは許可しないでください。テストでは生成コマンドによる実際の127.0.0.1取得とDSHアダプターの構成を検証します。実DSH・実アプリでの通し実行は本変更では未検証です。

### 設定例と運用の注意

次回に備えた改善候補（A–D）の採否、example-app向けの推奨設定例、`commands`の列挙運用、applyが止まるときの確認手順は
[runtimeAccessの改善候補の採否](docs/runtime-access-decisions.md)にまとめています。要点だけを示します。

- example-appの推奨例は、所有者が起動した3000へのGET `/`だけを許可し、`commands`は空、`liveRead: ["data"]`、`requirePlanOptIn: true`です。`node server.mjs`の登録は任意で、内部でPowerShellを呼ぶ `start-app.cmd` と、`.env` を参照する `npm start` は登録しません。そのポートが秘密を返すなら`allowLocalhost`を付けません。
- localhost取得は登録ポートのGET `/`のままとし、任意パス・POSTへの拡張は別の設計として保留しています。`commands`は完全一致1行のままとし、引数が可変の処理は使う組合せを列挙して登録します。
- applyは未コミット変更（`*.bak`など）や元HEADのずれで止まります。停止メッセージはブロックしたファイル名と期待/実際の短縮SHAを表示します。自動stash・削除・再適用はしません。

## 状態と保存先

| 状態 | 意味 |
|---|---|
| queued | 空き枠または同じフォルダーの作業終了を待っている |
| starting / running | 担当ハーネスを準備中・作業中 |
| awaiting_review | Grokが結果を読み、続行・完了・相談を決める |
| checking | 登録テストを実行中 |
| publishing | commit・push・公開の処理中 |
| completed | テストと、有効にした公開処理まで終了 |
| needs_attention | 危険な操作・公開の失敗・再起動など、人に相談する状態 |
| cancelled | 明示的に停止した |

.bridge/state.jsonに案件・直近の応答・差分・テスト結果・公開段階、
.bridge/service.logにサービスのログを保存します。
並列目標は.bridge/plans.json、共通の使用量台帳は.bridge/budget.json、作業コピーは.bridge/worktrees/です。
台帳はAsia/Tokyoの暦月5 USDを保守的に見積もる記録で、通常は確認を求めません。
billing.modeは既定のobserveで、登録済み経路の実行を予算の残額で止めず、超過予約をoverdraftとして記録します。
strictにすると従来どおり、残額不足・使用量不明の有料リクエストを送る前に案件を止めます。
どちらのモードでも、新しい有料プロバイダ・APIキー・モデルを自動で追加しません。
外部アプリで同じキーを使った料金まではBridgeから管理できません。
制御は認証トークン付きのローカルIPCです。外部HTTPポートは開きません。
デーモンは`.bridge/heartbeat.json`を既定15秒ごとに更新します（pid、時刻、seqのみ。秘密は書きません）。`doctor`と`status`は経過時間を返します。ハートビートが`daemon.staleMs`（既定90秒）より古い、またはロックのPIDが死んでいるのに応答がないとき、`bridge.cmd start`はプロセスがこのBridgeの`service.mjs`であることを確認してから1つだけ起動し直します。応答中のデーモンは止めません。無関係なPIDは殺しません。同時のstartは`daemon.claim`の排他作成で重ならないようにします。`daemon.autoRestart`をfalseにすると、応答しないデーモンを自動では置き換えません。

稼働中のWindowsチェックアウトへ載せるときは、先に`bridge.cmd stop`で止めてからファイルを更新し、`bridge.cmd start`します。応答している古いデーモンはstartだけでは置き換わらないためです。`.bridge`（plans.json、state.json、worktrees）は消さないでください。停止でneeds_attentionになった案件のうち、Bridge停止や追加指示上限だけが理由のものは、statusのattemptIdをexpectedRevisionにしてcontinueできます。
これは同じWindows利用者が使う補助ツールで、同じ利用者の他プログラムに対する隔離環境ではありません。
他のエディターで同時に書き換えないでください。bridge.config.jsonと.bridgeは公開対象に含めません。
自動ファイル指紋の対象は原則Git管理ファイルとGitが無視していないファイルで、1万ファイル・64MBまでです。

## デプロイ、通知、使用量

`deploy`は完了済みplanの統合commit、または`--project`と`--ref`で指定したcommitを、登録プロジェクトの作業ツリーへfast-forwardだけします。pushはしません。作業ツリーがdirtyなとき、planが完了していないとき、対象commitが現在のHEADのfast-forwardでないときは拒否します。

`projects.<id>.deploy`にバックアップ対象、ブランチ、再起動コマンド、確認を書きます。`.env`はファイルコピーだけで読みません。再起動は許可した環境変数だけを渡す子プロセスで行い、`restart.unsetEnv`（例: `APP_ENV_FILE`）を消します。確認が失敗すると、直前のHEADへ戻し、バックアップした`*.db`、`*.db-wal`、`*.db-shm`を戻して、再起動と確認をもう一度行います。`deploy`のIPCはすぐ`{ deployId, status: "running" }`を返します。長いチェックのあいだソケットを閉じません。同じプロジェクトのdeployが実行中なら、もう一つは始めません。結果は`.bridge/deploys.jsonl`に残り、planがあるときは`deploy`と`deploys`にも残ります。`deploy status`（IDなしは最新）で読みます。`--wait`は完了まで最大30分ポーリングします。`--dry-run`はコピーもmergeもしません。デーモン再起動時に未完了のdeployは`interrupted`になります。

見本は`bridge.config.example.json`の`_examples.example-app`です。`_comment`は説明用で、読み込み時には使いません。`_examples`は`bridge init`の対象プロジェクトにはなりません。

`notify.webhook`を設定すると、planの開始・レビュー待ち・完了・停止・レート制限・デプロイ・デーモン再起動をJSONでPOSTします。本文は`event`、`planId`、`project`、`status`、`taskId`、`reason`、`at`、`bridgeVersion`だけで、ログ全文や秘密は入れません。鍵は`keyFile`か`keyEnv`から読み、`keyHeader`（既定`Authorization`）に`keyPrefix`（既定`Bearer `）を付けます。鍵はログに出しません。同じイベントは短時間に一度だけ送り、失敗は待って再送したあと`.bridge/notify-failed.jsonl`へ残します。デーモンは待ちません。`notify test`は`notify_test`を1回送ります。

`usage`は`.bridge/usage.jsonl`の試行ごとのトークン、キャッシュ、所要時間、ハーネス、モデル、費用見積もりを集計します。アダプターが報告しない値はnullのままで、作りません。`plan status`の`usage`も同じ集計です。回転済みの`.jsonl.1`以降も集計に含めます。

`maintenance.archiveAfterDays`（既定7）より古い`completed`と`cancelled`だけを、起動時と1日に1回、`.bridge/archive/plans-YYYY-MM.jsonl`へ移します。`needs_attention`や実行中のplanは残します。`bridge.cmd archive [--dry-run] [--older-than 7d]`でも同じです。中断しても同じplanは二重に残さず、消える前にarchiveへ書けたものだけをplans.jsonから外します。`plan status PLAN_ID`はarchiveも探します。`maintenance.logMaxBytes`（既定10MB）と`maintenance.logKeep`（既定5）でjsonlをローテーションします。

再起動コマンドはデーモンのプロセス木から切り離して実行します。`stop.ps1`が親のnodeを止めてもBridge本体は残ります。標準出力と標準エラーはdeploy記録へ、秘密はマスクして残します。

`policy.autoContinue`（既定で有効、`maxPerTask` 4、`maxPerPlan` 12、`sameFailureLimit` 2）は、レビューの差し戻し（6点以上を次の指示にし、5点以下は参考）、独立チェックの失敗（出力の末尾。秘密らしい値はマスク）、再試行可能な一時失敗を、監督の`continue`を待たずに次の作業へ進めます。同じ失敗の反復、回数上限、期限、課金・秘密・削除・force push・有料プロバイダの変更・人の判断が必要な失敗は`needs_attention`にします。レート制限は従来の自動再開のままです。`auto_continue`イベントはplan statusとwebhookに出ます。人が出す`plan review`のcontinueは、レビュー待ちのplanでは今までどおりです。停止したplanを再開するcontinueは、同じプロジェクトを別のplan、deploy、旧job、未確認のworkerが使っていると拒否します。期限は延長しません。期限切れのplanは入力JSONに`"extendMinutes": N`（1から`limits.maxMinutes`までの整数）を明示したときだけ再開し、延長は監査記録に残します。

`projects.<id>.planTemplate`は提出planの省略項目の初期値です。明示した項目が優先し、`constraints`は各タスクのgoalの末尾に足します。`bridge.cmd plan quick --project ID --goal "..." [--task id: goal ...] [--depends task:dependency] [--known-failure ID] [--dry-run]`はテンプレートからplanを作り、`--dry-run`ではJSONを表示するだけです。デーモン起動時にテンプレートを検査します。

独立チェックが失敗したときは、planのbase commitのクリーンなworktreeで同じコマンドを1回だけ走らせ、結果を`.bridge/check-baseline/`にキャッシュします。node:test / TAPの失敗（ファイルとテスト名。行番号は見ない）がbaseでもすべて落ちているなら、そのチェックは`passed_with_known_failures`で、レビューと統合へ進みます。新しい失敗が1つでもあれば回帰のままです。出力からテスト名を読めないときは、これまでどおり失敗です。`projects.<id>.knownFailures`とplanの`knownFailures`、`plan quick --known-failure`はbaselineを走らせなくても既知の失敗として扱います。既知の失敗だけではauto-continueを回しません。

## 検証

    npm run check
    npm test

検証済みの範囲と未検証の接続は[VALIDATION.md](VALIDATION.md)に記載しています。

## 公式資料

- [Codex App Server](https://learn.chatgpt.com/docs/app-server)
- [Grok BotのクラウドとローカルPC](https://docs.x.ai/grok-bot/computer-and-apps)
- [Grok Botのローカル実行許可](https://docs.x.ai/grok-bot/approvals-security-and-privacy)
- [Grok BotのSkills and routines](https://docs.x.ai/grok-bot/skills-routines-and-automations)

## License

MIT License です。著作権表示は [LICENSE](LICENSE) を参照してください。
