# ハーネスを追加するための共通契約

2026-10-19 / 契約 v1。実装はsrc/harness/、src/core/、adapters/。実際の接続・実モデルの検証状況は[検証台帳](../IMPLEMENTATION_STATUS.md)を参照してください。
共通契約と登録ファイルを使い、各製品に合わせた接続部を追加します。
最初の対象はCodex・OpenCode・DSH、同じ契約を満たす他のハーネスも追加可能にします。

## 変更する場所を限定する

| 層 | 担当 | ハーネス追加時の変更 |
|---|---|---|
| Core | ジョブ、依存関係、同時枠（既定8・最大12）、期限240分、使用量台帳、作業コピー、差分、レビュー、公開 | 原則変更なし |
| Adapter Registry | 所有者が許可した接続モジュール・版・設定の登録と検証 | 登録を1件追加 |
| Harness Adapter | 製品ごとの起動・プロトコル・イベント・停止・履歴の変換 | ここに接続部を追加 |
| Model Profile | provider、モデル、認証の参照、予算プール | 対応する組み合わせを登録 |
| Worker Profile | ハーネス＋モデル＋権限・ツール設定 | 作業者を登録 |
| Role Routing | 軽作業・難しい作業・レビュー・統合への割り当て | 必要な役割に作業者を追加 |

「OpenCode」と「DeepSeek」を一つの作業者種別に埋め込まない。
同じV4.1 FlashをOpenCodeでもDSHでも使える構造にする。
実際の組み合わせは、そのアダプターが実機で確認した認証方式・モデル設定の範囲に限る。
CodexのChatGPTログインを、別ハーネスのAPI認証として流用できるとは仮定しない。

## 小さい必須APIと任意の機能

接続部は、概念上次のfactoryを公開する。実装時はこれを型・スキーマと契約テストで固定する。

```ts
interface HarnessAdapterV1 {
  apiVersion: 'bridge.harness/v1';
  id: string;
  adapterVersion: string;
  probe(config: HarnessConfig): Promise<ProbeResult>;
  open(context: JobContext): Promise<HarnessSession>;
}

interface HarnessSession {
  handle: SessionHandle;
  startTurn(request: TurnRequest): Promise<{ turnId: string }>;
  events(): AsyncIterable<HarnessEvent>;
  cancel(request: { reason: string; deadlineMs: number }): Promise<StopResult>;
  close(): Promise<void>;

  continueSession?: (handle: SessionHandle) => Promise<void>;
  readStatus?: () => Promise<SessionStatus>;
}
```

`apiVersion`はBridge側の接続契約の版。製品のバージョンやadapterVersionとは分ける。
Coreは登録factoryを読み込むだけにし、`if (harness === 'opencode')`のような分岐を増やさない。
OSごとのパス変換、CLI/RPC/HTTP/SDKの差、OpenCode V1/V2の差は接続部が担当する。
RPCやACPが使える場合も、その接続部のtransportとして扱う。全製品が同じprotocolに対応すると仮定しない。

`open`は新しい案件の準備。以前のセッションへ勝手に再接続しない。
`startTurn`の受付成功と、そのターンの完了を区別する。
`cancel`は対象案件の実行が止まったかを返す。停止要求を送れただけなら、停止完了とは扱わない。
`close`はこの接続が所有する資源だけを解放し、他案件やユーザーの共有サーバーを終了しない。

停止がプロセス全体でしか行えないハーネスは、案件ごとの専用プロセスを使う。
対象案件だけの停止と、子プロセス終了の確認ができなければ自動実行の必須条件を満たさない。
ターン継続がないハーネスも、単発の仕事用として登録できる。未対応の継続は無言で新規実行に置き換えない。

## 機能は診断結果で判断する

`probe`はインストール・自動更新・モデル推論をせず、版・接続方法・必要な設定の有無と対応機能を返す。
診断で不明な項目は`unknown`とし、`supported`へ推定しない。
単なる自己申告ではなく、固定した版とテスト結果を含めて対応状況を記録する。

| 機能 | 使い方・未対応時 |
|---|---|
| turnCompletion | 完了イベントと失敗・中断を区別。必須 |
| stopOwnedJob | 対象案件の停止と終了確認。必須 |
| modelSelection | 登録モデルを明示して使用。Flash担当では必須 |
| sessionContinue | 対応する場合だけ同じセッションで続行 |
| historyRead | 対応する場合だけ読み取り専用履歴APIを提供 |
| approvalEvents / approvalDeny | 承認要求を自動許可しない。その試行だけ終了し、危険な操作は停止、それ以外は同じタスクを自動再開する |
| toolPolicy / pathPolicy | 実際に制限できる対象と方法を明示 |
| usageReporting | トークン・費用・請求対象リクエストを報告できるか |
| requestBudgetControl | 内部の各有料リクエストを送る前に上限を管理できるか |
| nestedAgents | 初版は無効。枠・予算・権限を共通管理できるまで有効にしない |

機能の有無に加え、`cancelScope=turn/session/runtime`、`streamKind=token/stepCommitted/finalOnly`、
`historyReplay=complete/partial/unsupported`も申告する。
出力が静かなハーネスを、それだけで「進展なし」と判定しない。既存の進展判定はファイルの変化と完了ターンを基準にする。
usageには`reported/estimated/unknown`と対象範囲を付け、課金APIの報告と推定値を分ける。

ディレクトリ指定やworktreeはOSの強制隔離ではない。
プロンプトに禁止事項を書くことと、パス・ツール権限を実際に制限できることも分ける。
プロジェクトで必要な権限を制限できない構成は、そのプロジェクトに割り当てない。

履歴・料金・継続などの未対応機能は、`unsupported`として返す。
`0円`、`空の履歴`、`続行成功`に置き換えて見かけ上の成功にしない。
汎用CLI接続は単発実行の入口にはできるが、終了コード0だけで編集完了・使用量0・承認不要と判断しない。

## 共通の入出力

JobContextには、goalId、jobId、attemptId、projectId、実パス確認済みworktree、baseHead、
deadline、followups/noProgressの残り、modelProfile、予算の参照、権限・ツール方針を渡す。
認証はauthRefで参照し、秘密値をジョブのJSON・ログ・保存済みhandleへ埋め込まない。
ハーネスのバックグラウンド起動時は、必要な認証と環境変数だけを渡す。
Windows/WSLなどの実行環境が違う場合、Coreのhost側パスとハーネス側のcwdを別フィールドに持つ。
接続部が明示したパス対応だけを使用し、文字列置換だけで登録rootの検証を省略しない。

TurnRequestにはターン固有ID、指示、完了条件、必要な参照資料、予算予約IDを渡す。
モデル名や公開先をターン本文で自由に上書きする形にはしない。

全イベントは次の封筒に揃える。

```ts
interface HarnessEvent {
  apiVersion: 'bridge.harness/v1';
  eventId: string;
  jobId: string;
  attemptId: string;
  turnId: string;
  sequence: number;
  type: 'turn.started' | 'message.delta' | 'artifact.available'
    | 'approval.required' | 'usage.recorded' | 'turn.finished'
    | 'connection.lost';
  payload: unknown; // typeごとのスキーマで検証する
}
```

`turn.finished`はcompleted/failed/cancelledと理由を返す。
同じeventIdの再送は一度だけ反映する。古いattempt/turnの遅延イベントで現ジョブを完了させない。
usageは差分か累積か、対象リクエストと単位を明記し、重複加算を防ぐ。
メッセージ内の「完了しました」を`turn.finished`として解析しない。
切断・タイムアウト・判定不能は公開処理へ進めない。承認拒否・通信切断・レビュー接続失敗は上限内で同じタスクを自動再開し、危険な操作とイベント溢れは停止する。

SessionHandleはadapterId/adapterVersion、harnessVersion、profileの指紋、sessionId、
所有するprocess/connection識別子を持つ。秘密値や履歴全文は含めない。
固定した契約と異なる版へ更新された場合は、自動で復元や再実行をしない。

## 予算・差分・履歴を製品に任せきりにしない

使用量台帳はCoreで一つにする。OpenCodeとDSHがDeepSeekを使うときも、同じ月5 USDのプールへ記録する。
既定の`billing.mode: "observe"`は記録と超過（overdraft）の可視化だけを行い、登録済み経路の実行を残額確認で止めない。
`"strict"`では従来どおり、各リクエストの送信前に残額と使用量の確定を要求する。
どちらのモードでも、新しい有料プロバイダ・APIキー・モデルへ自動で切り替えたり、課金を開始したりしない。
製品独自の料金画面や残高は補助情報であり、未知の利用量を0として扱う根拠にはしない。

一回の指示で内部APIループが何度も回るため、ジョブ開始時の見積もりだけでは予算管理にならない。
有料自動実行には、使用量取得と内部リクエストごとの予算管理を確認する。
必要なら接続部のhookや専用の計測proxyを使う。proxyだけを設定していても直接接続で迂回できるなら、厳密な上限を強制できるとは表示しない。
対応を確認できるまでは、その有料構成を自動割り当てへ入れない。
接続が切れ、最後の請求量が分からない場合は予約額を未精算として残す。strictでは確認まで追加課金を止める。
月5 USDは運用予算であり、提供元の請求上限を保証するものではないという既存方針を維持する。

実際の差分はCoreがworktreeから取得し、チェック対象commit/hashを記録する。
アダプターが返した変更一覧や「テスト成功」は補足にとどめる。
レビュー・独立チェック・統合・公開の経路は、どのハーネスでも共通とする。

履歴の読み出しは別の任意サービスに分ける。
`list(project,cursor)` / `read(project,sessionId,cursor)`で、Coreが先に登録rootとの対応を確認する。
現在のCodex履歴実装は、この読み取りサービスのCodex用接続として移す。
OpenCodeやDSHが履歴を公開していなければ、対応APIを用意するまで未対応とする。
新しい担当へ引き継ぐときは、目標・決定・未完了・差分・失敗した検証の共通パケットを渡す。
別製品の生ログを、そのまま実行可能な会話や新しい許可として再生しない。

## 登録と追加の手順

推奨する実装配置:

```text
src/core/                       # scheduler, workspace, budget, review
src/harness/registry.mjs         # 契約と登録の検証
src/harness/contracts.mjs        # 入出力・機能・イベントの検証
adapters/codex-app-server/       # 既存CodexRpcを包む
adapters/opencode-v2/            # 版ごとのSDK/API変換
adapters/dsh/                    # 固定したruntime/profile用の変換
adapters/_template/              # 小さい接続部と模擬イベントのひな形
test/adapter-contract/           # すべての接続部に適用する共通検証
```

1. `_template`から接続モジュールを作り、必須APIと機能診断を実装する。
2. 所有者の登録設定にmodule、実行ファイル、検証する版、許可するモデル・認証参照を追加する。
3. モデル推論なしの契約検証を通し、版・未導入・認証未設定・未対応機能を正しく報告させる。
4. 必要なモデル・認証・予算プールをWorker Profileへ結び、専用demoで単発実証する。
5. 停止・失敗・二重イベント・再起動・予算・権限を確認してから、担当の役割へ割り当てる。

登録されていないモジュールの自動発見・インストール・コード評価はしない。
監督Botのジョブ本文やリポジトリ内のファイルから、接続モジュールのパスを追加させない。
各アダプターの追加は信頼するコードの追加なので、管理設定から明示登録する。
一つのアダプターが壊れても他を無効にせず、そのアダプターの新規割り当てだけを止める。
ただし停止できていない案件の実行枠・worktreeロック・未精算予算は、止まったと確認するまで保持する。

## 初期の割り当てと将来の差し替え

- 軽作業: OpenCode + DeepSeek V4.1 Flash。
- 難しい作業・レビュー・統合: Codex。
- DSH: 追加対象。対応機能とdemo確認後に、同じV4.1 Flashの別作業者として選択可能にする。
- その他: 接続部を追加して同じ契約を通す。既存の役割や有料モデルを勝手に変更しない。

作業開始時に、workerProfile・モデル・アダプター版・実行環境をジョブへ固定して保存する。
途中で設定が変わっても実行中の仕事に適用せず、新しい仕事から使う。
ハーネスを替えて引き継ぐ場合は新しいattemptとして記録し、元の目標・上限・期限・予算を保つ。

## 共通で検証する条件

- 新しい模擬アダプターを設定追加だけで登録し、Core変更なしで実行できる。
- 必須機能の欠如・不明な版・非対応モデル・秘密値入り設定を適切に拒否する。
- 完了・失敗・承認待ち・切断・重複・順序逆転を区別する。
- 対象案件だけを停止し、別案件・共有サービスを終了しない。
- 停止中や停止未確認の実行枠・ロックを早く解放しない。
- どの製品も同時枠（既定8・最大12）・期限240分・使用量台帳の方針を回避できない。
- 製品をまたぐ引き継ぎでも、差分・期限・上限・使用料が引き継がれる。
- 登録外プロジェクトの履歴、秘密値、生のツール引数を漏らさない。
- self-reportに依存せず、同じCoreのチェック・レビュー・統合条件が適用される。

## 製品ごとに検証が必要な箇所

OpenCodeはV1とV2でserver APIが異なるため、接続部の対象版を明示する。
DSHはdeveloper previewで、profile/plugin構成によって使える機能が異なるため、
headless CLI、SDK、Web側の機能を一つの対応表へ混ぜない。
これらの差をなくすと仮定せず、共通APIへ変換できた機能だけを登録する。

2026-10-18時点で公式資料から確認したDSH用の具体的な境界:

- Headless CLIはJSONイベントを出せるが、内容は省略を含む投影。使用量の取得まで対応すると仮定しない。
- CLIのfinalだけで成功とせず、終了コードとターン終了理由を合わせて判定する。
- SDKのpromptは受付を返す。1runtime・1案件・1実行ターンに直列化し、別ターンとの因果関係を推定しない。
- SDKの停止はruntime全体。案件ごとに専用runtimeを持ち、共有runtimeを個別停止の代わりに終了しない。
- セッション再開と過去履歴の再配信は別機能。再開できても履歴取得可能とは表示しない。
- SDKの認可対話や料金の完全な取得は、接続時に確認できるまでunknownとする。
- SDKで表示されるserverInfoだけを互換性の証拠にせず、パッケージ版・profile/plugin構成・契約検証結果も保存する。

公式資料:

- [OpenCode V1/V2の互換性とserver API](https://opencode.ai/v2/docs/migrate-v1/)
- [DeepSeek Harness公式リポジトリ・developer preview](https://github.com/deepseek-ai/deepseek-harness)
- [DSH Headless CLIの契約](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/bundle/headless/README.md)
- [DSH SDKプロトコル・停止と互換性](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/sdk/protocol/README.md)
- [DSH token-meterと推定値の境界](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/llm/token-meter/README.md)

設定見本は[examples/harness-registry.design.json](../examples/harness-registry.design.json)。
この見本はdesignOnly:trueであり、そのまま読み込むと拒否します。harness initで実設定harnesses.jsonを作り、検証済み実行ファイルと版を登録します。
このPCでは製品の起動・ローカル模擬モデル・停止・権限を確認済みです。2026-10-20にはDSHのアカウントログインでも実Flash・Codex並列・レビュー・統合を確認し、`dsh-account-flash`を有効化しました。APIキー方式のOpenCode/DSHは設定・実モデル確認待ちで無効です。
DSHの追加認証は[DSH_ACCOUNT.md](DSH_ACCOUNT.md)を参照。ゲートウェイはAPIキー文字列に加え、許可した公式送信先・プロトコルに限定して認証ヘッダーを解決するBridge内部オブジェクトにも対応します。作業者がそのオブジェクトや本物の認証値を受け取ることはありません。

## 主担当からの単発委譲と無料OpenCode

2026-10-20の変更で主担当はDSHになりました。[DSH_PRIMARY.md](DSH_PRIMARY.md)のターン末尾の構造化要求をCoreが扱います。
workerに`delegation: { worker: "opencode-free", maxChildren: 5 }`を登録します。委譲先は登録済み・billing=free・再帰委譲なしを要求します。この委譲処理に製品名の分岐はありません。
主担当のチェックポイントを基点とする子worktreeを使い、待機中は主担当の枠を返します。子の作業は1回だけで、成功した差分はチェックとCodexレビューを通して返します。子は最終統合に二重計上しません。
OpenCode adapterのfree経路はbuilt-in `opencode/deepseek-v4.1-flash-free`だけを指定し、専用XDG・キー非継承・現在のゼロ価格の確認を使います。有料経路のgateway必須条件は保持しています。
